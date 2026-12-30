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

	"openbear/node/desktop/mac"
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

// Direct screen capture and input via macOS APIs without per-action dialogs.
// Permissions belong to THIS caller; no user-provided value is evaluated as code.
const obdMacAction = obdMacSession + `
function act() {
  const data=$.NSFileHandle.fileHandleWithStandardInput.readDataToEndOfFile;
  const p=JSON.parse(ObjC.unwrap($.NSString.alloc.initWithDataEncoding(data,$.NSUTF8StringEncoding)));
  if (p.op==='screenshot') {
    if (!$.CGPreflightScreenCaptureAccess) ObjC.bindFunction('CGPreflightScreenCaptureAccess',['bool',[]]);
    if (!$.CGPreflightScreenCaptureAccess()) return {error:'desktop_missing_screen_recording'};
    const picture=$.CGDisplayCreateImage($.CGMainDisplayID());
    if (!picture) return {error:'desktop_capture_failed'};
    const bitmap=$.NSBitmapImageRep.alloc.initWithCGImage(picture);
    const bytes=bitmap.representationUsingTypeProperties(3,$({NSImageCompressionFactor:0.88}));
    if (!bytes.length || bytes.length>9437184) return {error:'desktop_capture_failed'};
    return {image:ObjC.unwrap(bytes.base64EncodedStringWithOptions(0))};
  }
  if (!$.CGPreflightPostEventAccess) ObjC.bindFunction('CGPreflightPostEventAccess',['bool',[]]);
  if (!$.AXIsProcessTrusted() || !$.CGPreflightPostEventAccess()) return {error:'desktop_missing_accessibility'};
  if (p.checkHeld) {
    const busy=()=>{
      // Combined session state includes the legacy viewer's posted events.
      for (let i=0;i<3;i++) if ($.CGEventSourceButtonState(0,i)) return true;
      for (let i=0;i<128;i++) if ($.CGEventSourceKeyState(0,i)) return true;
      return false;
    };
    const until=Date.now()+1000;
    while (busy()) {
      if (Date.now()>=until) return {error:'desktop_input_busy'};
      $.NSThread.sleepForTimeInterval(0.015);
    }
  }
  if (p.op==='key') {
    if (p.text && p.text.length) {
      if (!$.CGEventKeyboardSetUnicodeString) {
        ObjC.bindFunction('CGEventKeyboardSetUnicodeString',['void',['void*','unsigned long','void*']]);
      }
      const str=p.text.replace(/\r\n?/g,'\n');
      for (let i=0; i<str.length; ) {
        if (str[i]==='\n' || str[i]==='\t') {
          const code=str[i]==='\n'?36:48;
          const d=$.CGEventCreateKeyboardEvent(null,code,true);
          const u=$.CGEventCreateKeyboardEvent(null,code,false);
          if (!d || !u) return {error:i ? 'desktop_input_incomplete' : 'desktop_input_denied'};
          $.CGEventPost(0,d); $.CGEventPost(0,u);
          i++;
          continue;
        }
        let j=i;
        while (j<str.length && j-i<16 && str[j]!=='\n' && str[j]!=='\t') j++;
        if (j<str.length && str.charCodeAt(j-1)>=0xd800 && str.charCodeAt(j-1)<=0xdbff) j++;
        const chunk=str.slice(i,j);
        const ns=$.NSString.stringWithString(chunk);
        const buf=ns.dataUsingEncoding($.NSUTF16LittleEndianStringEncoding);
        const d=$.CGEventCreateKeyboardEvent(null,0,true);
        const u=$.CGEventCreateKeyboardEvent(null,0,false);
        if (!d || !u) return {error:i ? 'desktop_input_incomplete' : 'desktop_input_denied'};
        $.CGEventKeyboardSetUnicodeString(d,ns.length,buf.bytes);
        $.CGEventKeyboardSetUnicodeString(u,ns.length,buf.bytes);
        $.CGEventPost(0,d); $.CGEventPost(0,u);
        i=j;
      }
      return {};
    }
    if (!p.chord || !p.chord.length) return {error:'invalid_desktop_key'};
    const events=[];
    for (const e of p.chord) {
      const ev=$.CGEventCreateKeyboardEvent(null,e.key,e.down);
      if (!ev) return {error:'desktop_input_denied'};
      $.CGEventSetFlags(ev,e.flags);
      events.push(ev);
    }
    for (const event of events) $.CGEventPost(0,event);
    return {};
  }
  if (p.op==='click') {
    const b=$.CGDisplayBounds($.CGMainDisplayID());
    const pt=$.CGPointMake(b.origin.x+p.x*(b.size.width-1),b.origin.y+p.y*(b.size.height-1));
    const down=$.CGEventCreateMouseEvent(null,1,pt,0);
    const up=$.CGEventCreateMouseEvent(null,2,pt,0);
    $.CGEventPost(0,down); $.CGEventPost(0,up);
    return {};
  }
  return {error:'invalid_params'};
}
JSON.stringify(act())`

func obdKeySupported(code string) bool { return macdesk.HasUserKey(code) }

// open passes argv only when launching a new instance. Place every argument
// after --args, including options and empty strings, never among the URLs.
func obdOpenArgs(target string, args []string, selector ...string) []string {
	var argv []string
	if len(args) > 0 {
		argv = append(argv, "-n")
	}
	argv = append(argv, selector...)
	argv = append(argv, target)
	if len(args) > 0 {
		argv = append(argv, "--args")
		argv = append(argv, args...)
	}
	return argv
}

func obdLaunchDarwin(ctx context.Context, op obdOperation) error {
	target := op.App
	open := func(selector ...string) error {
		return exec.CommandContext(ctx, "/usr/bin/open", obdOpenArgs(target, op.Args, selector...)...).Run()
	}
	if op.isURI() {
		return open()
	}
	if filepath.IsAbs(target) || strings.Contains(target, "/") {
		path, err := filepath.Abs(target)
		if err != nil {
			return err
		}
		target = path
		if strings.HasSuffix(strings.ToLower(target), ".app") {
			return open()
		}
		st, err := os.Stat(target)
		if err != nil {
			return err
		}
		if st.IsDir() || st.Mode()&0o111 == 0 {
			return open()
		}
		cmd := exec.Command(target, op.Args...)
		if err := cmd.Start(); err != nil {
			return err
		}
		return cmd.Process.Release()
	}
	if open("-a") == nil {
		return nil
	}
	if strings.Contains(target, ".") && open("-b") == nil {
		return nil
	}
	if ctx.Err() != nil {
		return ctx.Err()
	}
	if resolved, err := exec.LookPath(target); err == nil {
		cmd := exec.Command(resolved, op.Args...)
		if err := cmd.Start(); err == nil {
			return cmd.Process.Release()
		}
	}
	if path, err := filepath.Abs(target); err == nil {
		if _, err := os.Stat(path); err == nil {
			target = path
			return open()
		}
	}
	if len(op.Args) == 0 {
		return open()
	}
	return errors.New("desktop_app_launch_failed")
}

func obdInteract(ctx context.Context, u obdUser, op obdOperation) (obdReply, error) {
	if consoleUser() != os.Geteuid() {
		return obdReply{}, obdChanged
	}
	switch op.Op {
	case "open_app":
		if err := obdLaunchDarwin(ctx, op); err != nil {
			return obdReply{}, errors.New("desktop_app_launch_failed")
		}
		return obdReply{}, nil
	case "clipboard_read":
		cmd := exec.CommandContext(ctx, "/usr/bin/pbpaste")
		cmd.Env = append(os.Environ(), "LC_CTYPE=UTF-8")
		out, err := cmd.Output()
		if err != nil || len(out) == 0 {
			return obdReply{}, errors.New("desktop_clipboard_unavailable")
		}
		return obdReply{Text: string(out)}, nil
	case "clipboard_write":
		cmd := exec.CommandContext(ctx, "/usr/bin/pbcopy")
		cmd.Env = append(os.Environ(), "LC_CTYPE=UTF-8")
		cmd.Stdin = strings.NewReader(op.Text)
		if err := cmd.Run(); err != nil {
			return obdReply{}, errors.New("desktop_clipboard_unavailable")
		}
		return obdReply{}, nil
	}
	var chord []macdesk.KeyEvent
	if op.Op == "key" && op.Key != "" {
		chord = macdesk.UserChord(op.Key)
	}
	data, err := json.Marshal(struct {
		obdOperation
		Chord []macdesk.KeyEvent `json:"chord,omitempty"`
	}{op, chord})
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
