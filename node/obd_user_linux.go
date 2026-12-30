package node

import (
	"bufio"
	"context"
	"errors"
	"io"
	"net/url"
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

func obdKeySupported(code string) bool { return linuxdesk.HasUserKey(code) }

// gtk-launch uses desktop-file semantics, not argv. GIO converts local file
// URIs as needed; a remote URI on a %f/%F handler can be silently discarded
// even when gtk-launch exits successfully. Check the user's active entry.
func obdDesktopAcceptsURI(id string) bool {
	if filepath.Base(id) != id {
		return false
	}
	if !strings.HasSuffix(id, ".desktop") {
		id += ".desktop"
	}
	home := os.Getenv("XDG_DATA_HOME")
	if home == "" {
		home = filepath.Join(os.Getenv("HOME"), ".local", "share")
	}
	dirs := os.Getenv("XDG_DATA_DIRS")
	if dirs == "" {
		dirs = "/usr/local/share:/usr/share"
	}
	for _, dir := range append([]string{home}, filepath.SplitList(dirs)...) {
		if !filepath.IsAbs(dir) {
			continue
		}
		file, err := os.Open(filepath.Join(dir, "applications", id))
		if err != nil {
			continue
		}
		defer file.Close()
		scan := bufio.NewScanner(file)
		main := false
		for scan.Scan() {
			line := strings.TrimSpace(scan.Text())
			if strings.HasPrefix(line, "[") {
				main = line == "[Desktop Entry]"
				continue
			}
			name, value, _ := strings.Cut(line, "=")
			if !main || strings.TrimSpace(name) != "Exec" {
				continue
			}
			value = strings.ReplaceAll(value, "%%", "")
			return strings.Contains(value, "%u") || strings.Contains(value, "%U")
		}
		return false
	}
	return false
}

func obdDesktopArgs(id string, items []string) ([]string, error) {
	args := []string{"--", id}
	remote := false
	for _, arg := range items {
		if arg == "" || strings.HasPrefix(arg, "-") {
			return nil, obdUnsupportedArgs
		}
		if u, err := url.Parse(arg); err == nil && u.Scheme != "" {
			remote = remote || u.Scheme != "file" || (u.Host != "" && u.Host != "localhost")
			args = append(args, arg)
			continue
		}
		if !filepath.IsAbs(arg) && !strings.Contains(arg, "/") {
			if _, err := os.Stat(arg); err != nil {
				return nil, obdUnsupportedArgs
			}
		}
		path, err := filepath.Abs(arg)
		if err != nil {
			return nil, err
		}
		uri := url.URL{Scheme: "file", Path: path}
		args = append(args, uri.String())
	}
	if remote && !obdDesktopAcceptsURI(id) {
		return nil, obdUnsupportedArgs
	}
	return args, nil
}

func obdLaunchLinux(ctx context.Context, op obdOperation) error {
	if ctx.Err() != nil {
		return ctx.Err()
	}
	target := op.App
	openDocument := func() error {
		if len(op.Args) != 0 {
			return obdUnsupportedArgs
		}
		// Starting xdg-open alone says nothing about whether it found a handler.
		return exec.CommandContext(ctx, "/usr/bin/xdg-open", target).Run()
	}
	if op.isURI() {
		return openDocument()
	}
	if filepath.IsAbs(target) {
		st, err := os.Stat(target)
		if err != nil {
			return err
		}
		if st.IsDir() || st.Mode()&0o111 == 0 {
			return openDocument()
		}
	}
	if resolved, err := exec.LookPath(target); err == nil {
		cmd := exec.Command(resolved, op.Args...)
		if err := cmd.Start(); err != nil {
			return err
		}
		return cmd.Process.Release()
	}
	args, err := obdDesktopArgs(target, op.Args)
	if err != nil {
		return err
	}
	if err := exec.CommandContext(ctx, "/usr/bin/gtk-launch", args...).Run(); err == nil || ctx.Err() != nil || len(op.Args) != 0 {
		return err
	}
	return openDocument()
}

func obdInteract(ctx context.Context, u obdUser, op obdOperation) (obdReply, error) {
	display := os.Getenv("DISPLAY")
	if u.Kind != "x11" || !obdLocalDisplay.MatchString(display) {
		return obdReply{}, errors.New("desktop_x11_unavailable")
	}
	x, err := linuxdesk.OpenUserX11(display, 0)
	if err != nil {
		return obdReply{}, errors.New("desktop_x11_permission_denied")
	}
	defer x.Close()
	if op.CheckHeld && (op.Op == "key" || op.Op == "click") {
		if err := obdWaitIdle(ctx, x.InputIdle); err != nil {
			return obdReply{}, err
		}
	}
	if op.Op == "open_app" {
		if err := obdLaunchLinux(ctx, op); err != nil {
			if errors.Is(err, obdUnsupportedArgs) {
				return obdReply{}, err
			}
			if ctx.Err() != nil {
				return obdReply{}, obdLost
			}
			return obdReply{}, errors.New("desktop_app_launch_failed")
		}
		return obdReply{}, nil
	}
	if op.Op == "clipboard_write" {
		// X11 needs an owner to continue serving the selection after this
		// worker exits. Prefer xclip, falling back to xsel.
		for _, argv := range [][]string{
			{"/usr/bin/xclip", "-selection", "clipboard", "-in"},
			{"/usr/bin/xsel", "--clipboard", "--input"},
		} {
			if _, err := exec.LookPath(argv[0]); err != nil {
				continue
			}
			cmd := exec.CommandContext(ctx, argv[0], argv[1:]...)
			cmd.Stdin = strings.NewReader(op.Text)
			if err := cmd.Run(); err == nil {
				return obdReply{}, nil
			}
		}
		return obdReply{}, errors.New("desktop_xclip_unavailable")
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
		if op.Text != "" {
			// Finish cleanup before the service's 45s worker deadline.
			input, cancel := context.WithTimeout(ctx, 40*time.Second)
			defer cancel()
			err := x.TypeTextContext(input, op.Text)
			if err != nil && !errors.Is(err, linuxdesk.ErrInputIncomplete) && !errors.Is(err, linuxdesk.ErrTextTooLong) {
				err = errors.New("desktop_input_denied")
			}
			return obdReply{}, err
		}
		return obdReply{}, x.Tap(op.Key, 0, 0)
	case "click":
		return obdReply{}, x.Tap("", *op.X, *op.Y)
	}
	return obdReply{}, obdBadRequest
}
