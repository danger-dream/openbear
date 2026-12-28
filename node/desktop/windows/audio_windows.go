package windesk

import (
	"context"
	"runtime"
	"syscall"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

// Minimal Core Audio COM ABI (amd64). All objects and their releases stay on
// one MTA thread. Only eRender/eConsole is opened; there is no microphone path.
var (
	ole                   = windows.NewLazySystemDLL("ole32.dll")
	clsMMDeviceEnumerator = mustGUID("{BCDE0395-E52F-467C-8E3D-C4579291692E}")
	iidMMDeviceEnumerator = mustGUID("{A95664D2-9614-4F35-A746-DE8DB63617E6}")
	iidAudioClient        = mustGUID("{1CB9AD4C-DBFA-4C32-B178-C2F568A703B2}")
	iidAudioCaptureClient = mustGUID("{C8ADBD64-E71E-48A0-A4DE-185C395CD317}")
)

func mustGUID(s string) windows.GUID {
	id, err := windows.GUIDFromString(s)
	if err != nil {
		panic(err)
	}
	return id
}

type comObject struct{ vtable *[15]uintptr }

//go:uintptrescapes
func (o *comObject) call(slot int, args ...uintptr) uint32 {
	params := append([]uintptr{uintptr(unsafe.Pointer(o))}, args...)
	hr, _, _ := syscall.SyscallN(o.vtable[slot], params...)
	runtime.KeepAlive(o)
	return uint32(hr)
}

type waveFormat struct {
	tag, channels           uint16
	rate, bytesPerSecond    uint32
	blockAlign, bits, extra uint16
}

// A zero event acknowledges capability. A probe never starts the endpoint.
func captureAudio(ctx context.Context, enabled bool, ch chan<- audioEvent) {
	defer close(ch)
	if err := loopback(ctx, enabled, ch); err != nil {
		select {
		case ch <- audioEvent{err: err}:
		case <-ctx.Done():
		}
	}
}

func loopback(ctx context.Context, enabled bool, ch chan<- audioEvent) error {
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	if err := windows.CoInitializeEx(0, 0); err != nil && err != syscall.Errno(1) {
		return audioError("CoInitializeEx", uint32(err.(syscall.Errno)))
	}
	defer windows.CoUninitialize()
	var devices, endpoint, client, capture *comObject
	const clsctxAll = 23
	hr, _, _ := ole.NewProc("CoCreateInstance").Call(uintptr(unsafe.Pointer(&clsMMDeviceEnumerator)), 0, clsctxAll,
		uintptr(unsafe.Pointer(&iidMMDeviceEnumerator)), uintptr(unsafe.Pointer(&devices)))
	if int32(hr) < 0 || devices == nil {
		return audioError("CoCreateInstance", uint32(hr))
	}
	defer devices.call(2)
	// eRender only. Some remote endpoints publish multimedia rather than console.
	code := devices.call(4, 0, 0, uintptr(unsafe.Pointer(&endpoint)))
	if code == 0x80070490 {
		code = devices.call(4, 0, 1, uintptr(unsafe.Pointer(&endpoint)))
	}
	if int32(code) < 0 || endpoint == nil {
		return audioError("GetDefaultAudioEndpoint", code)
	}
	defer endpoint.call(2)
	activate := func() error {
		if rc := endpoint.call(3, uintptr(unsafe.Pointer(&iidAudioClient)), clsctxAll, 0, uintptr(unsafe.Pointer(&client))); int32(rc) < 0 || client == nil {
			return audioError("Activate", rc)
		}
		return nil
	}
	if err := activate(); err != nil {
		return err
	}
	defer func() {
		if client != nil {
			client.call(2)
		}
	}()
	mix := pcmMix{rate: 48000, channels: 2, bits: 16}
	format := waveFormat{1, 2, 48000, 192000, 4, 16, 0}
	const loopbackFlag = 0x00020000
	const autoConvert = 0x88000000 // AUTOCONVERTPCM | SRC_DEFAULT_QUALITY
	code = client.call(3, 0, loopbackFlag|autoConvert, 1000000, 0, uintptr(unsafe.Pointer(&format)), 0)
	if code == 0x88890008 || code == 0x80070057 || code == 0x88890021 {
		// Initialize can only be attempted once per client. Retry with the exact
		// shared mix and no conversion flags, converting in this worker instead.
		client.call(2)
		client = nil
		if err := activate(); err != nil {
			return err
		}
		var f *waveFormat
		if rc := client.call(8, uintptr(unsafe.Pointer(&f))); int32(rc) < 0 || f == nil {
			return audioError("GetMixFormat", rc)
		}
		defer windows.CoTaskMemFree(unsafe.Pointer(f))
		tag := f.tag
		if tag == 0xfffe && f.extra >= 22 {
			tag = *(*uint16)(unsafe.Add(unsafe.Pointer(f), 24))
		}
		if f.rate < 8000 || f.rate > 384000 || f.channels < 1 || f.channels > 32 || !(tag == 1 && f.bits == 16 || tag == 3 && f.bits == 32) || f.blockAlign != f.channels*(f.bits/8) {
			return audioError("GetMixFormat", 0x88890008)
		}
		mix = pcmMix{rate: int(f.rate), channels: int(f.channels), bits: int(f.bits)}
		code = client.call(3, 0, loopbackFlag, 1000000, 0, uintptr(unsafe.Pointer(f)), 0)
	}
	if int32(code) < 0 {
		return audioError("Initialize", code)
	}
	if rc := client.call(14, uintptr(unsafe.Pointer(&iidAudioCaptureClient)), uintptr(unsafe.Pointer(&capture))); int32(rc) < 0 || capture == nil {
		return audioError("GetService", rc)
	}
	defer capture.call(2)
	if enabled {
		if ctx.Err() != nil {
			return nil
		}
		if rc := client.call(10); int32(rc) < 0 {
			return audioError("Start", rc)
		}
		defer client.call(11)
	}
	select {
	case ch <- audioEvent{}:
	case <-ctx.Done():
		return nil
	}
	if !enabled {
		return nil
	}
	tick := time.NewTicker(8 * time.Millisecond)
	defer tick.Stop()
	pending := make([]byte, 0, 2*pcmBytes)
	for {
		select {
		case <-ctx.Done():
			return nil
		case <-tick.C:
		}
		for ctx.Err() == nil {
			var available, frames, flags uint32
			var ptr *byte
			if rc := capture.call(5, uintptr(unsafe.Pointer(&available))); int32(rc) < 0 {
				return audioError("GetNextPacketSize", rc)
			}
			if available == 0 {
				break
			}
			if rc := capture.call(3, uintptr(unsafe.Pointer(&ptr)), uintptr(unsafe.Pointer(&frames)), uintptr(unsafe.Pointer(&flags)), 0, 0); int32(rc) < 0 {
				return audioError("GetBuffer", rc)
			}
			if frames == 0 {
				break
			}
			if int(frames) > mix.rate || (ptr == nil && flags&2 == 0) {
				capture.call(4, uintptr(frames))
				return audioError("GetBuffer", 0x8000ffff)
			}
			var src []byte
			if flags&2 == 0 {
				src = unsafe.Slice(ptr, int(frames)*mix.channels*mix.bits/8)
			}
			pending = mix.appendPCM(pending, src, int(frames))
			if rc := capture.call(4, uintptr(frames)); int32(rc) < 0 {
				return audioError("ReleaseBuffer", rc)
			}
			for len(pending) >= pcmBytes {
				select {
				case ch <- audioEvent{pcm: pending[:pcmBytes:pcmBytes]}:
				case <-ctx.Done():
					return nil
				default:
				}
				pending = pending[pcmBytes:]
			}
		}
	}
}
