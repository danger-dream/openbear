package node

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"runtime"
	"strings"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
	"openbear/node/desktop/windows"
)

type obdLoginSession struct {
	obdUser
	token windows.Token
	sid   string
}

func (s *obdLoginSession) close() { s.token.Close() }

func obdWindowsIdentity(token windows.Token) (string, string, error) {
	user, err := token.GetTokenUser()
	var elevated, n uint32
	if err != nil || user.User.Sid.IsWellKnown(windows.WinLocalSystemSid) ||
		windows.GetTokenInformation(token, windows.TokenElevation, (*byte)(unsafe.Pointer(&elevated)), 4, &n) != nil || elevated != 0 {
		return "", "", obdDenied
	}
	// TOKEN_STATISTICS starts with TokenId, AuthenticationId (two LUIDs).
	// Pin to this logon, not just a potentially recycled WTS session number.
	var stats [16]uint64
	if windows.GetTokenInformation(token, windows.TokenStatistics, (*byte)(unsafe.Pointer(&stats[0])), uint32(unsafe.Sizeof(stats)), &n) != nil || n < 16 {
		return "", "", obdDenied
	}
	return user.User.Sid.String(), fmt.Sprintf("wts:%x", stats[1]), nil
}

func obdLogin(ctx context.Context) (*obdLoginSession, error) {
	id, locked, err := windesk.ActiveUserSession()
	if err != nil {
		return nil, err
	}
	var t windows.Token
	// Only the signed-in user's normal WTS token. Never switch sessions,
	// attach a disconnected console, use SYSTEM or request a linked token.
	if windows.WTSQueryUserToken(id, &t) != nil {
		return nil, obdDenied
	}
	sid, session, err := obdWindowsIdentity(t)
	if err != nil {
		t.Close()
		return nil, err
	}
	u, err := t.GetTokenUser()
	if err != nil {
		t.Close()
		return nil, obdDenied
	}
	name, domain, _, err := u.User.Sid.LookupAccount("")
	home, homeErr := t.GetUserProfileDirectory()
	if err != nil || name == "" || homeErr != nil || home == "" {
		t.Close()
		return nil, obdDenied
	}
	return &obdLoginSession{obdUser: obdUser{Username: domain + `\` + name, Home: home, Kind: "windows", Locked: locked, Session: session}, token: t, sid: sid}, nil
}

const obdPipe = `\\.\pipe\OpenBearDesktopUser-`

// Windows service and GUI sessions cannot inherit each other's handles.
// Use one private local pipe, with a per-login ACL, one instance, no remote
// clients and client-PID verification before sending ANY job data.
func (s *obdLoginSession) run(ctx context.Context, j obdJob) (obdReply, error) {
	var nonce [16]byte
	if _, err := rand.Read(nonce[:]); err != nil {
		return obdReply{}, obdDenied
	}
	name := obdPipe + hex.EncodeToString(nonce[:])
	sd, err := windows.SecurityDescriptorFromString("D:P(A;;GA;;;SY)(A;;GRGW;;;" + s.sid + ")")
	if err != nil {
		return obdReply{}, obdDenied
	}
	sa := windows.SecurityAttributes{SecurityDescriptor: sd}
	sa.Length = uint32(unsafe.Sizeof(sa))
	h, err := windows.CreateNamedPipe(windows.StringToUTF16Ptr(name), windows.PIPE_ACCESS_DUPLEX|windows.FILE_FLAG_FIRST_PIPE_INSTANCE,
		windows.PIPE_REJECT_REMOTE_CLIENTS|windows.PIPE_NOWAIT, 1, 64<<10, 64<<10, 0, &sa)
	if err != nil {
		return obdReply{}, obdDenied
	}
	pipe := os.NewFile(uintptr(h), name)
	defer pipe.Close()
	exe, err := os.Executable()
	if err != nil {
		return obdReply{}, obdDenied
	}
	var env *uint16
	if windows.CreateEnvironmentBlock(&env, s.token, false) != nil {
		return obdReply{}, obdDenied
	}
	defer windows.DestroyEnvironmentBlock(env)
	si := windows.StartupInfo{Desktop: windows.StringToUTF16Ptr(`winsta0\default`)}
	si.Cb = uint32(unsafe.Sizeof(si))
	line := windows.ComposeCommandLine([]string{exe, "desktop-user-worker", name})
	var pi windows.ProcessInformation
	if windows.CreateProcessAsUser(s.token, windows.StringToUTF16Ptr(exe), windows.StringToUTF16Ptr(line), nil, nil, false,
		windows.CREATE_UNICODE_ENVIRONMENT|windows.CREATE_NO_WINDOW|windows.CREATE_SUSPENDED, env, windows.StringToUTF16Ptr(s.Home), &si, &pi) != nil {
		return obdReply{}, obdDenied
	}
	defer windows.CloseHandle(pi.Process)
	defer windows.CloseHandle(pi.Thread)
	job, err := windows.CreateJobObject(nil, nil)
	if err != nil {
		windows.TerminateProcess(pi.Process, 1)
		return obdReply{}, obdDenied
	}
	defer windows.CloseHandle(job)
	if windows.AssignProcessToJobObject(job, pi.Process) != nil {
		windows.TerminateProcess(pi.Process, 1)
		return obdReply{}, obdDenied
	}
	cancelled := make(chan struct{})
	stop := context.AfterFunc(ctx, func() { windows.TerminateJobObject(job, 1); close(cancelled) })
	defer func() {
		if !stop() {
			<-cancelled
		}
	}()
	if _, err := windows.ResumeThread(pi.Thread); err != nil {
		windows.TerminateJobObject(job, 1)
		return obdReply{}, obdDenied
	}
	deadline := time.Now().Add(6 * time.Second)
	var pid uint32
	for {
		// With PIPE_NOWAIT, a successful first Connect can also mean only
		// that the server is listening. Wait for a verified peer PID.
		err = windows.ConnectNamedPipe(h, nil)
		if (err == nil || errors.Is(err, windows.ERROR_PIPE_CONNECTED)) && windows.GetNamedPipeClientProcessId(h, &pid) == nil && pid != 0 {
			break
		}
		if (err != nil && !errors.Is(err, windows.ERROR_PIPE_LISTENING)) || ctx.Err() != nil || time.Now().After(deadline) {
			windows.TerminateJobObject(job, 1)
			return obdReply{}, obdDenied
		}
		time.Sleep(15 * time.Millisecond)
	}
	mode := uint32(windows.PIPE_WAIT)
	if pid != pi.ProcessId || windows.SetNamedPipeHandleState(h, &mode, nil, nil) != nil {
		windows.TerminateJobObject(job, 1)
		return obdReply{}, obdDenied
	}
	var reply obdReply
	if json.NewEncoder(pipe).Encode(j) != nil || json.NewDecoder(io.LimitReader(pipe, 14<<20)).Decode(&reply) != nil {
		windows.TerminateJobObject(job, 1)
		return obdReply{}, obdLost
	}
	return reply, nil
}

func RunDesktopUserWorker(ctx context.Context, args []string) error {
	if len(args) != 1 || len(args[0]) != len(obdPipe)+32 || !strings.HasPrefix(args[0], obdPipe) {
		return obdBadRequest
	}
	if _, err := hex.DecodeString(args[0][len(obdPipe):]); err != nil {
		return obdBadRequest
	}
	if _, _, err := obdWindowsIdentity(windows.GetCurrentProcessToken()); err != nil {
		return obdDenied
	}
	h, err := windows.CreateFile(windows.StringToUTF16Ptr(args[0]), windows.GENERIC_READ|windows.GENERIC_WRITE, 0, nil, windows.OPEN_EXISTING,
		windows.SECURITY_SQOS_PRESENT|windows.SECURITY_IDENTIFICATION, 0)
	if err != nil {
		return obdDenied
	}
	pipe := os.NewFile(uintptr(h), args[0])
	defer pipe.Close()
	return obdServe(ctx, pipe, pipe)
}

func obdOwnLogin(u obdUser) bool {
	_, session, err := obdWindowsIdentity(windows.GetCurrentProcessToken())
	return err == nil && session == u.Session
}

func obdFolders(ctx context.Context, u *obdUser) error {
	// Resolve in the user's own profile, including OneDrive and redirected folders.
	desktop, err := windows.KnownFolderPath(windows.FOLDERID_Desktop, windows.KF_FLAG_DONT_VERIFY)
	downloads, downErr := windows.KnownFolderPath(windows.FOLDERID_Downloads, windows.KF_FLAG_DONT_VERIFY)
	if err != nil || downErr != nil {
		return obdDenied
	}
	u.Desktop, u.Downloads = desktop, downloads
	return nil
}

func obdExec(ctx context.Context, raw json.RawMessage) (ExecResult, error) {
	return execWindows(ctx, raw, true)
}

func obdInteract(ctx context.Context, u obdUser, op obdOperation) (obdReply, error) {
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	user32 := windows.NewLazySystemDLL("user32.dll")
	obdWindowsDPI(user32.NewProc("SetProcessDpiAwarenessContext"), user32.NewProc("SetProcessDPIAware"))
	if !windesk.UserDesktopReady() {
		return obdReply{}, obdLocked
	}
	msg := "允许 OpenBear 执行以下操作吗？\n" + op.prompt()
	ok, err := windows.MessageBox(0, windows.StringToUTF16Ptr(msg), windows.StringToUTF16Ptr("OpenBear"), windows.MB_YESNO|windows.MB_DEFBUTTON2|windows.MB_SETFOREGROUND)
	if err != nil || ok != 6 {
		return obdReply{}, obdDeclined
	}
	if !windesk.UserDesktopReady() {
		return obdReply{}, obdLocked
	}
	switch op.Op {
	case "open_app":
		app := op.App
		if !strings.HasSuffix(strings.ToLower(app), ".exe") {
			app += ".exe"
		}
		cmd := exec.Command(app)
		if err := cmd.Start(); err != nil {
			return obdReply{}, errors.New("desktop_app_launch_failed")
		}
		cmd.Process.Release()
		return obdReply{}, nil
	case "screenshot":
		data, w, h, err := windesk.UserStill()
		if err != nil {
			return obdReply{}, err
		}
		return obdJPEG(data, w, h)
	case "clipboard_read", "clipboard_write":
		var value *string
		if op.Op == "clipboard_write" {
			value = &op.Text
		}
		text, err := windesk.UserClipboard(ctx, value)
		if err != nil || value == nil && text == "" {
			return obdReply{}, errors.New("desktop_clipboard_unavailable")
		}
		return obdReply{Text: text}, nil
	case "key":
		return obdReply{}, windesk.UserTap(op.Key, 0, 0)
	case "click":
		return obdReply{}, windesk.UserTap("", *op.X, *op.Y)
	}
	return obdReply{}, obdBadRequest
}
