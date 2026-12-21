//go:build windows

package windesk

import (
	"encoding/json"
	"math"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"syscall"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
	"openbear/node/desktop/transport"
)

var enumSettings = user.NewProc("EnumDisplaySettingsW")
var changeSettings = user.NewProc("ChangeDisplaySettingsExW")

// DEVMODEW, display variant. Never pass driver-private data or update the registry.
type deviceMode struct {
	device                              [32]uint16
	spec, version, size, extra          uint16
	fields                              uint32
	x, y                                int32
	orientation, fixed                  uint32
	print                               [5]int16
	form                                [32]uint16
	dpi                                 uint16
	bits, width, height, flags, refresh uint32
	other                               [8]uint32
}

func readMode(name *uint16, index uint32) (deviceMode, bool) {
	var m deviceMode
	m.size = uint16(unsafe.Sizeof(m))
	ok, _, _ := enumSettings.Call(uintptr(unsafe.Pointer(name)), uintptr(index), uintptr(unsafe.Pointer(&m)))
	return m, ok != 0
}

type modeSize struct{ Width, Height, Refresh uint32 }

func (m deviceMode) sizeInfo() modeSize { return modeSize{m.width, m.height, m.refresh} }

func applyMode(name *uint16, size modeSize, test bool) bool {
	var mode deviceMode
	mode.size = uint16(unsafe.Sizeof(mode))
	mode.fields = 0x80000 | 0x100000 // DM_PELSWIDTH | DM_PELSHEIGHT
	mode.width, mode.height = size.Width, size.Height
	if size.Refresh > 1 {
		mode.fields |= 0x400000
		mode.refresh = size.Refresh
	}
	var flags uintptr
	if test {
		flags = 2
	} // CDS_TEST
	result, _, _ := changeSettings.Call(uintptr(unsafe.Pointer(name)), uintptr(unsafe.Pointer(&mode)), 0, flags, 0)
	return result == 0
}

func nearestMode(name *uint16, current deviceMode, target transport.Viewport) modeSize {
	want := modeSize{uint32(target.ViewportWidth), uint32(target.ViewportHeight), current.refresh}
	if applyMode(name, want, true) {
		return want
	}
	best := current.sizeInfo()
	distance := target.Distance(int(best.Width), int(best.Height))
	for i := uint32(0); ; i++ {
		m, ok := readMode(name, i)
		if !ok {
			break
		}
		if m.orientation != current.orientation || m.bits != current.bits || m.flags&2 != 0 {
			continue
		}
		score := target.Distance(int(m.width), int(m.height))
		if m.refresh != current.refresh {
			score += 0.001 + math.Abs(float64(m.refresh)-float64(current.refresh))*0.00001
		}
		if score < distance && applyMode(name, m.sizeInfo(), true) {
			best, distance = m.sizeInfo(), score
		}
	}
	return best
}

func resolutionMarker() string {
	return filepath.Join(os.Getenv("ProgramData"), "OpenBear", "desktop-original-mode.json")
}

func resolutionPending() bool {
	_, err := os.Stat(resolutionMarker())
	return err == nil
}

type originalMode struct {
	Device string
	Size   modeSize
}

func restoreResolution() bool {
	data, err := os.ReadFile(resolutionMarker())
	if os.IsNotExist(err) {
		return true
	}
	var prev originalMode
	if err != nil || json.Unmarshal(data, &prev) != nil || !strings.HasPrefix(prev.Device, `\\.\DISPLAY`) {
		return false
	}
	name, err := windows.UTF16PtrFromString(prev.Device)
	if err != nil {
		return false
	}
	if current, ok := readMode(name, ^uint32(0)); !ok || current.sizeInfo() != prev.Size {
		if !applyMode(name, prev.Size, false) {
			return false
		}
		actual, ok := readMode(name, ^uint32(0))
		if !ok || actual.sizeInfo() != prev.Size {
			return false
		}
	}
	return os.Remove(resolutionMarker()) == nil
}

// The service and worker also call restoreResolution after an abnormal exit. The
// marker is committed before the first change, not overwritten by later resizes.
type resolutionSession struct{ device string }

// Serialise the timer, the service watchdog and the next worker. A random
// ticket identifies this disconnect, not a later disconnect on the same screen.
func withDisplayLock(fn func()) {
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	name, _ := windows.UTF16PtrFromString(`Global\OpenBearDeskDisplayRestore`)
	h, _ := windows.CreateMutex(nil, false, name)
	if h != 0 {
		defer windows.CloseHandle(h)
		if st, _ := windows.WaitForSingleObject(h, 2500); st == windows.WAIT_OBJECT_0 || st == windows.WAIT_ABANDONED {
			defer windows.ReleaseMutex(h)
		}
	}
	fn()
}

func displayTicket() string { return resolutionMarker() + ".wait" }

func displayHeld() bool {
	info, err := os.Stat(displayTicket())
	return err == nil && time.Since(info.ModTime()) < 6*time.Second
}

func (r *resolutionSession) hold() {
	if r.device == "" {
		return
	}
	exe, err := os.Executable()
	if err != nil {
		return
	}
	ticket := randomHex(16)
	if os.WriteFile(displayTicket(), []byte(ticket), 0600) != nil {
		return
	}
	cmd := exec.Command(exe, "desktop-worker", "--wait-display", ticket, strconv.Itoa(os.Getppid()))
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true, CreationFlags: windows.CREATE_NO_WINDOW}
	if cmd.Start() != nil {
		os.Remove(displayTicket())
		return
	}
	_ = cmd.Process.Release()
	r.device = ""
}

// Remain in the interactive desktop, even if the node exits during the grace
// period. The node process handle also wakes us if the service is stopped.
func waitDisplay(ticket, parent string) {
	pid, err := strconv.ParseUint(parent, 10, 32)
	if err != nil {
		return
	}
	if h, err := windows.OpenProcess(windows.SYNCHRONIZE, false, uint32(pid)); err == nil {
		_, _ = windows.WaitForSingleObject(h, 6000)
		windows.CloseHandle(h)
	}
	withDisplayLock(func() {
		if data, err := os.ReadFile(displayTicket()); err == nil && string(data) == ticket {
			os.Remove(displayTicket())
			restoreResolution()
		}
	})
}

func recoverDisplay() {
	withDisplayLock(func() {
		if !displayHeld() {
			os.Remove(displayTicket())
			restoreResolution()
		}
	})
}

func (r *resolutionSession) adopt() {
	withDisplayLock(func() {
		if !displayHeld() {
			return
		}
		data, err := os.ReadFile(resolutionMarker())
		var saved originalMode
		if err == nil && json.Unmarshal(data, &saved) == nil && strings.HasPrefix(saved.Device, `\\.\DISPLAY`) && os.Remove(displayTicket()) == nil {
			r.device = saved.Device
		}
	})
}

func (r *resolutionSession) restore() {
	if r.device != "" && restoreResolution() {
		r.device = ""
	}
}

func (r *resolutionSession) resize(mon monitor, target transport.Viewport, before func()) ([]monitor, monitor) {
	device := `\\.\` + strings.TrimSuffix(mon.Name, "（主屏）")
	if r.device != "" && (r.device != device || !target.Valid()) {
		before()
		r.restore()
	}
	if target.Valid() && (r.device == "" || r.device == device) {
		name, err := windows.UTF16PtrFromString(device)
		if err == nil {
			if current, ok := readMode(name, ^uint32(0)); ok {
				next := nearestMode(name, current, target)
				if current.sizeInfo() != next {
					if r.device == "" {
						data, _ := json.Marshal(originalMode{device, current.sizeInfo()})
						if saveOriginalMode(data) {
							r.device = device
						}
					}
					if r.device == device {
						before()
						applyMode(name, next, false)
					}
				}
			}
		}
	}
	return enumerate(), monitor{left: metric(76), top: metric(77), Width: metric(78), Height: metric(79)}
}

func saveOriginalMode(data []byte) bool {
	path := resolutionMarker()
	if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
		return false
	}
	file, err := os.CreateTemp(filepath.Dir(path), "desktop-mode-*")
	if err != nil {
		return false
	}
	defer os.Remove(file.Name())
	_, err = file.Write(data)
	closed := file.Close()
	return err == nil && closed == nil && !resolutionPending() && os.Rename(file.Name(), path) == nil
}
