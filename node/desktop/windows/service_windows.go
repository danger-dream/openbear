//go:build windows

package windesk

import (
	"bufio"
	"context"
	"crypto/rand"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
	"openbear/node/desktop/transport"
)

const (
	windowsServiceName = "OpenBearDesktop"
	workerPipePrefix   = `\\.\pipe\OpenBearDesktopW-`
	installDirPath     = `C:\Program Files\OpenBear\Desktop`
	dataDirPath        = `C:\ProgramData\OpenBear\Desktop`
	firewallRuleName   = "OpenBear Desktop Native Host"
)

type wtsSessionSummary struct {
	ID       uint32 `json:"id"`
	User     string `json:"user"`
	Station  string `json:"station"`
	State    string `json:"state"`
	Console  bool   `json:"console"`
	Locked   bool   `json:"locked"`
	Active   bool   `json:"active"`
	Detached bool   `json:"detached"`
}

func queryWTSString(sessionID uint32, infoClass uint32) string {
	var buf *uint16
	var bytes uint32
	ok, _, _ := querySession.Call(0, uintptr(sessionID), uintptr(infoClass), uintptr(unsafe.Pointer(&buf)), uintptr(unsafe.Pointer(&bytes)))
	if ok == 0 || buf == nil {
		return ""
	}
	defer windows.WTSFreeMemory(uintptr(unsafe.Pointer(buf)))
	if bytes < 2 {
		return ""
	}
	return windows.UTF16ToString(unsafe.Slice(buf, bytes/2))
}

func enumerateWTSSessions() (consoleID uint32, items []wtsSessionSummary) {
	consoleID = windows.WTSGetActiveConsoleSessionId()
	var list *windows.WTS_SESSION_INFO
	var count uint32
	if windows.WTSEnumerateSessions(0, 0, 1, &list, &count) != nil || list == nil {
		return consoleID, nil
	}
	defer windows.WTSFreeMemory(uintptr(unsafe.Pointer(list)))

	for _, s := range unsafe.Slice(list, count) {
		if s.SessionID == 0 || s.SessionID >= 65536 {
			continue
		}
		userName := strings.TrimSpace(queryWTSString(s.SessionID, 5)) // WTSUserName
		station := strings.TrimSpace(queryWTSString(s.SessionID, 6))  // WTSWinStationName
		if userName == "" && s.SessionID != consoleID {
			continue
		}
		stateStr := "other"
		active := false
		detached := false
		switch s.State {
		case windows.WTSActive:
			stateStr = "active"
			active = true
		case windows.WTSConnected:
			stateStr = "connected"
		case windows.WTSDisconnected:
			stateStr = "disconnected"
			detached = true
		}
		locked := false
		if active {
			valid, unlocked := sessionUnlocked(s.SessionID)
			locked = valid && !unlocked
		}
		items = append(items, wtsSessionSummary{
			ID:       s.SessionID,
			User:     userName,
			Station:  station,
			State:    stateStr,
			Console:  s.SessionID == consoleID,
			Locked:   locked,
			Active:   active,
			Detached: detached,
		})
	}
	return consoleID, items
}

func sendSAS() error {
	proc := sasDLL.NewProc("SendSAS")
	if err := proc.Find(); err != nil {
		return errors.New("当前系统缺少 sas.dll，无法发送 Ctrl+Alt+Del")
	}
	proc.Call(0) // AsUser = FALSE (LocalSystem service)
	return nil
}

func attachSessionToConsole(sessionID int) error {
	if sessionID <= 0 || sessionID >= 65536 {
		return errors.New("无效的会话编号")
	}
	cmd := exec.Command(`C:\Windows\System32\tscon.exe`, fmt.Sprintf("%d", sessionID), "/dest:console")
	cmd.SysProcAttr = &syscall.SysProcAttr{CreationFlags: windows.CREATE_NO_WINDOW}
	out, err := cmd.CombinedOutput()
	if err != nil {
		msg := strings.TrimSpace(string(out))
		if msg == "" {
			msg = err.Error()
		}
		return fmt.Errorf("无法将会话 %d 接回本机屏幕（系统可能要求密码或策略限制）：%s", sessionID, msg)
	}
	return nil
}

// DuplicateSystemTokenForSession duplicates a SYSTEM token bound to sessionID
// (preferring winlogon.exe in that session) so one-shot actions can reach the
// locked Winlogon desktop.
func DuplicateSystemTokenForSession(sessionID uint32) (windows.Token, error) {
	return duplicateSystemTokenForSession(sessionID)
}

func duplicateSystemTokenForSession(sessionID uint32) (windows.Token, error) {
	if tok, err := duplicateWinlogonToken(sessionID); err == nil {
		return tok, nil
	}
	var procToken windows.Token
	if err := windows.OpenProcessToken(windows.CurrentProcess(), windows.TOKEN_ALL_ACCESS, &procToken); err != nil {
		return 0, err
	}
	defer procToken.Close()

	var dup windows.Token
	if err := windows.DuplicateTokenEx(
		procToken,
		windows.MAXIMUM_ALLOWED,
		nil,
		windows.SecurityIdentification,
		windows.TokenPrimary,
		&dup,
	); err != nil {
		return 0, err
	}
	if err := windows.SetTokenInformation(dup, windows.TokenSessionId, (*byte)(unsafe.Pointer(&sessionID)), 4); err != nil {
		dup.Close()
		return 0, err
	}
	return dup, nil
}

func duplicateWinlogonToken(sessionID uint32) (windows.Token, error) {
	snap, err := windows.CreateToolhelp32Snapshot(windows.TH32CS_SNAPPROCESS, 0)
	if err != nil {
		return 0, err
	}
	defer windows.CloseHandle(snap)
	var pe windows.ProcessEntry32
	pe.Size = uint32(unsafe.Sizeof(pe))
	for err = windows.Process32First(snap, &pe); err == nil; err = windows.Process32Next(snap, &pe) {
		if !strings.EqualFold(windows.UTF16ToString(pe.ExeFile[:]), "winlogon.exe") {
			continue
		}
		var sid uint32
		if windows.ProcessIdToSessionId(pe.ProcessID, &sid) != nil || sid != sessionID {
			continue
		}
		hp, err := windows.OpenProcess(windows.PROCESS_QUERY_INFORMATION, false, pe.ProcessID)
		if err != nil {
			continue
		}
		var pt windows.Token
		err = windows.OpenProcessToken(hp, windows.TOKEN_DUPLICATE|windows.TOKEN_ASSIGN_PRIMARY|windows.TOKEN_QUERY, &pt)
		windows.CloseHandle(hp)
		if err != nil {
			continue
		}
		var dup windows.Token
		err = windows.DuplicateTokenEx(pt, windows.MAXIMUM_ALLOWED, nil, windows.SecurityImpersonation, windows.TokenPrimary, &dup)
		pt.Close()
		if err == nil {
			return dup, nil
		}
	}
	return 0, errors.New("winlogon.exe not found in session")
}

func spawnProcessInSession(tok windows.Token, desktop string, cmdLine string) (windows.Handle, uint32, error) {
	cmdW, err := windows.UTF16PtrFromString(cmdLine)
	if err != nil {
		return 0, 0, err
	}
	deskW, err := windows.UTF16PtrFromString(desktop)
	if err != nil {
		return 0, 0, err
	}
	var si windows.StartupInfo
	si.Cb = uint32(unsafe.Sizeof(si))
	si.Desktop = deskW
	var pi windows.ProcessInformation
	err = windows.CreateProcessAsUser(
		tok,
		nil,
		cmdW,
		nil,
		nil,
		false,
		windows.CREATE_NO_WINDOW|windows.CREATE_UNICODE_ENVIRONMENT,
		nil,
		nil,
		&si,
		&pi,
	)
	if err != nil {
		return 0, 0, err
	}
	windows.CloseHandle(pi.Thread)
	return pi.Process, pi.ProcessId, nil
}

func randomHex(n int) string {
	b := make([]byte, n)
	_, _ = rand.Read(b)
	return hex.EncodeToString(b)
}

type managedSession struct {
	ctx    context.Context
	cancel context.CancelFunc

	dataDir      string
	software     bool // one-way fallback for the lifetime of this share
	closeDisplay func()
	exe          string
	inReader     *io.PipeReader
	inWriter     *io.PipeWriter
	outReader    *io.PipeReader
	outWriter    *io.PipeWriter
	outMu        sync.Mutex

	mu            sync.Mutex
	targetSession uint32
	desktopName   string
	lastConfig    []byte
	paused        bool
	writeMu       sync.Mutex
	workerConn    net.Conn
	workerProc    windows.Handle
	switchCh      chan struct{}
	done          chan struct{}
}

func newManagedSession(parent context.Context, dir string) (*managedSession, *transport.WorkerSession, error) {
	exe, err := os.Executable()
	if err != nil {
		return nil, nil, err
	}
	ctx, cancel := context.WithCancel(parent)
	ir, iw := io.Pipe()
	or, ow := io.Pipe()
	ms := &managedSession{
		ctx:    ctx,
		cancel: cancel,

		dataDir:     dir,
		exe:         exe,
		inReader:    ir,
		inWriter:    iw,
		outReader:   or,
		outWriter:   ow,
		desktopName: "Default",
		switchCh:    make(chan struct{}, 4),
		done:        make(chan struct{}),
	}
	go ms.run()
	ws := &transport.WorkerSession{
		In:  iw,
		Out: or,
		Finish: func() {
			cancel()
			ms.closeWorkerConn()
			_ = iw.Close()
			_ = ir.Close()
			_ = ow.Close()
			_ = or.Close()
			select {
			case <-ms.done:
			case <-time.After(2 * time.Second):
			}
		},
	}
	return ms, ws, nil
}

func (ms *managedSession) writeOutPacket(kind byte, payload []byte) {
	if len(payload) == 0 || len(payload) > maxPacket {
		return
	}
	ms.outMu.Lock()
	defer ms.outMu.Unlock()
	var h [5]byte
	h[0] = kind
	binary.BigEndian.PutUint32(h[1:], uint32(len(payload)))
	_, _ = ms.outWriter.Write(h[:])
	_, _ = ms.outWriter.Write(payload)
}

func (ms *managedSession) sendJSON(v any) {
	b, _ := json.Marshal(v)
	ms.writeOutPacket(jsonKind, b)
}

func (ms *managedSession) requestSwitch(sessionID uint32, desktop string) {
	ms.mu.Lock()
	ms.targetSession = sessionID
	if desktop != "" {
		ms.desktopName = desktop
	}
	c := ms.workerConn
	ms.mu.Unlock()
	if c != nil {
		_ = c.Close()
	}
	select {
	case ms.switchCh <- struct{}{}:
	default:
	}
}

func (ms *managedSession) currentTargetSession() uint32 {
	ms.mu.Lock()
	ts := ms.targetSession
	ms.mu.Unlock()
	if ts != 0 {
		return ts
	}
	cid := windows.WTSGetActiveConsoleSessionId()
	if cid == 0xFFFFFFFF {
		return 1
	}
	return cid
}

func (ms *managedSession) broadcastSessions() {
	consoleID, items := enumerateWTSSessions()
	cur := ms.currentTargetSession()
	ms.mu.Lock()
	desk := ms.desktopName
	ms.mu.Unlock()
	ms.sendJSON(object{
		"t":         "sessions",
		"consoleId": consoleID,
		"currentId": cur,
		"desktop":   desk,
		"items":     items,
	})
}

func (ms *managedSession) run() {
	defer func() {
		ms.killActiveWorker()
		ms.releaseDisplay()
		_ = ms.outWriter.Close()
		close(ms.done)
	}()

	go func() {
		ms.broadcastSessions()
		t := time.NewTicker(2 * time.Second)
		defer t.Stop()
		for {
			select {
			case <-ms.ctx.Done():
				return
			case <-t.C:
				ms.broadcastSessions()
			}
		}
	}()

	go func() {
		scan := bufio.NewScanner(ms.inReader)
		scan.Buffer(make([]byte, 4096), maxText*6+4096)
		for scan.Scan() && ms.ctx.Err() == nil {
			line := append([]byte(nil), scan.Bytes()...)
			var m struct {
				T      string `json:"t"`
				Paused *bool  `json:"paused"`
			}
			if json.Unmarshal(line, &m) != nil {
				continue
			}
			ms.writeMu.Lock()
			ms.mu.Lock()
			if m.T == "config" {
				// A queued viewer/adaptation config may still name the unplugged
				// monitor before the new worker can announce its only output.
				if ms.closeDisplay != nil {
					line = primaryConfig(line)
				}
				ms.lastConfig = line
			} else if m.T == "pause" && m.Paused != nil {
				ms.paused = *m.Paused
			}
			c := ms.workerConn
			ms.mu.Unlock()
			if c != nil {
				_, _ = c.Write(append(line, '\n'))
			}
			ms.writeMu.Unlock()
		}
		ms.cancel()
	}()

	for ms.ctx.Err() == nil {
		sid := ms.currentTargetSession()
		ms.mu.Lock()
		desk := ms.desktopName
		if desk == "" {
			desk = "Default"
		}
		ms.mu.Unlock()

		if console := windows.WTSGetActiveConsoleSessionId(); console != 0xffffffff && sid != console {
			ms.releaseDisplay()
		}
		nextDesk := ms.runOneWorker(sid, desk)
		if ms.ctx.Err() != nil {
			return
		}
		if nextDesk == "stop" {
			return
		}
		if nextDesk == retrySoftware {
			if ms.software {
				ms.sendJSON(object{"t": "error", "message": errCaptureTimeout.Error()})
				ms.sendJSON(object{"t": "stop"})
				return
			}
			ms.software = true
			ms.sendJSON(object{"t": "displayProgress", "message": "桌面采集无响应，正在切换到软件采集…"})
			continue
		}
		if nextDesk == releaseVirtual {
			ms.sendJSON(object{"t": "displayProgress", "message": "已检测到其他显示器，正在恢复画面…"})
			ms.releaseDisplay()
			continue
		}
		if nextDesk == requestDisplay {
			if err := ms.ensureDisplay(sid); err != nil {
				if ms.ctx.Err() == nil {
					ms.sendJSON(object{"t": "error", "message": err.Error()})
					ms.sendJSON(object{"t": "stop"})
				}
				return
			}
			continue
		}
		if nextDesk != "" {
			ms.mu.Lock()
			ms.desktopName = nextDesk
			ms.mu.Unlock()
			ms.broadcastSessions()
			continue
		}
		select {
		case <-ms.switchCh:
		case <-ms.ctx.Done():
			return
		case <-time.After(250 * time.Millisecond):
		}
	}
}

func (ms *managedSession) closeWorkerConn() {
	ms.mu.Lock()
	c := ms.workerConn
	ms.workerConn = nil
	ms.mu.Unlock()
	if c != nil {
		_ = c.Close()
	}
}

func (ms *managedSession) killActiveWorker() {
	ms.mu.Lock()
	c := ms.workerConn
	ms.workerConn = nil
	p := ms.workerProc
	ms.workerProc = 0
	ms.mu.Unlock()
	if c != nil {
		_ = c.Close()
	}
	if p != 0 {
		// Let the worker restore system cursors and release held keys before forcing termination.
		if st, _ := windows.WaitForSingleObject(p, 500); st != windows.WAIT_OBJECT_0 {
			_ = windows.TerminateProcess(p, 0)
		}
		_ = windows.CloseHandle(p)
	}
}

func (ms *managedSession) restoreDisplayIfNeeded(sessionID uint32, desktop string) {
	if !cursorHiddenMarkerExists() && (!resolutionPending() || displayHeld()) {
		return
	}
	tok, err := duplicateSystemTokenForSession(sessionID)
	if err != nil {
		return
	}
	defer tok.Close()
	cmdLine := fmt.Sprintf(`"%s" desktop-worker --restore-display`, ms.exe)
	proc, _, err := spawnProcessInSession(tok, `winsta0\`+desktop, cmdLine)
	if err != nil {
		return
	}
	_, _ = windows.WaitForSingleObject(proc, 2000)
	_ = windows.CloseHandle(proc)
}

func (ms *managedSession) runOneWorker(sessionID uint32, desktop string) string {
	pipeName := workerPipePrefix + randomHex(8)
	ph, err := createNamedPipeServer(pipeName, "D:(A;;GA;;;SY)")
	if err != nil {
		log.Println("createNamedPipeServer:", err)
		return ""
	}

	tok, err := duplicateSystemTokenForSession(sessionID)
	if err != nil {
		windows.CloseHandle(ph)
		log.Println("duplicateSystemTokenForSession:", sessionID, err)
		return ""
	}
	cmdLine := fmt.Sprintf(`"%s" desktop-worker --pipe %s --desktop %s`, ms.exe, pipeName, desktop)
	if ms.closeDisplay != nil {
		cmdLine += " --virtual"
	}
	if ms.software {
		cmdLine += " --software"
	}
	log.Printf("spawning worker sid=%d desktop=%s", sessionID, desktop)
	proc, pid, err := spawnProcessInSession(tok, `winsta0\`+desktop, cmdLine)
	tok.Close()
	if err != nil {
		windows.CloseHandle(ph)
		log.Printf("spawnProcessInSession failed sid=%d desktop=%s err=%v", sessionID, desktop, err)
		if strings.EqualFold(desktop, "Default") {
			return "Winlogon"
		}
		return "Default"
	}
	log.Printf("worker started sid=%d desktop=%s pid=%d", sessionID, desktop, pid)

	ms.mu.Lock()
	ms.workerProc = proc
	ms.mu.Unlock()
	defer func() {
		ms.killActiveWorker()
		ms.restoreDisplayIfNeeded(sessionID, desktop)
	}()

	connCh := make(chan net.Conn, 1)
	go func() {
		c, err := acceptNamedPipe(ph)
		if err == nil {
			connCh <- c
		} else {
			close(connCh)
		}
	}()

	var conn net.Conn
	select {
	case c, ok := <-connCh:
		if !ok || c == nil {
			return ""
		}
		conn = c
	case <-time.After(4 * time.Second):
		windows.CloseHandle(ph)
		return ""
	case <-ms.ctx.Done():
		windows.CloseHandle(ph)
		return ""
	}

	// Replay state in order when switching between the user and secure desktops.
	ms.writeMu.Lock()
	ms.mu.Lock()
	ms.workerConn = conn
	cfg, paused := ms.lastConfig, ms.paused
	ms.mu.Unlock()
	if paused {
		_, _ = io.WriteString(conn, "{\"t\":\"pause\",\"paused\":true}\n")
	}
	if len(cfg) > 0 {
		_, _ = conn.Write(append(cfg, '\n'))
	}
	ms.writeMu.Unlock()

	// Closing the pipe wakes both the read loop here and readCommands in the worker.
	stopWatch := context.AfterFunc(ms.ctx, ms.closeWorkerConn)
	defer stopWatch()

	b := bufio.NewReaderSize(conn, 65536)
	for ms.ctx.Err() == nil {
		var hdr [5]byte
		if _, err := io.ReadFull(b, hdr[:]); err != nil {
			return ""
		}
		n := binary.BigEndian.Uint32(hdr[1:])
		if n == 0 || n > maxPacket || hdr[0] < 1 || hdr[0] > 3 {
			return ""
		}
		payload := make([]byte, n)
		if _, err := io.ReadFull(b, payload); err != nil {
			return ""
		}
		if hdr[0] == jsonKind {
			var ctrl struct {
				T    string `json:"t"`
				Name string `json:"name"`
			}
			if json.Unmarshal(payload, &ctrl) == nil {
				if ctrl.T == "stop" {
					ms.writeOutPacket(jsonKind, payload)
					return "stop"
				}
				if ctrl.T == requestDisplay || ctrl.T == releaseVirtual || ctrl.T == retrySoftware {
					return ctrl.T
				}
				if ctrl.T == "_desktop" && ctrl.Name != "" {
					return ctrl.Name
				}
			}
		}
		ms.writeOutPacket(hdr[0], payload)
	}
	return ""
}

func Options(config string) transport.ServeOptions {
	if cursorHiddenMarkerExists() || resolutionPending() {
		if exe, err := os.Executable(); err == nil {
			ms := managedSession{exe: exe}
			ms.restoreDisplayIfNeeded(windows.WTSGetActiveConsoleSessionId(), "Default")
		}
	}
	var activeMu sync.Mutex
	var activeMS *managedSession
	hostName, _ := os.Hostname()
	return transport.ServeOptions{
		OpenSession: func(sctx context.Context, wantControl bool) (*transport.WorkerSession, bool, error) {
			sctx2, scancel := context.WithCancel(sctx)
			ms, ws, err := newManagedSession(sctx2, filepath.Dir(config))
			if err != nil {
				scancel()
				return nil, false, err
			}
			activeMu.Lock()
			activeMS = ms
			activeMu.Unlock()

			origFinish := ws.Finish
			ws.Finish = func() {
				scancel()
				activeMu.Lock()
				if activeMS == ms {
					activeMS = nil
				}
				activeMu.Unlock()

				if origFinish != nil {
					origFinish()
				}
			}
			return ws, wantControl, nil
		},
		Status: func(_ context.Context) transport.StatusReport {
			return transport.StatusReport{
				State:     "ready",
				Installed: true,
				Running:   true,
				Ready:     true,
				Version:   transport.Version,
				Platform:  "windows",
				Detail:    "原生桌面已就绪",
			}
		},
		Capabilities: func() transport.Envelope {
			env := transport.Envelope{"sas": true, "sessions": true, "version": transport.Version}
			if hostName != "" {
				env["name"] = hostName
			}
			return env
		},
		OnSAS: func(_ context.Context) error {
			return sendSAS()
		},
		OnSessionAction: func(_ context.Context, action string, sessionID int) error {
			activeMu.Lock()
			ms := activeMS
			activeMu.Unlock()
			switch action {
			case "attach":
				if sessionID <= 0 {
					return errors.New("请选择有效的目标会话")
				}
				if ms != nil {
					ms.requestSwitch(uint32(sessionID), "Default")
					ms.broadcastSessions()
				}
				return nil
			case "default":
				if ms != nil {
					ms.requestSwitch(0, "Default")
					ms.broadcastSessions()
				}
				return nil
			case "console":
				if err := attachSessionToConsole(sessionID); err != nil {
					return err
				}
				if ms != nil {
					ms.requestSwitch(0, "Default")
					ms.broadcastSessions()
				}
				return nil
			}
			return nil
		},
	}
}
