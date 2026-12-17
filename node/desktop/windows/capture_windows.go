//go:build windows

package windesk

import (
	"bytes"
	"context"
	"runtime"
	"sync/atomic"
	"syscall"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
	"openbear/node/desktop/transport"
)

func bytesEqual(a, b []byte) bool { return bytes.Equal(a, b) }

type gdiGrabber struct {
	screen uintptr
	dc     uintptr
	dib    uintptr
	old    uintptr
	bits   []byte
	mon    monitor
}

func newGDIGrabber(mon monitor) *gdiGrabber {
	screen, _, _ := user.NewProc("GetDC").Call(0)
	if screen == 0 {
		return nil
	}
	dc, _, _ := gdi.NewProc("CreateCompatibleDC").Call(screen)
	if dc == 0 {
		user.NewProc("ReleaseDC").Call(0, screen)
		return nil
	}
	hdr := bitmapHeader{size: 40, width: int32(mon.Width), height: -int32(mon.Height), planes: 1, bits: 32}
	var bits *byte
	dib, _, _ := gdi.NewProc("CreateDIBSection").Call(screen, uintptr(unsafe.Pointer(&hdr)), 0, uintptr(unsafe.Pointer(&bits)), 0, 0)
	if dib == 0 || bits == nil {
		gdi.NewProc("DeleteDC").Call(dc)
		user.NewProc("ReleaseDC").Call(0, screen)
		return nil
	}
	old, _, _ := gdi.NewProc("SelectObject").Call(dc, dib)
	if old == 0 || old == ^uintptr(0) {
		freeGDI.Call(dib)
		gdi.NewProc("DeleteDC").Call(dc)
		user.NewProc("ReleaseDC").Call(0, screen)
		return nil
	}
	return &gdiGrabber{
		screen: screen,
		dc:     dc,
		dib:    dib,
		old:    old,
		bits:   unsafe.Slice(bits, mon.Width*mon.Height*4),
		mon:    mon,
	}
}

func (g *gdiGrabber) Grab(showCursor bool) bool {
	if ok, _, _ := bitBlt.Call(g.dc, 0, 0, uintptr(g.mon.Width), uintptr(g.mon.Height), g.screen, uintptr(g.mon.left), uintptr(g.mon.top), 0x40cc0020); ok == 0 {
		return false
	}
	if showCursor {
		drawPointer(g.dc, g.mon)
	}
	ok, _, _ := flushGDI.Call()
	return ok != 0
}

func (g *gdiGrabber) Close() {
	if g == nil {
		return
	}
	if g.old != 0 {
		gdi.NewProc("SelectObject").Call(g.dc, g.old)
	}
	if g.dib != 0 {
		freeGDI.Call(g.dib)
	}
	if g.dc != 0 {
		gdi.NewProc("DeleteDC").Call(g.dc)
	}
	if g.screen != 0 {
		user.NewProc("ReleaseDC").Call(0, g.screen)
	}
}

type liveControls struct {
	forceIDR   chan struct{}
	updateKbps chan int
	frameSeq   *atomic.Uint64
}

// captureVideoNative implements pure-Go DXGI Desktop Duplication (or GDI fallback)
// + GPU VideoProcessor / CPU BGRA->NV12 + Media Foundation H.264 MFT (HW or SW),
// with zero FFmpeg dependency, live ForceKeyFrame, live bitrate changes, and
// 300ms static high-quality refresh.
func captureVideoNative(ctx context.Context, spec videoSpec, allowHW bool, ctrl liveControls, ch chan<- videoFrame) {
	defer close(ch)
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()

	if err := windows.CoInitializeEx(0, 0); err != nil && err != syscall.Errno(1) {
		return
	}
	defer windows.CoUninitialize()

	timer, _, _ := kernel.NewProc("CreateWaitableTimerExW").Call(0, 0, 2, 0x100002)
	if timer != 0 {
		defer windows.CloseHandle(windows.Handle(timer))
	}
	setTimer := kernel.NewProc("SetWaitableTimer")
	waitUntil := func(next time.Time) bool {
		delay := time.Until(next)
		if delay <= 0 {
			return ctx.Err() == nil
		}
		if timer != 0 {
			due := -int64((delay + 99) / 100)
			if ok, _, _ := setTimer.Call(timer, uintptr(unsafe.Pointer(&due)), 0, 0, 0, 0); ok != 0 {
				_, _ = windows.WaitForSingleObject(windows.Handle(timer), windows.INFINITE)
				return ctx.Err() == nil
			}
		}
		select {
		case <-time.After(delay):
			return ctx.Err() == nil
		case <-ctx.Done():
			return false
		}
	}

	useDXGI := true
	dxgiFailures := 0
	for ctx.Err() == nil {
		if runNativeLoop(ctx, spec, allowHW, useDXGI, ctrl, ch, waitUntil) {
			return
		}
		if useDXGI {
			dxgiFailures++
			// ACCESS_LOST (fullscreen toggle, UAC return, display change) is transient:
			// rebuild DXGI up to 3 times before falling back to GDI.
			if dxgiFailures < 3 {
				select {
				case <-ctx.Done():
					return
				case <-time.After(80 * time.Millisecond):
					continue
				}
			}
			useDXGI = false
			dxgiFailures = 0
			continue
		}
		// GDI path exited: retry DXGI first after brief backoff.
		select {
		case <-ctx.Done():
			return
		case <-time.After(150 * time.Millisecond):
			useDXGI = true
		}
	}
}

func runNativeLoop(
	ctx context.Context,
	spec videoSpec,
	allowHW bool,
	tryDXGI bool,
	ctrl liveControls,
	ch chan<- videoFrame,
	waitUntil func(time.Time) bool,
) bool {
	var dxgi *dxgiCapturer
	var gdiCap *gdiGrabber
	var d3dDev *comObj
	captureLabel := "GDI"

	if tryDXGI {
		if c, err := newDXGICapturer(spec.monitor, spec.width, spec.height); err == nil {
			dxgi = c
			defer dxgi.Close()
			d3dDev = dxgi.dev
			captureLabel = "DXGI"
		}
	}
	if dxgi == nil {
		gdiCap = newGDIGrabber(spec.monitor)
		if gdiCap == nil {
			return false
		}
		defer gdiCap.Close()
	}

	wantGPU := dxgi != nil && dxgi.hasGPUConverter() && allowHW
	enc, err := newMFH264Encoder(spec.width, spec.height, spec.fps, spec.kbps, d3dDev, wantGPU)
	if err != nil {
		// Retry software MFT without D3D device if hardware MFT rejected configuration.
		enc, err = newMFH264Encoder(spec.width, spec.height, spec.fps, spec.kbps, nil, false)
		if err != nil {
			return false
		}
	}
	defer enc.Close()

	gpuPipeline := dxgi != nil && dxgi.hasGPUConverter() && enc.UsesGPUSurface()
	encoderLabel := captureLabel + " · " + enc.name
	if gpuPipeline {
		encoderLabel = "DXGI-GPU · " + enc.name
	}

	var nv12Buf []byte
	if !gpuPipeline {
		nv12Buf = make([]byte, spec.width*spec.height*3/2)
	}

	period := time.Second / time.Duration(max(spec.fps, 1))
	next := time.Now()
	lastFrameStart := time.Time{}
	hasFrame := false
	lastChange := time.Now()
	staticRefreshed := true
	var prevGDI []byte
	consecFailures := 0
	dxgiInitialTimeouts := 0
	enc.ForceKeyFrame()

	for ctx.Err() == nil {
		// Drain live control channels before capturing the next frame.
		wantForceIDR := false
		select {
		case <-ctrl.forceIDR:
			wantForceIDR = true
		default:
		}
		for {
			select {
			case newKbps := <-ctrl.updateKbps:
				enc.SetBitrate(newKbps)
			default:
				goto controlsDone
			}
		}
	controlsDone:

		if dxgi != nil && spec.fps >= 60 {
			// Cap high-refresh (120/144Hz) monitors near 65-70fps so 60Hz displays never starve from timer jitter.
			if !lastFrameStart.IsZero() {
				if rem := 13500*time.Microsecond - time.Since(lastFrameStart); rem > time.Millisecond {
					if !waitUntil(time.Now().Add(rem)) {
						return true
					}
				}
			}
			lastFrameStart = time.Now()
		} else {
			if !waitUntil(next) {
				return true
			}
		}

		tCapStart := time.Now()
		gotNew := false
		if dxgi != nil {
			// Use short timeout (4ms) at high FPS so we never lag behind the compositor.
			timeoutMs := uint32(min(max(int(period/time.Millisecond)/2, 2), 8))
			if wantForceIDR || (!staticRefreshed && time.Since(lastChange) >= 300*time.Millisecond) {
				timeoutMs = 1
			}
			err := dxgi.AcquireFrame(timeoutMs, gpuPipeline)
			if err == nil {
				gotNew = true
				lastChange = time.Now()
				staticRefreshed = false
				hasFrame = true
				consecFailures = 0
				dxgiInitialTimeouts = 0
			} else if err == errDXGITimeout {
				// On a completely static desktop DXGI waits until DWM draws a change.
				// Seed frame 0 once via GDI without ever leaving the DXGI-GPU + NVENC pipeline.
				if !hasFrame {
					dxgiInitialTimeouts++
					if dxgiInitialTimeouts >= 4 {
						if g := newGDIGrabber(spec.monitor); g != nil {
							if g.Grab(spec.showCursor()) {
								if gpuPipeline && dxgi.UploadBGRA(g.bits, spec.Width*4) {
									gotNew = true
									hasFrame = true
									lastChange = time.Now()
									staticRefreshed = false
								} else if !gpuPipeline {
									bgraToNV12(g.bits, spec.Width, spec.Height, spec.Width*4, nv12Buf, spec.width, spec.height)
									gotNew = false
									hasFrame = true
									wantForceIDR = true
									lastChange = time.Now()
									staticRefreshed = true
								}
							}
							g.Close()
						}
						dxgiInitialTimeouts = 0
					}
				}
			} else {
				// ACCESS_LOST (e.g. UAC/Winlogon/resolution change): exit loop to rebuild/fallback.
				return false
			}
		} else {
			if !gdiCap.Grab(spec.showCursor()) {
				consecFailures++
				if consecFailures >= 3 {
					return false
				}
				next = nextCapture(next, time.Now(), period)
				continue
			}
			consecFailures = 0
			if !hasFrame || len(prevGDI) != len(gdiCap.bits) || !bytesEqual(prevGDI, gdiCap.bits) {
				if len(prevGDI) != len(gdiCap.bits) {
					prevGDI = make([]byte, len(gdiCap.bits))
				}
				copy(prevGDI, gdiCap.bits)
				gotNew = true
				lastChange = time.Now()
				staticRefreshed = false
				hasFrame = true
			}
		}
		capUs := time.Since(tCapStart).Microseconds()

		// Trigger one high-quality keyframe 300ms after the screen becomes static for crisp text.
		hqRefresh := false
		if !gotNew && hasFrame && !staticRefreshed && time.Since(lastChange) >= 300*time.Millisecond {
			hqRefresh = true
			staticRefreshed = true
		}

		if !gotNew && !wantForceIDR && !hqRefresh {
			if dxgi == nil {
				next = nextCapture(next, time.Now(), period)
			}
			continue
		}

		if !hasFrame {
			if dxgi == nil {
				next = nextCapture(next, time.Now(), period)
			}
			continue
		}

		tConvStart := time.Now()
		if gotNew {
			if gpuPipeline {
				if err := dxgi.ConvertGPUNV12(); err != nil {
					return false
				}
			} else if dxgi != nil {
				if err := dxgi.ConvertCPUNV12(nv12Buf); err != nil {
					return false
				}
			} else {
				bgraToNV12(gdiCap.bits, spec.Width, spec.Height, spec.Width*4, nv12Buf, spec.width, spec.height)
			}
		}
		convUs := time.Since(tConvStart).Microseconds()

		if hqRefresh {
			enc.SetHighQualityRefresh(true)
		} else if wantForceIDR {
			enc.ForceKeyFrame()
		}

		tEncStart := time.Now()
		var aus [][]byte
		if gpuPipeline {
			aus, err = enc.EncodeGPU(dxgi.nv12Tex)
		} else {
			aus, err = enc.EncodeCPU(nv12Buf)
		}
		encUs := time.Since(tEncStart).Microseconds()

		if hqRefresh {
			enc.SetHighQualityRefresh(false)
		}
		if err != nil {
			return false
		}

		for _, au := range aus {
			seq := uint64(0)
			if ctrl.frameSeq != nil {
				seq = ctrl.frameSeq.Add(1)
			}
			tagged := transport.AppendTimingSEI(au, seq, capUs, convUs, encUs, 0)
			select {
			case <-ctx.Done():
				return true
			case ch <- videoFrame{encoder: encoderLabel, data: tagged}:
			}
		}
		next = nextCapture(next, time.Now(), period)
	}
	return true
}
