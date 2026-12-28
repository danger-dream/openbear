//go:build windows

package windesk

import (
	"errors"
	"unsafe"
)

var (
	sendInput    = user.NewProc("SendInput")
	openClip     = user.NewProc("OpenClipboard")
	closeClip    = user.NewProc("CloseClipboard")
	globalLock   = kernel.NewProc("GlobalLock")
	globalUnlock = kernel.NewProc("GlobalUnlock")
	moveMemory   = kernel.NewProc("RtlMoveMemory")
	errClip      = errors.New("无法访问文本剪贴板，请关闭占用剪贴板的程序后重试")
	errClipSize  = errors.New("剪贴板仅支持不超过 64 KiB 的 UTF-8 纯文本")
)

const cfUnicodeText = 13

// winSend injects SendInput on whichever desktop this worker is bound to
// (WinSta0\Default or WinSta0\Winlogon for Lock Screen / Login / UAC).
func winSend(events []nativeInput) int {
	if len(events) == 0 {
		return 0
	}
	n, _, _ := sendInput.Call(uintptr(len(events)), uintptr(unsafe.Pointer(&events[0])), unsafe.Sizeof(events[0]))
	return int(n)
}
