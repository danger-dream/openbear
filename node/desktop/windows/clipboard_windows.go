package windesk

import (
	"context"
	"errors"
	"runtime"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

func readClipboardAnyDesktop(ctx context.Context, owner uintptr, limit int) (string, error) {
	var text string
	err := withClipboardAny(ctx, owner, func() error {
		h, _, _ := user.NewProc("GetClipboardData").Call(cfUnicodeText)
		if h == 0 {
			return errClip
		}
		size, _, _ := kernel.NewProc("GlobalSize").Call(h)
		if size < 2 {
			return errClip
		}
		p, _, _ := globalLock.Call(h)
		if p == 0 {
			return errClip
		}
		defer globalUnlock.Call(h)
		count := size / 2
		if limit > 0 && count > uintptr(limit+1) {
			count = uintptr(limit + 1)
		}
		units := make([]uint16, count)
		moveMemory.Call(uintptr(unsafe.Pointer(&units[0])), p, uintptr(len(units))*2)
		for i, u := range units {
			if u == 0 {
				text = windows.UTF16ToString(units[:i])
				if !validClipboard(text, limit) {
					return errClipSize
				}
				return nil
			}
		}
		if limit <= 0 {
			text = windows.UTF16ToString(units)
			if !validClipboard(text, 0) {
				return errClip
			}
			return nil
		}
		return errClipSize
	})
	return text, err
}

func writeClipboardAnyDesktop(ctx context.Context, owner uintptr, text string, limit int) error {
	if !validClipboard(text, limit) {
		return errClipSize
	}
	units, _ := windows.UTF16FromString(text)
	size := uintptr(len(units)) * 2
	h, _, _ := kernel.NewProc("GlobalAlloc").Call(2, size)
	if h == 0 {
		return errClip
	}
	defer func() {
		if h != 0 {
			kernel.NewProc("GlobalFree").Call(h)
		}
	}()
	p, _, _ := globalLock.Call(h)
	if p == 0 {
		return errClip
	}
	moveMemory.Call(p, uintptr(unsafe.Pointer(&units[0])), size)
	globalUnlock.Call(h)
	return withClipboardAny(ctx, owner, func() error {
		if ok, _, _ := user.NewProc("EmptyClipboard").Call(); ok == 0 {
			return errClip
		}
		if ok, _, _ := user.NewProc("SetClipboardData").Call(cfUnicodeText, h); ok == 0 {
			return errClip
		}
		h = 0
		return nil
	})
}

func withClipboardAny(ctx context.Context, owner uintptr, action func() error) error {
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	for tries := 0; tries < 5; tries++ {
		if ctx.Err() != nil {
			return errors.New("cancelled")
		}
		if ok, _, _ := openClip.Call(owner); ok != 0 {
			defer closeClip.Call()
			return action()
		}
		time.Sleep(8 * time.Millisecond)
	}
	return errClip
}
