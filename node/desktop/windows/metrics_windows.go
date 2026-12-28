package windesk

import (
	"context"
	"errors"
	"fmt"
	"runtime"
	"strings"
	"sync"
	"unsafe"

	"golang.org/x/sys/windows"
)

const updateStats = 0x8001

type statsCard struct {
	hwnd  uintptr
	done  chan struct{}
	mu    sync.Mutex
	spec  videoSpec
	lines [5]string
}

func openCard(stop context.CancelCauseFunc) (*statsCard, error) {
	card := &statsCard{done: make(chan struct{})}
	ready := make(chan error, 1)
	go card.loop(ready, stop)
	if err := <-ready; err != nil {
		return nil, err
	}
	return card, nil
}

func (c *statsCard) close() { postMessage.Call(c.hwnd, 0x10, 0, 0); <-c.done }
func (c *statsCard) update(spec videoSpec, lines [5]string) {
	c.mu.Lock()
	c.spec, c.lines = spec, lines
	c.mu.Unlock()
	postMessage.Call(c.hwnd, updateStats, 0, 0)
}

func (c *statsCard) loop(ready chan<- error, stop context.CancelCauseFunc) {
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	defer close(c.done)
	name, _ := windows.UTF16PtrFromString("OpenBearNodeMetrics")
	instance, _, _ := kernel.NewProc("GetModuleHandleW").Call(0)
	bg, _, _ := gdi.NewProc("CreateSolidBrush").Call(0x1b110e)
	defer freeGDI.Call(bg)
	face, _ := windows.UTF16PtrFromString("Consolas")
	font, _, _ := gdi.NewProc("CreateFontW").Call(^uintptr(11), 0, 0, 0, 400, 0, 0, 0, 1, 0, 0, 4, 0, uintptr(unsafe.Pointer(face)))
	defer freeGDI.Call(font)
	var text string
	var shown bool
	var previous monitor
	proc := windows.NewCallback(func(h, msg, w, l uintptr) uintptr {
		switch msg {
		case updateStats:
			c.mu.Lock()
			spec, lines := c.spec, c.lines
			c.mu.Unlock()
			text = strings.Join(lines[:], "\n") + fmt.Sprintf("\n%d×%d", spec.width, spec.height)
			if !shown {
				user.NewProc("RegisterHotKey").Call(h, 1, 0x4007, 0x1b)
				shown = true
			}
			if spec.monitor != previous {
				previous = spec.monitor
				x, y := spec.left+max(0, spec.Width-115), spec.top+max(0, spec.Height-183)
				user.NewProc("SetWindowPos").Call(h, ^uintptr(0), uintptr(x), uintptr(y), 101, 119, 0x50)
			}
			user.NewProc("InvalidateRect").Call(h, 0, 0)
			return 0
		case 0x000f: // WM_PAINT
			var ps [16]uintptr
			dc, _, _ := user.NewProc("BeginPaint").Call(h, uintptr(unsafe.Pointer(&ps)))
			box := rect{right: 101, bottom: 119}
			user.NewProc("FillRect").Call(dc, uintptr(unsafe.Pointer(&box)), bg)
			old, _, _ := gdi.NewProc("SelectObject").Call(dc, font)
			gdi.NewProc("SetTextColor").Call(dc, 0xffffff)
			gdi.NewProc("SetBkMode").Call(dc, 1)
			for i, line := range strings.Split(text, "\n") {
				chars, _ := windows.UTF16FromString(line)
				gdi.NewProc("TextOutW").Call(dc, 9, uintptr(8+17*i), uintptr(unsafe.Pointer(&chars[0])), uintptr(len(chars)-1))
			}
			gdi.NewProc("SelectObject").Call(dc, old)
			user.NewProc("EndPaint").Call(h, uintptr(unsafe.Pointer(&ps)))
			return 0
		case 0x0312: // WM_HOTKEY
			stop(errLocal)
			return 0
		case 0x0084: // WM_NCHITTEST
			return ^uintptr(0)
		case 0x0002:
			user.NewProc("PostQuitMessage").Call(0)
			return 0
		}
		ret, _, _ := defWindowProc.Call(h, msg, w, l)
		return ret
	})
	wc := wndClass{instance: instance, proc: proc, name: name}
	wc.size = uint32(unsafe.Sizeof(wc))
	atom, _, _ := user.NewProc("RegisterClassExW").Call(uintptr(unsafe.Pointer(&wc)))
	if atom == 0 {
		ready <- errors.New("无法注册会话统计窗口")
		return
	}
	defer user.NewProc("UnregisterClassW").Call(atom, instance)
	// NOACTIVATE | LAYERED | TOOLWINDOW | TRANSPARENT | TOPMOST
	hwnd, _, _ := user.NewProc("CreateWindowExW").Call(0x080800a8, atom, 0, 0x80000000, 0, 0, 101, 119, 0, 0, instance, 0)
	if hwnd == 0 {
		ready <- errors.New("无法创建会话统计窗口")
		return
	}
	if ok, _, _ := user.NewProc("SetLayeredWindowAttributes").Call(hwnd, 0, 194, 2); ok == 0 {
		user.NewProc("DestroyWindow").Call(hwnd)
		ready <- errors.New("无法显示会话统计")
		return
	}
	region, _, _ := gdi.NewProc("CreateRoundRectRgn").Call(0, 0, 102, 120, 10, 10)
	if region != 0 {
		if ok, _, _ := user.NewProc("SetWindowRgn").Call(hwnd, region, 0); ok == 0 {
			freeGDI.Call(region)
		}
	}
	c.hwnd = hwnd
	ready <- nil
	var msg winMessage
	for {
		ok, _, _ := user.NewProc("GetMessageW").Call(uintptr(unsafe.Pointer(&msg)), 0, 0, 0)
		if int32(ok) <= 0 {
			stop(errLocal)
			return
		}
		user.NewProc("DispatchMessageW").Call(uintptr(unsafe.Pointer(&msg)))
	}
}
