//go:build unix

package node

import (
	"context"
	"encoding/json"
	"io"
	"os"
	"os/exec"
	"os/user"
	"path/filepath"
	"runtime"
	"strconv"
	"syscall"
	"time"
)

type obdLoginSession struct {
	obdUser
	account *user.User
	display string
}

func (*obdLoginSession) close()          {}
func (*obdLoginSession) checkSAS() error { return obdNoSAS }

func obdUnixLogin(uid, id, kind string) (*obdLoginSession, error) {
	n, err := strconv.ParseUint(uid, 10, 32)
	if err != nil || n == 0 || n >= 0xffffffff || id == "" {
		return nil, obdNoSession
	}
	if os.Geteuid() != 0 && os.Geteuid() != int(n) {
		return nil, obdDenied
	}
	u, err := user.LookupId(uid)
	if err != nil || u.Uid != uid || !filepath.IsAbs(u.HomeDir) || u.HomeDir == "/" || u.Username == "" {
		return nil, obdDenied
	}
	return &obdLoginSession{obdUser: obdUser{Session: uid + ":" + id, Username: u.Username, Home: u.HomeDir, Kind: kind}, account: u}, nil
}

func (s *obdLoginSession) run(ctx context.Context, j obdJob) (obdReply, error) {
	exe, err := os.Executable()
	if err != nil {
		return obdReply{}, obdDenied
	}
	cmd, err := s.command(ctx, exe)
	if err != nil {
		return obdReply{}, err
	}
	// Only an already unprivileged, same-login node may supply its own
	// XDG root. Never pass the service account's config path to the worker.
	if uid := os.Getuid(); runtime.GOOS == "linux" && j.Method == "desktop.clientCore" &&
		uid > 0 && uid == os.Geteuid() && s.account.Uid == strconv.Itoa(uid) {
		if xdg := os.Getenv("XDG_CONFIG_HOME"); xdg != "" {
			cmd.Env = append(cmd.Env, "XDG_CONFIG_HOME="+xdg)
		}
	}
	cmd.Dir = "/"
	cmd.WaitDelay = 3 * time.Second
	in, err := cmd.StdinPipe()
	if err != nil {
		return obdReply{}, obdDenied
	}
	defer in.Close()
	out, err := cmd.StdoutPipe()
	if err != nil {
		return obdReply{}, obdDenied
	}
	// Let the worker cancel the command's process group before escalation.
	cmd.Cancel = func() error { return in.Close() }
	if err = cmd.Start(); err != nil {
		return obdReply{}, obdDenied
	}
	var answer obdReply
	err = writeOBDJob(in, j)
	if err == nil {
		err = json.NewDecoder(io.LimitReader(out, maxMessage)).Decode(&answer)
	}
	if err != nil {
		in.Close()
		out.Close()
	}
	if waitErr := cmd.Wait(); waitErr != nil || err != nil {
		if err == io.EOF && ctx.Err() == nil {
			return obdReply{}, obdDenied
		}
		return obdReply{}, obdLost
	}
	return answer, nil
}

func RunDesktopUserWorker(ctx context.Context, args []string) error {
	if len(args) != 0 || os.Geteuid() == 0 || os.Getuid() != os.Geteuid() {
		return obdDenied
	}
	return obdServe(ctx, os.Stdin, os.Stdout)
}

func RunDesktopWinlogonWorker(_ context.Context, _ []string) error {
	return obdDenied
}

func obdOwnLogin(u obdUser) bool {
	account, err := user.Current()
	if os.Geteuid() <= 0 || err != nil || account.Username != u.Username || account.HomeDir != u.Home {
		return false
	}
	if runtime.GOOS == "linux" && u.Kind == "x11" {
		// Only this login's own GDM authority path, otherwise the standard
		// ~/.Xauthority. The privileged parent never reads either file.
		path := filepath.Join(os.Getenv("XDG_RUNTIME_DIR"), "gdm", "Xauthority")
		if st, err := os.Stat(path); err == nil && st.Mode().IsRegular() {
			os.Setenv("XAUTHORITY", path)
		}
	}
	return true
}

func obdExec(ctx context.Context, raw json.RawMessage) (ExecResult, error) { return Exec(ctx, raw) }

// Never carry the privileged service's environment (including any credentials)
// into a login or use user-supplied environment variables before dropping uid.
func (s *obdLoginSession) environment() []string {
	return []string{"HOME=" + s.Home, "USER=" + s.Username, "LOGNAME=" + s.Username, "LANG=" + utf8Locale(),
		"SHELL=" + execShell(), "PATH=/usr/bin:/bin:/usr/sbin:/sbin:/usr/local/bin:/opt/homebrew/bin"}
}

func (s *obdLoginSession) directCommand(ctx context.Context, exe string) *exec.Cmd {
	cmd := exec.CommandContext(ctx, exe, "desktop-user-worker")
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	cmd.Env = s.environment()
	return cmd
}
