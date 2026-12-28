//go:build windows

package windesk

import (
	"context"
	"errors"
	"log"
	"runtime"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

var displaySizes = user.NewProc("GetDisplayConfigBufferSizes")

// Query in the interactive worker. Session zero cannot see the console topology.
func consoleOutputs() (missing, multiple bool) {
	var sid, paths, modes uint32
	if windows.ProcessIdToSessionId(windows.GetCurrentProcessId(), &sid) != nil || sid == 0 || sid != windows.WTSGetActiveConsoleSessionId() || metric(0x1000) != 0 {
		return false, false
	}
	monitors := enumerate()
	if !missingOutput(monitors, 0, true) {
		return false, multipleOutputs(monitors)
	}
	result, _, _ := displaySizes.Call(2, uintptr(unsafe.Pointer(&paths)), uintptr(unsafe.Pointer(&modes))) // QDC_ONLY_ACTIVE_PATHS
	return missingOutput(monitors, paths, result == 0), false
}

func consoleMissingOutput() bool {
	missing, _ := consoleOutputs()
	return missing
}

func waitForPaint(ctx context.Context, mon monitor) bool {
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	g := newGDIGrabber(mon)
	if g == nil {
		return true
	}
	defer g.Close()
	deadline := time.Now().Add(2500 * time.Millisecond)
	for time.Now().Before(deadline) {
		if !g.Grab(false) || hasColor(g.bits) {
			return true
		}
		select {
		case <-ctx.Done():
			return true
		case <-time.After(120 * time.Millisecond):
		}
	}
	return false
}

func (ms *managedSession) releaseDisplay() {
	ms.mu.Lock()
	release := ms.closeDisplay
	ms.closeDisplay = nil
	ms.mu.Unlock()
	if release != nil {
		release()
		log.Print("desktop: released temporary display")
	}
}

// The service, not a replaceable desktop worker, owns the device through
// Winlogon, UAC and user desktop transitions. No device is added for a viewer.
func (ms *managedSession) ensureDisplay(sid uint32) error {
	if ms.closeDisplay != nil {
		return errors.New("Windows 未能启用临时显示器，请连接显示器后重试，或改用 RDP。")
	}
	active := func() bool {
		return ms.ctx.Err() == nil && sid == windows.WTSGetActiveConsoleSessionId() && sid == ms.currentTargetSession()
	}
	for active() {
		ms.mu.Lock()
		cfg, paused := ms.lastConfig, ms.paused
		ms.mu.Unlock()
		if len(cfg) > 0 && !paused {
			if !displayControl(cfg) {
				return errors.New("Windows 没有活动显示器。请使用控制模式重新连接，以便创建临时显示器。")
			}
			break
		}
		select {
		case <-ms.ctx.Done():
			return ms.ctx.Err()
		case <-time.After(100 * time.Millisecond):
		}
	}
	if !active() {
		return nil
	}
	allowed := func() bool {
		if !active() {
			return false
		}
		ms.mu.Lock()
		defer ms.mu.Unlock()
		return !ms.paused && displayControl(ms.lastConfig)
	}
	ctx, cancel := context.WithTimeout(ms.ctx, 25*time.Second)
	defer cancel()
	ms.sendJSON(object{"t": "displayProgress", "message": "没有活动显示器，正在检查本机显示驱动…"})
	closeDisplay, err := ms.startDisplay(ctx, sid, allowed)
	err = finishDisplay(ctx, closeDisplay, err, allowed, func(release func()) bool {
		ms.mu.Lock()
		defer ms.mu.Unlock()
		if ctx.Err() != nil || ms.paused || !displayControl(ms.lastConfig) ||
			sid != windows.WTSGetActiveConsoleSessionId() || (ms.targetSession != 0 && ms.targetSession != sid) {
			return false
		}
		ms.closeDisplay = release
		ms.lastConfig = primaryConfig(ms.lastConfig)
		return true
	})
	if ms.closeDisplay != nil {
		ms.sendJSON(object{"t": "displayProgress", "message": "正在等待临时显示器输出画面…"})
	}
	return err
}
