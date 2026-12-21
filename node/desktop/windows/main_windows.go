//go:build windows

package windesk

import (
	"context"
	"errors"
	"flag"
	"io"
	"strings"
	"sync/atomic"
	"time"

	"golang.org/x/sys/windows"
)

func Worker(args []string) error {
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
	runWorkerLoop(conn, conn, *desk, true)
	return nil
}

func runWorkerLoop(inReader io.Reader, outWriter io.Writer, expectedDesktop string, managed bool) {
	_, _, _ = user.NewProc("SetProcessDpiAwarenessContext").Call(^uintptr(3)) // PER_MONITOR_AWARE_V2

	ctx, stop := context.WithCancelCause(context.Background())
	out := startOutput(ctx, stop, outWriter)
	commands := make(chan message)
	go readCommands(ctx, stop, inReader, commands)

	if managed {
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
	}

	finished := make(chan struct{})
	go func() {
		defer close(finished)
		recoverDisplay()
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
