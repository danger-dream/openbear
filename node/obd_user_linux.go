package node

import (
	"bufio"
	"context"
	"errors"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"syscall"
	"time"

	"openbear/node/desktop/linux"
)

var obdLocalDisplay = regexp.MustCompile(`^:[0-9]{1,5}(\.[0-9]+)?$`)
var obdSessionID = regexp.MustCompile(`^[a-zA-Z0-9_]+$`)

func obdSeat(raw string) map[string]string {
	p := map[string]string{}
	for _, line := range strings.Split(raw, "\n") {
		if field, value, ok := strings.Cut(line, "="); ok {
			p[field] = value
		}
	}
	if p["Class"] != "user" || p["Remote"] != "no" || p["Active"] != "yes" || p["State"] != "active" ||
		(p["Type"] != "x11" && p["Type"] != "wayland") || p["User"] == "0" || p["User"] == "" {
		return nil
	}
	return p
}

// Ask logind, not the first socket under /tmp, a container, a greeter, or
// the environment of another process. Never guess between active seats.
func obdLogin(ctx context.Context) (*obdLoginSession, error) {
	ctx, cancel := context.WithTimeout(ctx, 4*time.Second)
	defer cancel()
	list, err := exec.CommandContext(ctx, "/usr/bin/loginctl", "list-sessions", "--no-legend", "--no-pager").Output()
	if err != nil {
		return nil, errors.New("desktop_logind_unavailable")
	}
	var found *obdLoginSession
	for _, line := range strings.Split(string(list), "\n") {
		fields := strings.Fields(line)
		if len(fields) == 0 || !obdSessionID.MatchString(fields[0]) {
			continue
		}
		id := fields[0]
		raw, err := exec.CommandContext(ctx, "/usr/bin/loginctl", "show-session", id,
			"-p", "Active", "-p", "State", "-p", "Class", "-p", "Remote", "-p", "User", "-p", "Type", "-p", "Display", "-p", "LockedHint").Output()
		if err != nil {
			return nil, errors.New("desktop_session_lookup_failed")
		}
		p := obdSeat(string(raw))
		if p == nil {
			continue
		}
		if found != nil {
			return nil, errors.New("desktop_multiple_sessions")
		}
		found, err = obdUnixLogin(p["User"], id, p["Type"])
		if err != nil {
			return nil, err
		}
		found.Locked = p["LockedHint"] != "no"
		if obdLocalDisplay.MatchString(p["Display"]) {
			found.display = p["Display"]
		}
	}
	if found == nil {
		return nil, obdNoSession
	}
	return found, nil
}

func (s *obdLoginSession) command(ctx context.Context, exe string) (*exec.Cmd, error) {
	cmd := s.directCommand(ctx, exe)
	uid := s.account.Uid
	run := "/run/user/" + uid
	cmd.Env = append(cmd.Env, "XDG_RUNTIME_DIR="+run, "DBUS_SESSION_BUS_ADDRESS=unix:path="+run+"/bus", "XDG_SESSION_TYPE="+s.Kind)
	if s.display != "" {
		cmd.Env = append(cmd.Env, "DISPLAY="+s.display)
	}
	if os.Geteuid() == 0 {
		n, err := strconv.ParseUint(uid, 10, 32)
		gid, gidErr := strconv.ParseUint(s.account.Gid, 10, 32)
		groups, groupErr := s.account.GroupIds()
		if err != nil || n == 0 || gidErr != nil || groupErr != nil {
			return nil, obdDenied
		}
		cred := &syscall.Credential{Uid: uint32(n), Gid: uint32(gid)}
		for _, group := range groups {
			g, err := strconv.ParseUint(group, 10, 32)
			if err != nil {
				return nil, obdDenied
			}
			cred.Groups = append(cred.Groups, uint32(g))
		}
		cmd.SysProcAttr.Credential = cred
	}
	return cmd, nil
}

// Parse freedesktop user-dirs.dirs as data only, never source it in a shell.
func obdXDGDirs(u *obdUser, r io.Reader) error {
	scan := bufio.NewScanner(r)
	for scan.Scan() {
		name, value, _ := strings.Cut(strings.TrimSpace(scan.Text()), "=")
		var dest *string
		switch strings.TrimSpace(name) {
		case "XDG_DESKTOP_DIR":
			dest = &u.Desktop
		case "XDG_DOWNLOAD_DIR":
			dest = &u.Downloads
		default:
			continue
		}
		value = strings.TrimSpace(value)
		if len(value) < 2 || value[0] != '"' || value[len(value)-1] != '"' {
			return errors.New("desktop_invalid_xdg_dirs")
		}
		value = value[1 : len(value)-1]
		if value == "$HOME" || strings.HasPrefix(value, "$HOME/") {
			value = u.Home + value[5:]
		}
		value = strings.NewReplacer(`\\`, `\`, `\"`, `"`, `\$`, `$`).Replace(value)
		if !filepath.IsAbs(value) || strings.IndexByte(value, 0) >= 0 {
			return errors.New("desktop_invalid_xdg_dirs")
		}
		*dest = filepath.Clean(value)
	}
	if scan.Err() != nil {
		return errors.New("desktop_invalid_xdg_dirs")
	}
	return nil
}

func obdFolders(_ context.Context, u *obdUser) error {
	u.Desktop, u.Downloads = filepath.Join(u.Home, "Desktop"), filepath.Join(u.Home, "Downloads")
	file, err := os.Open(filepath.Join(u.Home, ".config", "user-dirs.dirs"))
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return obdDenied
	}
	defer file.Close()
	if st, err := file.Stat(); err != nil || !st.Mode().IsRegular() || st.Size() > 64<<10 {
		return errors.New("desktop_invalid_xdg_dirs")
	}
	return obdXDGDirs(u, io.LimitReader(file, 64<<10))
}

func obdLinuxConsent(ctx context.Context, message string) error {
	ctx, cancel := context.WithTimeout(ctx, 60*time.Second)
	defer cancel()
	for _, argv := range [][]string{
		{"/usr/bin/zenity", "--question", "--default-cancel", "--no-markup", "--title=OpenBear", "--text=" + message},
		{"/usr/bin/kdialog", "--title", "OpenBear", "--warningyesno", message, "--defaultno"},
		{"/usr/bin/xmessage", "-center", "-title", "OpenBear", "-buttons", "Deny:1,Allow once:0", "-default", "Deny", message},
	} {
		if _, err := exec.LookPath(argv[0]); err != nil {
			continue
		}
		if exec.CommandContext(ctx, argv[0], argv[1:]...).Run() != nil {
			return obdDeclined
		}
		return nil
	}
	return errors.New("desktop_consent_dialog_missing")
}

func obdInteract(ctx context.Context, u obdUser, op obdOperation) (obdReply, error) {
	display := os.Getenv("DISPLAY")
	if u.Kind != "x11" || !obdLocalDisplay.MatchString(display) {
		return obdReply{}, errors.New("desktop_x11_unavailable")
	}
	// Establish that the login is authorized to use this display before
	// attributing a failed confirmation to the person at the keyboard.
	x, err := linuxdesk.OpenUserX11(display)
	if err != nil {
		return obdReply{}, errors.New("desktop_x11_permission_denied")
	}
	defer x.Close()
	if err := obdLinuxConsent(ctx, "允许 OpenBear 执行以下操作吗？\n"+op.prompt()); err != nil {
		return obdReply{}, err
	}
	current, err := obdLogin(ctx)
	if err != nil || current.Session != u.Session || current.display != display || current.Kind != "x11" {
		return obdReply{}, obdChanged
	}
	if current.Locked {
		return obdReply{}, obdLocked
	}
	if op.Op == "open_app" {
		if err := exec.CommandContext(ctx, "/usr/bin/gtk-launch", op.App).Run(); err != nil {
			return obdReply{}, errors.New("desktop_app_launch_failed")
		}
		return obdReply{}, nil
	}
	if op.Op == "clipboard_write" {
		// X11 needs an owner to continue serving the selection after this
		// worker exits. xclip handles that lifetime until ownership changes.
		cmd := exec.CommandContext(ctx, "/usr/bin/xclip", "-selection", "clipboard", "-in")
		cmd.Stdin = strings.NewReader(op.Text)
		if err := cmd.Run(); err != nil {
			return obdReply{}, errors.New("desktop_xclip_unavailable")
		}
		return obdReply{}, nil
	}
	switch op.Op {
	case "screenshot":
		data, w, h, err := x.Still()
		if err != nil {
			return obdReply{}, err
		}
		return obdJPEG(data, w, h)
	case "clipboard_read":
		text, err := x.GetClipboard(ctx)
		if err != nil || text == "" {
			return obdReply{}, errors.New("desktop_clipboard_unavailable")
		}
		return obdReply{Text: text}, nil
	case "key":
		return obdReply{}, x.Tap(op.Key, 0, 0)
	case "click":
		return obdReply{}, x.Tap("", *op.X, *op.Y)
	}
	return obdReply{}, obdBadRequest
}
