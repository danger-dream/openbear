//go:build windows

package windesk

import (
	"context"
	"runtime"
	"sync/atomic"
	"syscall"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
	"openbear/node/desktop/transport"
)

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
	software bool // a blocked driver must not be re-entered, even by recovery probes
	forceIDR chan struct{}
	frameSeq *atomic.Uint64
	pointer  *pointerProbe
}

// captureVideoNative implements pure-Go DXGI Desktop Duplication (or GDI fallback)
// + GPU VideoProcessor / CPU BGRA->NV12 + Media Foundation H.264 MFT (HW or SW),
// with zero FFmpeg dependency, live ForceKeyFrame, live bitrate changes, and
// bounded refinement after motion stops.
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

	useDXGI := !ctrl.software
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
			useDXGI = !ctrl.software
		}
	}
}

// Keep the working software stream until duplication has actual pixels.
func retryDuplication(spec videoSpec) *dxgiCapturer {
	c, err := newDXGICapturer(spec.monitor, spec.width, spec.height)
	if err != nil {
		return nil
	}
	if c.AcquireFrame(8, false) != nil || !c.framePresented {
		c.Close()
		return nil
	}
	return c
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
	defer func() { gdiCap.Close() }()

	defer func() {
		if dxgi != nil {
			dxgi.Close()
		}
	}()
	if tryDXGI {
		if c, err := newDXGICapturer(spec.monitor, spec.width, spec.height); err == nil {
			dxgi = c
			d3dDev = dxgi.dev
		}
	}
	if dxgi == nil {
		gdiCap = newGDIGrabber(spec.monitor)
		if gdiCap == nil {
			return false
		}
	}

	wantGPU := dxgi != nil && dxgi.hasGPUConverter() && allowHW
	enc, err := newMFH264Encoder(spec.width, spec.height, spec.fps, spec.targetKbps(), d3dDev, wantGPU)
	if err != nil {
		// Retry software MFT without D3D device if hardware MFT rejected configuration.
		enc, err = newMFH264Encoder(spec.width, spec.height, spec.fps, spec.targetKbps(), nil, false)
		if err != nil {
			return false
		}
	}
	defer func() { enc.Close() }()

	gpuPipeline := dxgi != nil && dxgi.hasGPUConverter() && enc.UsesGPUSurface()
	var dxgiLabel, gdiLabel string
	labels := func() {
		suffix := " · " + enc.name
		if gpuPipeline {
			suffix = "-GPU" + suffix
		}
		dxgiLabel, gdiLabel = "DXGI"+suffix, "GDI"+suffix
	}
	labels()
	encoderLabel := dxgiLabel

	var nv12Buf []byte
	if !gpuPipeline {
		nv12Buf = make([]byte, spec.width*spec.height*3/2)
	}

	period := time.Second / time.Duration(max(spec.fps, 1))
	var lastCurX, lastCurY int32
	var hasLastCur bool
	next := time.Now()
	hasFrame := false
	refine := 0
	var probe desktopProbe
	probe.retryAt = next.Add(2 * time.Second)
	awaitingOutput := false
	consecFailures := 0
	idle := false
	enc.ForceKeyFrame()

	for ctx.Err() == nil {
		if !idle && !waitUntil(next) {
			return true
		}
		wantForceIDR := false
		select {
		case <-ctrl.forceIDR:
			wantForceIDR = true
		default:
		}
		if rate := spec.targetKbps(); rate != enc.kbps {
			if !enc.SetBitrate(rate) {
				return false // Reopen with the requested rate if live changes are unsupported.
			}
			wantForceIDR = true
		}

		tCapStart := time.Now()
		gotNew := false
		recovered := false
		if dxgi == nil && !ctrl.software && probe.retry(tCapStart) {
			dxgi = retryDuplication(spec)
			recovered = dxgi != nil
		}
		if recovered {
			wantForceIDR = true
			if allowHW && dxgi.hasGPUConverter() {
				replacement, err := newMFH264Encoder(spec.width, spec.height, spec.fps, spec.targetKbps(), dxgi.dev, true)
				if err == nil {
					enc.Close()
					enc = replacement
					gpuPipeline = enc.UsesGPUSurface()
					if gpuPipeline {
						dxgi.ctx.call(47, uintptr(unsafe.Pointer(dxgi.bgraTex)), uintptr(unsafe.Pointer(dxgi.staging)))
					}
					labels()
				}
			}
		}
		useGDI := dxgi == nil
		if dxgi != nil {
			// Once motion stops, wait on DXGI itself, not the next frame tick.
			// A pending refinement still has a deadline even without a new frame.
			timeoutMs := captureTimeout(period, time.Until(next), idle, refine > 0, wantForceIDR)
			if tCapStart.Before(probe.activeUntil) {
				// GDI is pacing the stream. Poll for recovery without waiting twice.
				timeoutMs = 0
			}
			var err error
			if !recovered {
				err = dxgi.AcquireFrame(timeoutMs, gpuPipeline)
			}
			if err == nil && ctrl.pointer != nil {
				if x, y, on := cursorPos(spec.monitor); on {
					moved := hasLastCur && (x != lastCurX || y != lastCurY)
					lastCurX, lastCurY, hasLastCur = x, y, true
					ctrl.pointer.observe(dxgi.framePresented, dxgi.pointerMoved, dxgi.pointerSeparate, moved)
				}
			}
			if err != nil && err != errDXGITimeout {
				return false
			}
			now := time.Now()
			if err == nil && dxgi.framePresented {
				probe.presented(now)
				gotNew = true
				encoderLabel = dxgiLabel
				consecFailures = 0
				if idle {
					next = now
				}
				idle = false
			} else {
				// Pointer-only notifications do not prove the image is updating.
				idle = !now.Before(probe.activeUntil)
				if !wantForceIDR && now.Before(next) {
					continue
				}
				useGDI = probe.due(now, wantForceIDR)
			}
		}
		if useGDI {
			if gdiCap == nil {
				gdiCap = newGDIGrabber(spec.monitor)
			}
			checkingDXGI := dxgi != nil && hasFrame && encoderLabel == dxgiLabel
			if gdiCap == nil || !gdiCap.Grab(!checkingDXGI && spec.showCursor()) {
				gdiCap.Close()
				gdiCap = nil
				consecFailures++
				if consecFailures >= 3 {
					return false
				}
				next = nextCapture(next, time.Now(), period)
				continue
			}
			consecFailures = 0
			now := time.Now()
			if checkingDXGI && len(probe.previous) == 0 {
				dxgi.matchLast(&probe, gdiCap.bits, gpuPipeline)
			}
			gotNew = probe.sample(now, gdiCap.bits)
			if !gotNew && !awaitingOutput && spec.mode != nil {
				spec.mode.verified.Store(true)
			}
			idle = dxgi != nil && !now.Before(probe.activeUntil)
			if gotNew {
				encoderLabel = gdiLabel
			}
		}
		hasFrame = hasFrame || gotNew
		capUs := time.Since(tCapStart).Microseconds()

		if !hasFrame || (!gotNew && !wantForceIDR && refine == 0) {
			if !idle {
				next = nextCapture(next, time.Now(), period)
			}
			continue
		}

		tConvStart := time.Now()
		if gotNew {
			if gpuPipeline {
				if useGDI && !dxgi.UploadBGRA(gdiCap.bits, spec.Width*4) {
					return false
				}
				if err := dxgi.ConvertGPUNV12(); err != nil {
					return false
				}
			} else if !useGDI {
				if err := dxgi.ConvertCPUNV12(nv12Buf); err != nil {
					return false
				}
			} else {
				bgraToNV12(gdiCap.bits, spec.Width, spec.Height, spec.Width*4, nv12Buf, spec.width, spec.height)
			}
		}
		convUs := time.Since(tConvStart).Microseconds()

		if wantForceIDR {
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

		if err != nil {
			return false
		}

		awaitingOutput = len(aus) == 0
		refine = spec.refinement(refine, gotNew, wantForceIDR, aus)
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
