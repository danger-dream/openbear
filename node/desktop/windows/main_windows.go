//go:build windows

package windesk

import (
	"context"
	"errors"
	"flag"
	"io"
	"os"
	"strings"
	"sync/atomic"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

func Worker(args []string) error {
	if len(args) == 2 && args[0] == "--session-display" {
		return displayProcess(args[1])
	}
	if len(args) == 1 && args[0] == "--probe-output" {
		missing, multiple := consoleOutputs()
		if missing {
			os.Exit(outputAbsent)
		}
		if multiple {
			os.Exit(outputMultiple)
		}
		os.Exit(outputPresent)
	}
	if len(args) == 3 && args[0] == "--wait-display" {
		waitDisplay(args[1], args[2])
		return nil
	}
	if len(args) == 1 && args[0] == "--restore-display" {
		if cursorHiddenMarkerExists() {
			restoreSystemCursors()
		}
		recoverDisplay()
		return nil
	}
	if len(args) == 1 && args[0] == "--check" {
		if err := user.NewProc("CreateWindowExW").Find(); err != nil {
			return err
		}
		if err := gdi.NewProc("BitBlt").Find(); err != nil {
			return err
		}
		if err := windowsMediaCheck(); err != nil {
			return err
		}
		card, err := openCard(func(error) {})
		if err != nil {
			return err
		}
		card.close()
		return nil
	}
	fs := flag.NewFlagSet("desktop-worker", flag.ContinueOnError)
	pipe := fs.String("pipe", "", "Worker channel")
	desk := fs.String("desktop", "Default", "Interactive desktop")
	virtual := fs.Bool("virtual", false, "Wait for the session display")
	software := fs.Bool("software", false, "Use GDI and software encoding after a capture timeout")
	if err := fs.Parse(args); err != nil {
		return err
	}
	if !strings.HasPrefix(*pipe, workerPipePrefix) {
		return errors.New("无效的桌面会话")
	}
	conn, err := dialNamedPipe(*pipe, 5*time.Second)
	if err != nil {
		return err
	}
	defer conn.Close()
	runWorkerLoop(conn, conn, *desk, *virtual, *software)
	return nil
}

func runWorkerLoop(inReader io.Reader, outWriter io.Writer, expectedDesktop string, creatingDisplay, software bool) {
	_, _, _ = user.NewProc("SetProcessDpiAwarenessContext").Call(^uintptr(3)) // PER_MONITOR_AWARE_V2

	ctx, stop := context.WithCancelCause(context.Background())
	out := startOutput(ctx, stop, outWriter)
	commands := make(chan message)
	go readCommands(ctx, stop, inReader, commands)

	if active := currentInputDesktopName(); active != "" && !strings.EqualFold(active, expectedDesktop) {
		_ = status(context.Background(), object{"t": "_desktop", "name": active}).writeTo(outWriter)
		stop(io.EOF)
		<-out.done
		return
	}
	go func() {
		t := time.NewTicker(90 * time.Millisecond)
		defer t.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-t.C:
				active := currentInputDesktopName()
				if active != "" && !strings.EqualFold(active, expectedDesktop) {
					_ = status(context.Background(), object{"t": "_desktop", "name": active}).writeTo(outWriter)
					stop(io.EOF)
					return
				}
			}
		}
	}()

	finished := make(chan struct{})
	go func() {
		defer close(finished)
		recoverDisplay()
		if err := waitOutput(ctx, creatingDisplay, consoleMissingOutput); err != nil {
			stop(err)
			return
		}
		outputs := time.NewTicker(time.Second)
		defer outputs.Stop()
		go watchOutput(ctx, stop, outputs.C, creatingDisplay, consoleOutputs)
		monitors := enumerate()
		virtual := monitor{left: metric(76), top: metric(77), Width: metric(78), Height: metric(79)}
		if len(monitors) == 0 || virtual.Width <= 0 || virtual.Height <= 0 {
			w, h := metric(0), metric(1)
			if w >= 2 && h >= 2 {
				monitors = []monitor{{Name: "主屏幕", Width: w, Height: h, primary: true}}
				virtual = monitor{Width: w, Height: h}
			} else {
				stop(errors.New("没有可共享的显示器，请检查本机屏幕"))
				return
			}
		}

		if creatingDisplay {
			if multipleOutputs(monitors) {
				stop(errRealOutput)
				return
			}
			if !waitForPaint(ctx, monitors[0]) {
				out.send(status(ctx, object{"t": "displayWarning", "message": "临时屏幕已启用，但采样画面仍是全黑。可以重试连接或改用 RDP。"}), stop)
			}
		}

		var frameSeq atomic.Uint64
		forceIDRCh := make(chan struct{}, 2)
		probe := &pointerProbe{}
		cursors := newCursorReader()
		hider := newCursorHider()

		in := inputs{virtual: virtual, send: func(events []nativeInput) int {
			if ctx.Err() != nil {
				if len(events) != 1 {
					return 0
				}
				e := events[0]
				if (e.kind == 1 && e.fields[1]&2 == 0) || (e.kind == 0 && e.fields[3]&(4|16|64) == 0) {
					return 0
				}
			}
			return winSend(events)
		}}

		var audioFn func(context.Context, bool, chan<- audioEvent)
		if strings.EqualFold(expectedDesktop, "Default") {
			audioFn = captureAudio
		}

		card, err := openCard(stop)
		if err != nil {
			stop(err)
			return
		}
		defer card.close()
		resolution := &resolutionSession{}
		defer resolution.restore()
		s := session{
			software: software,
			resize:   resolution.resize,
			hold:     resolution.hold,
			adopt:    resolution.adopt,
			metrics:  card.update,
			monitors: monitors,
			in:       in,
			clipboard: func(c context.Context, m message) (string, error) {
				if m.Type == "clipGet" {
					return readClipboardAnyDesktop(c, card.hwnd)
				}
				return "", writeClipboardAnyDesktop(c, card.hwnd, *m.Text)
			},
			video: func(vctx context.Context, spec videoSpec, software bool, ch chan<- videoFrame) {
				allowHW := !software && strings.EqualFold(expectedDesktop, "Default")
				captureVideoNative(vctx, spec, allowHW, liveControls{
					software: software,
					forceIDR: forceIDRCh,
					frameSeq: &frameSeq,
					pointer:  probe,
				}, ch)
			},
			forceIDR: func() {
				select {
				case forceIDRCh <- struct{}{}:
				default:
				}
			},
			audio:    audioFn,
			cursor:   cursors.read,
			hide:     hider.set,
			embedded: probe.embedded.Load,
		}
		if creatingDisplay {
			// The device disappears at disconnect, before a delayed restore can run.
			s.hold = nil
		}
		s.run(ctx, stop, commands, out)
	}()

	<-ctx.Done()
	limit := time.After(600 * time.Millisecond)
	select {
	case <-finished:
	case <-limit:
		return
	}
	select {
	case <-out.done:
	case <-limit:
	}
}

// ActiveUserSession never reconnects, switches, or chooses between sessions.
func ActiveUserSession() (uint32, bool, error) {
	_, seats := enumerateWTSSessions()
	var id uint32
	for _, seat := range seats {
		if !seat.Active || seat.User == "" {
			continue
		}
		if id != 0 {
			return 0, false, errors.New("desktop_multiple_sessions")
		}
		id = seat.ID
	}
	if id == 0 {
		return 0, false, errors.New("desktop_no_active_session")
	}
	valid, unlocked := sessionUnlocked(id)
	if !valid {
		return 0, false, errors.New("desktop_session_lookup_failed")
	}
	return id, !unlocked, nil
}

// A one-shot action has no privileged worker, desktop switch, virtual
// monitor, cursor hiding, session takeover or background input loop.
func UserDesktopReady() bool {
	var id uint32
	if windows.ProcessIdToSessionId(windows.GetCurrentProcessId(), &id) != nil || id == 0 {
		return false
	}
	valid, unlocked := sessionUnlocked(id)
	return valid && unlocked && strings.EqualFold(currentInputDesktopName(), "Default") && strings.EqualFold(currentThreadDesktopName(), "Default")
}

func UserStill() ([]byte, int, int, error) {
	screens := enumerate()
	if len(screens) == 0 || screens[0].Width*screens[0].Height > 32<<20 || !UserDesktopReady() {
		return nil, 0, 0, errors.New("desktop_invalid_display")
	}
	m := screens[0]
	g := newGDIGrabber(m)
	defer g.Close()
	if g == nil || !g.Grab(false) {
		return nil, 0, 0, errors.New("desktop_capture_denied")
	}
	return append([]byte(nil), g.bits...), m.Width, m.Height, nil
}

func UserClipboard(ctx context.Context, text *string) (string, error) {
	if !UserDesktopReady() {
		return "", errLocked
	}
	if text == nil {
		return readClipboardAnyDesktop(ctx, 0)
	}
	// EmptyClipboard requires a real owner. Use a message-only STATIC window.
	class := windows.StringToUTF16Ptr("STATIC")
	hwnd, _, _ := user.NewProc("CreateWindowExW").Call(0, uintptr(unsafe.Pointer(class)), 0, 0, 0, 0, 0, 0, ^uintptr(2), 0, 0, 0)
	if hwnd == 0 {
		return "", errClip
	}
	defer user.NewProc("DestroyWindow").Call(hwnd)
	return "", writeClipboardAnyDesktop(ctx, hwnd, *text)
}

func UserTap(code string, x, y float64) error {
	screens := enumerate()
	if len(screens) == 0 || !UserDesktopReady() {
		return errors.New("desktop_input_denied")
	}
	in := inputs{virtual: monitor{left: metric(76), top: metric(77), Width: metric(78), Height: metric(79)}, send: winSend}
	defer in.release()
	down, button := true, 0
	m := message{Type: "key", Code: code, Down: &down}
	if code == "" {
		m.Type, m.Button, m.X, m.Y = "button", &button, &x, &y
	}
	if !m.validInput() || !in.inject(m, screens[0]) {
		return errors.New("desktop_input_denied")
	}
	down = false
	if !in.inject(m, screens[0]) {
		return errors.New("desktop_input_incomplete")
	}
	return nil
}

func windowsMediaCheck() error {
	for _, dll := range []string{"mfplat.dll", "mf.dll", "dxgi.dll", "d3d11.dll"} {
		lib, err := windows.LoadLibraryEx(dll, 0, windows.LOAD_LIBRARY_SEARCH_SYSTEM32)
		if err != nil {
			return err
		}
		windows.FreeLibrary(lib)
	}
	return nil
}
