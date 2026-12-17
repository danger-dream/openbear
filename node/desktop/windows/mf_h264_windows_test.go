//go:build windows

package windesk

import (
	"syscall"
	"testing"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

func TestMFH264EncodeSynthetic(t *testing.T) {
	if err := windows.CoInitializeEx(0, 0); err != nil && err != syscall.Errno(1) {
		t.Fatalf("CoInitializeEx: %v", err)
	}
	defer windows.CoUninitialize()

	// Try creating a D3D11 device to test hardware MFT if present, plus software MFT fallback.
	var dev, ctx *comObj
	var fl uint32
	levels := [3]uint32{0xb100, 0xb000, 0xa100}
	hr, _, _ := procD3D11CreateDevice.Call(
		0, 1, 0, 0x20,
		uintptr(unsafe.Pointer(&levels[0])), uintptr(len(levels)), 7,
		uintptr(unsafe.Pointer(&dev)), uintptr(unsafe.Pointer(&fl)), uintptr(unsafe.Pointer(&ctx)),
	)
	if int32(hr) >= 0 && dev != nil {
		if mt, qhr := dev.qi(&iidID3D10Multithread); int32(qhr) >= 0 && mt != nil {
			mt.call(5, 1)
			mt.release()
		}
		defer dev.release()
		defer ctx.release()
	}

	const w, h = 1920, 1080
	enc, err := newMFH264Encoder(w, h, 60, 6000, dev, dev != nil)
	if err != nil {
		t.Fatalf("newMFH264Encoder: %v", err)
	}
	defer enc.Close()

	nv12 := make([]byte, w*h*3/2)
	for i := w * h; i < len(nv12); i++ {
		nv12[i] = 128
	}

	var totalFrames, idrs int
	t0 := time.Now()
	for f := 0; f < 30; f++ {
		// Vary moving bar in Y plane
		row := (f * 32) % h
		for x := 0; x < w; x++ {
			nv12[row*w+x] = byte(40 + (f*7)%200)
		}
		if f == 15 {
			enc.SetBitrate(8000)
			enc.ForceKeyFrame()
		}
		aus, err := enc.EncodeCPU(nv12)
		if err != nil {
			t.Fatalf("frame %d encode: %v", f, err)
		}
		for _, au := range aus {
			totalFrames++
			// Check NAL types
			for _, off := nextNAL(au, 0); off >= 0; _, off = nextNAL(au, off+1) {
				if au[off]&31 == 5 {
					idrs++
				}
			}
		}
	}
	elapsed := time.Since(t0)
	t.Logf("encoder=%q hw=%v async=%v frames=%d idrs=%d elapsed=%s (%.1f fps)",
		enc.name, enc.hardware, enc.async, totalFrames, idrs, elapsed, float64(totalFrames)/elapsed.Seconds())
	if totalFrames < 20 || idrs < 2 {
		t.Fatalf("unexpected encode count: frames=%d idrs=%d", totalFrames, idrs)
	}
}
