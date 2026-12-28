package node

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
)

func obdLogin(ctx context.Context) (*obdLoginSession, error) {
	// Same console identity and Aqua bootstrap namespace as the node browser.
	uid := consoleUser()
	if uid <= 0 {
		return nil, obdNoSession
	}
	var st syscall.Stat_t
	if syscall.Stat("/dev/console", &st) != nil || int(st.Uid) != uid {
		return nil, obdChanged
	}
	id := strconv.Itoa(uid)
	if exec.CommandContext(ctx, "/bin/launchctl", "print", "gui/"+id).Run() != nil {
		return nil, obdNoSession
	}
	return obdUnixLogin(id, strconv.FormatInt(st.Ctimespec.Nano(), 10), "aqua")
}

func (s *obdLoginSession) command(ctx context.Context, exe string) (*exec.Cmd, error) {
	if os.Geteuid() != 0 {
		return s.directCommand(ctx, exe), nil
	}
	// launchctl asuser alone leaves the effective uid at root. sudo is
	// noninteractive, never asks for a password and drops groups as well.
	uid := s.account.Uid
	args := []string{"asuser", uid, "/usr/bin/sudo", "-n", "-H", "-u", "#" + uid, "--", "/usr/bin/env", "-i"}
	args = append(args, s.environment()...)
	cmd := exec.CommandContext(ctx, "/bin/launchctl", append(args, exe, "desktop-user-worker")...)
	cmd.Env = []string{"PATH=/usr/bin:/bin:/usr/sbin:/sbin", "LANG=en_US.UTF-8"}
	return cmd, nil
}

const obdMacSession = `ObjC.import('AppKit'); ObjC.import('ApplicationServices');
function unlocked() {
  const s=ObjC.deepUnwrap($.CGSessionCopyCurrentDictionary());
  return !!(s && s.kCGSSessionOnConsoleKey && s.kCGSSessionLoginDoneKey && !s.CGSSessionScreenIsLocked);
}
`

// Reveal this node in Finder; only the person at the Mac can grant disk access.
const obdDiskGuide = obdMacSession + `
function run(argv) {
  if (!unlocked()) return 'locked';
  const ws = $.NSWorkspace.sharedWorkspace;
  const settings = $.NSURL.URLWithString('x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles');
  const file = $.NSURL.fileURLWithPath(argv[0]);
  if (!ws.openURL(settings)) return 'failed';
  ws.activateFileViewerSelectingURLs([file]);
  return 'opened';
}`

func obdFileAccessGuide(ctx context.Context) error {
	exe, err := os.Executable()
	if err != nil || !filepath.IsAbs(exe) {
		return obdDenied
	}
	resolved, err := filepath.EvalSymlinks(exe)
	if err != nil {
		return obdDenied
	}
	raw, err := exec.CommandContext(ctx, "/usr/bin/osascript", "-l", "JavaScript", "-e", obdDiskGuide, resolved).Output()
	if err == nil {
		switch strings.TrimSpace(string(raw)) {
		case "locked":
			return obdLocked
		case "opened":
			return nil
		}
	}
	return errors.New("file_access_guide_failed")
}

// Foundation resolves the user's actual folders (including relocated ones).
const obdMacFolders = obdMacSession + `
function folder(n) {
  return ObjC.unwrap($.NSFileManager.defaultManager.URLsForDirectoryInDomains(n, $.NSUserDomainMask).firstObject.path)
}
JSON.stringify({desktop:folder($.NSDesktopDirectory),downloads:folder($.NSDownloadsDirectory),locked:!unlocked()})`

func obdFolders(ctx context.Context, u *obdUser) error {
	raw, err := exec.CommandContext(ctx, "/usr/bin/osascript", "-l", "JavaScript", "-e", obdMacFolders).Output()
	if err != nil || json.Unmarshal(raw, u) != nil {
		return obdDenied
	}
	return nil
}

// Match BearDesk's unlocked, secure-input, Screen Recording and Accessibility
// checks. Permissions belong to THIS caller: do not borrow a different app's
// TCC grants. No user-provided value is evaluated as script source.
const obdMacAction = obdMacSession + `
function act() {
  const data=$.NSFileHandle.fileHandleWithStandardInput.readDataToEndOfFile;
  const p=JSON.parse(ObjC.unwrap($.NSString.alloc.initWithDataEncoding(data,$.NSUTF8StringEncoding)));
  if (!unlocked()) return {error:'desktop_session_locked'};
  const app=Application.currentApplication(); app.includeStandardAdditions=true;
  try {
    const a=app.displayDialog('允许 OpenBear 执行以下操作吗？\n'+p.prompt,
      {withTitle:'OpenBear', buttons:['取消','仅允许一次'], defaultButton:1, cancelButton:1, givingUpAfter:60});
    if(a.gaveUp || a.buttonReturned!=='仅允许一次') return {error:'desktop_consent_denied'};
  } catch(e) { return {error:'desktop_consent_denied'}; }
  if (!unlocked()) return {error:'desktop_session_locked'};
  if (p.op==='open_app') {
    if (!$.NSWorkspace.sharedWorkspace.launchApplication(p.app)) return {error:'desktop_app_launch_failed'};
    return {};
  }
  if (p.op==='screenshot') {
    if (!$.CGPreflightScreenCaptureAccess) ObjC.bindFunction('CGPreflightScreenCaptureAccess',['bool',[]]);
    if (!$.CGPreflightScreenCaptureAccess()) return {error:'desktop_missing_screen_recording'};
    const picture=$.CGDisplayCreateImage($.CGMainDisplayID());
    const bitmap=$.NSBitmapImageRep.alloc.initWithCGImage(picture);
    const bytes=bitmap.representationUsingTypeProperties(3,$({NSImageCompressionFactor:0.88}));
    if (!bytes.length || bytes.length>9437184) return {error:'desktop_capture_failed'};
    return {image:ObjC.unwrap(bytes.base64EncodedStringWithOptions(0))};
  }
  ObjC.import('Carbon');
  if (!$.IsSecureEventInputEnabled) ObjC.bindFunction('IsSecureEventInputEnabled',['bool',[]]);
  if ($.IsSecureEventInputEnabled()) return {error:'desktop_secure_input'};
  if (p.op==='clipboard_read' || p.op==='clipboard_write') {
    const board=$.NSPasteboard.generalPasteboard, type=$.NSPasteboardTypeString;
    if (p.op==='clipboard_read') {
      const text=ObjC.unwrap(board.stringForType(type));
      if (typeof text!=='string' || !text.length) return {error:'desktop_clipboard_unavailable'};
      if (text.length>4096) return {error:'desktop_result_too_large'};
      return {text:text};
    }
    board.clearContents;
    return board.setStringForType(p.text,type)?{}:{error:'desktop_clipboard_unavailable'};
  }
  if (!$.CGPreflightPostEventAccess) ObjC.bindFunction('CGPreflightPostEventAccess',['bool',[]]);
  if (!$.AXIsProcessTrusted() || !$.CGPreflightPostEventAccess()) return {error:'desktop_missing_accessibility'};
  let down,up;
  if (p.op==='key') {
    const k={Enter:36,Escape:53,Space:49,Tab:48,Backspace:51,ArrowLeft:123,ArrowRight:124,ArrowUp:126,ArrowDown:125,Home:115,End:119,PageUp:116,PageDown:121}[p.key];
    down=$.CGEventCreateKeyboardEvent(null,k,true); up=$.CGEventCreateKeyboardEvent(null,k,false);
  } else if (p.op==='click') {
    const b=$.CGDisplayBounds($.CGMainDisplayID());
    const pt=$.CGPointMake(b.origin.x+p.x*(b.size.width-1),b.origin.y+p.y*(b.size.height-1));
    down=$.CGEventCreateMouseEvent(null,1,pt,0); up=$.CGEventCreateMouseEvent(null,2,pt,0);
  } else return {error:'invalid_params'};
  $.CGEventPost(0,down); $.CGEventPost(0,up);
  return {};
}
JSON.stringify(act())`

func obdInteract(ctx context.Context, u obdUser, op obdOperation) (obdReply, error) {
	if consoleUser() != os.Geteuid() {
		return obdReply{}, obdChanged
	}
	data, err := json.Marshal(struct {
		obdOperation
		Prompt string `json:"prompt"`
	}{op, op.prompt()})
	if err != nil {
		return obdReply{}, obdBadRequest
	}
	cmd := exec.CommandContext(ctx, "/usr/bin/osascript", "-l", "JavaScript", "-e", obdMacAction)
	cmd.Stdin = bytes.NewReader(data)
	raw, err := cmd.Output()
	var r obdReply
	if err != nil || json.Unmarshal(raw, &r) != nil {
		return obdReply{}, errors.New("desktop_macos_permission_or_api_unavailable")
	}
	if r.Error != "" {
		return obdReply{}, errors.New(r.Error)
	}
	return r, nil
}
