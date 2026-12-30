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
	"path/filepath"
	"runtime"
	"strings"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
	"openbear/node/desktop/windows"
)

type obdLoginSession struct {
	obdUser
	sessionID uint32
	token     windows.Token
	sid       string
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
	return &obdLoginSession{
		obdUser:   obdUser{Username: domain + `\` + name, Home: home, Kind: "windows", Locked: locked, Session: session},
		sessionID: id,
		token:     t,
		sid:       sid,
	}, nil
}

const (
	obdPipe         = `\\.\pipe\OpenBearDesktopUser-`
	obdWinlogonPipe = `\\.\pipe\OpenBearDesktopWinlogon-`
)

func obdWinlogonOp(j obdJob) bool {
	if j.Method != "desktop.interact" {
		return false
	}
	switch j.Params.Op {
	case "screenshot", "click", "key":
		return true
	}
	return false
}

// Windows service and GUI sessions cannot inherit each other's handles.
// Use one private local pipe, with a per-login ACL, one instance, no remote
// clients and client-PID verification before sending ANY job data.
func (s *obdLoginSession) run(ctx context.Context, j obdJob) (obdReply, error) {
	if s.Locked && obdWinlogonOp(j) {
		reply, err := s.runWinlogon(ctx, j)
		if !reply.skippedForDesktopChange(err) {
			return reply, err
		}
	}
	return s.runInDesktop(ctx, j, s.token, "D:P(A;;GA;;;SY)(A;;GRGW;;;"+s.sid+")", obdPipe, "desktop-user-worker", `winsta0\default`, true)
}

func (s *obdLoginSession) runWinlogon(ctx context.Context, j obdJob) (obdReply, error) {
	tok, err := windesk.DuplicateSystemTokenForSession(s.sessionID)
	if err != nil {
		return obdReply{}, obdDenied
	}
	defer tok.Close()
	return s.runInDesktop(ctx, j, tok, "D:P(A;;GA;;;SY)", obdWinlogonPipe, "desktop-winlogon-worker", `winsta0\Winlogon`, false)
}

func (s *obdLoginSession) runInDesktop(ctx context.Context, j obdJob, tok windows.Token, sddl, pipePrefix, workerCmd, desktop string, withUserEnv bool) (obdReply, error) {
	var nonce [16]byte
	if _, err := rand.Read(nonce[:]); err != nil {
		return obdReply{}, obdDenied
	}
	name := pipePrefix + hex.EncodeToString(nonce[:])
	sd, err := windows.SecurityDescriptorFromString(sddl)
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
	if withUserEnv {
		if windows.CreateEnvironmentBlock(&env, tok, false) != nil {
			return obdReply{}, obdDenied
		}
		defer windows.DestroyEnvironmentBlock(env)
	}
	si := windows.StartupInfo{Desktop: windows.StringToUTF16Ptr(desktop)}
	si.Cb = uint32(unsafe.Sizeof(si))
	line := windows.ComposeCommandLine([]string{exe, workerCmd, name})
	var dirPtr *uint16
	if withUserEnv {
		dirPtr = windows.StringToUTF16Ptr(s.Home)
	}
	var pi windows.ProcessInformation
	if windows.CreateProcessAsUser(tok, windows.StringToUTF16Ptr(exe), windows.StringToUTF16Ptr(line), nil, nil, false,
		windows.CREATE_UNICODE_ENVIRONMENT|windows.CREATE_NO_WINDOW|windows.CREATE_SUSPENDED, env, dirPtr, &si, &pi) != nil {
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
	if writeOBDJob(pipe, j) != nil || json.NewDecoder(io.LimitReader(pipe, maxMessage)).Decode(&reply) != nil {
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

// RunDesktopWinlogonWorker handles screenshot/click/key on the locked Winlogon
// desktop only. It never runs commands, opens apps or accesses user files.
func RunDesktopWinlogonWorker(ctx context.Context, args []string) error {
	if len(args) != 1 || len(args[0]) != len(obdWinlogonPipe)+32 || !strings.HasPrefix(args[0], obdWinlogonPipe) {
		return obdBadRequest
	}
	if _, err := hex.DecodeString(args[0][len(obdWinlogonPipe):]); err != nil {
		return obdBadRequest
	}
	h, err := windows.CreateFile(windows.StringToUTF16Ptr(args[0]), windows.GENERIC_READ|windows.GENERIC_WRITE, 0, nil, windows.OPEN_EXISTING,
		windows.SECURITY_SQOS_PRESENT|windows.SECURITY_IDENTIFICATION, 0)
	if err != nil {
		return obdDenied
	}
	pipe := os.NewFile(uintptr(h), args[0])
	defer pipe.Close()
	j, err := readOBDJob(pipe)
	if err != nil {
		return err
	}
	var reply obdReply
	if !obdWinlogonOp(j) || !j.Params.valid() {
		reply = obdReply{Error: obdBadRequest.Error()}
	} else {
		runtime.LockOSThread()
		defer runtime.UnlockOSThread()
		user32 := windows.NewLazySystemDLL("user32.dll")
		obdWindowsDPI(user32.NewProc("SetProcessDpiAwarenessContext"), user32.NewProc("SetProcessDPIAware"))
		if active := windesk.CurrentInputDesktopName(); active != "" && strings.EqualFold(active, "Default") {
			reply = obdReply{Error: obdSwitchedToDefault}
		} else {
			answer, actErr := obdInteractDisplayInput(j.Params.obdOperation)
			if actErr != nil {
				reply = obdReply{Error: actErr.Error()}
			} else if len(answer.Image) > 9<<20 {
				reply = obdReply{Error: "desktop_result_too_large"}
			} else {
				answer.Done = true
				reply = answer
			}
		}
	}
	return json.NewEncoder(pipe).Encode(reply)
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

func obdKeySupported(code string) bool { return windesk.HasUserKey(code) }

// ShellExecuteW receives the file separately. Its first parameter is a
// literal argument too, not argv[0] as in windows.ComposeCommandLine.
func obdShellParams(args []string) string {
	escaped := make([]string, len(args))
	for i, arg := range args {
		escaped[i] = windows.EscapeArg(arg)
	}
	return strings.Join(escaped, " ")
}

// ShellExecuteW documents lpParameters for programs, not documents. Query
// the user's effective association (including protocol handlers) rather than
// silently dropping parameters or inventing a shell command. DDE and COM
// activation have no general argv channel.
func obdWindowsOpenCommand(association string, protocol bool) []string {
	proc := windows.NewLazySystemDLL("shlwapi.dll").NewProc("AssocQueryStringW")
	if proc.Find() != nil {
		return nil
	}
	flags := uintptr(0)
	if protocol {
		flags = 0x1000 // ASSOCF_IS_PROTOCOL
	}
	name, err := windows.UTF16PtrFromString(association)
	if err != nil {
		return nil
	}
	verb := windows.StringToUTF16Ptr("open")
	buffer := make([]uint16, 32768)
	query := func(kind uintptr) string {
		n := uint32(len(buffer))
		hr, _, _ := proc.Call(flags, kind, uintptr(unsafe.Pointer(name)), uintptr(unsafe.Pointer(verb)), uintptr(unsafe.Pointer(&buffer[0])), uintptr(unsafe.Pointer(&n)))
		if hr != 0 {
			return ""
		}
		return windows.UTF16ToString(buffer)
	}
	const (
		command         = 1
		executable      = 2
		ddeCommand      = 7
		delegateExecute = 18
	)
	if query(ddeCommand) != "" || query(delegateExecute) != "" {
		return nil
	}
	argv, err := windows.DecomposeCommandLine(query(command))
	if err != nil {
		return nil
	}
	if len(argv) > 0 && !filepath.IsAbs(argv[0]) {
		if path := query(executable); strings.EqualFold(filepath.Base(path), argv[0]) {
			argv[0] = path
		}
	}
	return argv
}

func obdWindowsTarget(op obdOperation, lookup func(string, bool) []string) (string, []string, error) {
	target, args := op.App, op.Args
	if len(args) == 0 {
		return target, args, nil
	}
	protocol := op.isURI()
	assoc := strings.ToLower(filepath.Ext(target))
	if protocol {
		assoc, _, _ = strings.Cut(target, ":")
	} else {
		switch assoc {
		case ".exe", ".com", ".lnk":
			return target, args, nil
		case ".cmd", ".bat":
			// Let the registered script handler open the file. Its grammar is
			// not CommandLineToArgvW: some values cannot be passed literally.
			for _, arg := range args {
				if strings.ContainsAny(arg, "\r\n\"%&|<>^!()") || (strings.HasSuffix(arg, `\`) && strings.ContainsAny(arg, " \t")) {
					return "", nil, obdUnsupportedArgs
				}
			}
			return target, args, nil
		case "":
			if !strings.ContainsAny(target, `\/`) {
				return target, args, nil // App Paths
			}
			return "", nil, obdUnsupportedArgs
		}
	}
	command := lookup(assoc, protocol)
	if len(command) < 2 || !filepath.IsAbs(command[0]) || !strings.EqualFold(filepath.Ext(command[0]), ".exe") {
		return "", nil, obdUnsupportedArgs
	}
	switch strings.ToLower(filepath.Base(command[0])) {
	case "cmd.exe", "powershell.exe", "pwsh.exe", "rundll32.exe", "explorer.exe":
		return "", nil, obdUnsupportedArgs
	}
	// Substitute whole argv fields only. Keep the handler's fixed arguments
	// in their registered positions, then pass any remaining application args.
	var argv []string
	inserted, extra := false, false
	for _, part := range command[1:] {
		switch part {
		case "%1", "%l", "%L":
			argv = append(argv, target)
			inserted = true
		case "%*":
			if extra {
				return "", nil, obdUnsupportedArgs
			}
			argv = append(argv, args...)
			extra = true
		default:
			if strings.Contains(part, "%") || part == "--single-argument" {
				return "", nil, obdUnsupportedArgs
			}
			argv = append(argv, part)
		}
	}
	if !inserted {
		return "", nil, obdUnsupportedArgs
	}
	if !extra {
		argv = append(argv, args...)
	}
	return command[0], argv, nil
}

func obdLaunchWindows(op obdOperation) error {
	target := op.App
	isURI := op.isURI()
	if !isURI {
		if info, err := os.Stat(target); err == nil && !info.IsDir() {
			ext := strings.ToLower(filepath.Ext(target))
			if ext == ".exe" || ext == ".com" {
				cmd := exec.Command(target, op.Args...)
				if err := cmd.Start(); err == nil {
					cmd.Process.Release()
					return nil
				}
			}
		} else if !strings.ContainsAny(target, `\/`) {
			if resolved, err := exec.LookPath(target); err == nil {
				ext := strings.ToLower(filepath.Ext(resolved))
				if ext == ".bat" || ext == ".cmd" {
					op.App = resolved
				}
				if ext == ".exe" || ext == ".com" {
					cmd := exec.Command(resolved, op.Args...)
					if err := cmd.Start(); err == nil {
						cmd.Process.Release()
						return nil
					}
				}
			}
		}
	}
	target, args, err := obdWindowsTarget(op, obdWindowsOpenCommand)
	if err != nil {
		return err
	}
	shell32 := windows.NewLazySystemDLL("shell32.dll")
	shellExec := shell32.NewProc("ShellExecuteW")
	verbPtr, err := windows.UTF16PtrFromString("open")
	if err != nil {
		return errors.New("desktop_app_launch_failed")
	}
	filePtr, err := windows.UTF16PtrFromString(target)
	if err != nil {
		return errors.New("desktop_app_launch_failed")
	}
	var paramsPtr *uint16
	if len(args) > 0 {
		paramsPtr, err = windows.UTF16PtrFromString(obdShellParams(args))
		if err != nil {
			return errors.New("desktop_app_launch_failed")
		}
	}
	r, _, _ := shellExec.Call(0, uintptr(unsafe.Pointer(verbPtr)), uintptr(unsafe.Pointer(filePtr)), uintptr(unsafe.Pointer(paramsPtr)), 0, 1) // SW_SHOWNORMAL
	if r <= 32 {
		return errors.New("desktop_app_launch_failed")
	}
	return nil
}

func (s *obdLoginSession) checkSAS() error {
	if s.sessionID == 0 || s.sessionID != windows.WTSGetActiveConsoleSessionId() {
		return obdNoSAS
	}
	return windesk.CheckServiceSAS()
}

func obdInteractDisplayInput(op obdOperation) (obdReply, error) {
	// Never turn a service-only system action into a normal SendInput chord.
	if op.isSAS() {
		return obdReply{}, obdNoSAS
	}
	if op.CheckHeld && (op.Op == "key" || op.Op == "click") {
		state := windows.NewLazySystemDLL("user32.dll").NewProc("GetAsyncKeyState")
		err := obdWaitIdle(context.Background(), func() (bool, error) {
			// Includes mouse buttons. Only the high (currently down) bit matters.
			for vk := uintptr(1); vk < 255; vk++ {
				if bits, _, _ := state.Call(vk); bits&0x8000 != 0 {
					return false, nil
				}
			}
			return true, nil
		})
		if err != nil {
			return obdReply{}, err
		}
	}
	switch op.Op {
	case "screenshot":
		data, w, h, err := windesk.UserStill()
		if err != nil {
			return obdReply{}, err
		}
		return obdJPEG(data, w, h)
	case "key":
		if op.Text != "" {
			return obdReply{}, windesk.UserTypeText(op.Text)
		}
		return obdReply{}, windesk.UserTap(op.Key, 0, 0)
	case "click":
		return obdReply{}, windesk.UserTap("", *op.X, *op.Y)
	}
	return obdReply{}, obdBadRequest
}

func obdInteract(ctx context.Context, u obdUser, op obdOperation) (obdReply, error) {
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	user32 := windows.NewLazySystemDLL("user32.dll")
	obdWindowsDPI(user32.NewProc("SetProcessDpiAwarenessContext"), user32.NewProc("SetProcessDPIAware"))
	switch op.Op {
	case "open_app":
		if err := obdLaunchWindows(op); err != nil {
			return obdReply{}, err
		}
		return obdReply{}, nil
	case "clipboard_read", "clipboard_write":
		var value *string
		if op.Op == "clipboard_write" {
			value = &op.Text
		}
		text, err := windesk.UserClipboard(ctx, value, 0)
		if errors.Is(err, windesk.ErrClipboardSize) {
			return obdReply{}, errors.New("desktop_result_too_large")
		}
		if err != nil || value == nil && text == "" {
			return obdReply{}, errors.New("desktop_clipboard_unavailable")
		}
		return obdReply{Text: text}, nil
	case "screenshot", "key", "click":
		return obdInteractDisplayInput(op)
	}
	return obdReply{}, obdBadRequest
}
