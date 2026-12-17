//go:build windows

package windesk

import (
	"sort"
	"strings"
	"unsafe"

	"golang.org/x/sys/windows"
)

var (
	user             = windows.NewLazySystemDLL("user32.dll")
	gdi              = windows.NewLazySystemDLL("gdi32.dll")
	wts              = windows.NewLazySystemDLL("wtsapi32.dll")
	kernel           = windows.NewLazySystemDLL("kernel32.dll")
	openInputDesktop = user.NewProc("OpenInputDesktop")
	closeDesktop     = user.NewProc("CloseDesktop")
	objectInfo       = user.NewProc("GetUserObjectInformationW")
	metrics          = user.NewProc("GetSystemMetrics")
	getMonitorInfo   = user.NewProc("GetMonitorInfoW")
	querySession     = wts.NewProc("WTSQuerySessionInformationW")
	defWindowProc    = user.NewProc("DefWindowProcW")
	postMessage      = user.NewProc("PostMessageW")
)

type wndClass struct {
	size, style                   uint32
	proc                          uintptr
	classExtra, windowExtra       int32
	instance, icon, cursor, brush uintptr
	menu, name                    *uint16
	smallIcon                     uintptr
}

type winMessage struct {
	hwnd           uintptr
	msg            uint32
	wparam, lparam uintptr
	time           uint32
	x, y           int32
	private        uint32
}

func desktopName(h uintptr) string {
	if h == 0 {
		return ""
	}
	var buf [64]uint16
	var needed uint32
	ok, _, _ := objectInfo.Call(h, 2, uintptr(unsafe.Pointer(&buf)), unsafe.Sizeof(buf), uintptr(unsafe.Pointer(&needed))) // UOI_NAME
	if ok == 0 {
		return ""
	}
	return windows.UTF16ToString(buf[:])
}

func currentInputDesktopName() string {
	h, _, _ := openInputDesktop.Call(0, 0, 1) // DESKTOP_READOBJECTS
	if h == 0 {
		return ""
	}
	defer closeDesktop.Call(h)
	return desktopName(h)
}

func currentThreadDesktopName() string {
	h, _, _ := user.NewProc("GetThreadDesktop").Call(uintptr(windows.GetCurrentThreadId()))
	return desktopName(h)
}

// WTSINFOEXW.Data starts at offset 8 on amd64 (LARGE_INTEGER alignment).
type sessionPrefix struct {
	Level, Padding, Session, State, Flags uint32
}

func sessionUnlocked(id uint32) (bool, bool) {
	var p *sessionPrefix
	var size uint32
	ok, _, _ := querySession.Call(0, uintptr(id), 25, uintptr(unsafe.Pointer(&p)), uintptr(unsafe.Pointer(&size))) // WTSSessionInfoEx
	if ok == 0 || p == nil {
		return false, false
	}
	defer windows.WTSFreeMemory(uintptr(unsafe.Pointer(p)))
	if size < uint32(unsafe.Sizeof(*p)) || p.Level != 1 || p.Session == 0 || (id != 0xffffffff && id != p.Session) || p.State != windows.WTSActive || p.Flags > 1 {
		return false, false
	}
	return true, p.Flags == 1
}

func currentPresence() desktopState {
	var list *windows.WTS_SESSION_INFO
	var count uint32
	if windows.WTSEnumerateSessions(0, 0, 1, &list, &count) != nil || list == nil {
		return desktopState{"unknown", "", false, "无法查询 Windows 桌面状态。"}
	}
	defer windows.WTSFreeMemory(uintptr(unsafe.Pointer(list)))
	console := windows.WTSGetActiveConsoleSessionId()
	var seats []desktopSeat
	for _, item := range unsafe.Slice(list, count) {
		if item.SessionID == 0 {
			continue
		}
		seat := desktopSeat{active: item.State == windows.WTSActive, detached: item.State == windows.WTSDisconnected, console: item.SessionID == console}
		if seat.active {
			seat.valid, seat.unlocked = sessionUnlocked(item.SessionID)
		}
		seats = append(seats, seat)
	}
	return desktopPresence(seats)
}

type rect struct{ left, top, right, bottom int32 }

type monitorInfo struct {
	size         uint32
	bounds, work rect
	flags        uint32
	device       [32]uint16
}

var collectMonitor = windows.NewCallback(func(h, _, _ uintptr, list *[]monitor) uintptr {
	var info monitorInfo
	info.size = uint32(unsafe.Sizeof(info))
	ok, _, _ := getMonitorInfo.Call(h, uintptr(unsafe.Pointer(&info)))
	if ok == 0 {
		return 0
	}
	b := info.bounds
	if b.right-b.left < 2 || b.bottom-b.top < 2 {
		return 0
	}
	m := monitor{
		handle: h,
		Name:   strings.TrimPrefix(windows.UTF16ToString(info.device[:]), `\\.\`),
		Width:  int(b.right - b.left), Height: int(b.bottom - b.top), left: int(b.left), top: int(b.top), primary: info.flags&1 != 0,
	}
	if m.primary {
		m.Name += "（主屏）"
	}
	*list = append(*list, m)
	return 1
})

func enumerate() []monitor {
	var list []monitor
	ok, _, _ := user.NewProc("EnumDisplayMonitors").Call(0, 0, collectMonitor, uintptr(unsafe.Pointer(&list)))
	if ok == 0 {
		return nil
	}
	sort.Slice(list, func(i, j int) bool {
		a, b := list[i], list[j]
		if a.primary != b.primary {
			return a.primary
		}
		if a.left != b.left {
			return a.left < b.left
		}
		if a.top != b.top {
			return a.top < b.top
		}
		return a.Name < b.Name
	})
	return list
}

func metric(id uintptr) int {
	r, _, _ := metrics.Call(id)
	return int(int32(r))
}
