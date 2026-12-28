//go:build windows

package windesk

import (
	"bytes"
	"runtime"
	"testing"
	"unsafe"
)

// Exercise the real adapter selection without acquiring a desktop frame.
// A stale handle must not duplicate whatever now occupies its coordinates.
func TestDXGIAdapterTargets(t *testing.T) {
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	var available bool
	for _, m := range enumerate() {
		c, err := newDXGICapturer(m, 640, 360)
		if err != nil {
			t.Logf("%s: GDI fallback (%v)", m.Name, err)
			continue
		}
		available = true
		c.Close()
		t.Logf("%s: matched DXGI output", m.Name)
		m.handle = ^uintptr(0)
		if other, err := newDXGICapturer(m, 640, 360); err == nil {
			other.Close()
			t.Fatalf("%s: duplicated another monitor for a stale handle", m.Name)
		}
	}
	if !available {
		t.Skip("requires an interactive desktop with DXGI duplication available")
	}
}

func TestVideoProcessorStudioRange(t *testing.T) {
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	monitors := enumerate()
	if len(monitors) == 0 {
		t.Skip("requires an interactive Windows desktop")
	}
	const w, h = 640, 360
	c, err := newDXGICapturer(monitors[0], w, h)
	if err != nil {
		t.Skipf("desktop duplication unavailable: %v", err)
	}
	defer c.Close()
	if !c.hasGPUConverter() {
		t.Skip("GPU video processor unavailable")
	}
	// Upload synthetic BGRA directly; never capture or modify the user's desktop.
	row := make([]byte, c.srcW*4)
	colors := [4][4]byte{{0, 0, 0, 255}, {255, 255, 255, 255}, {0, 0, 255, 255}, {0, 255, 0, 255}}
	for x := range c.srcW {
		copy(row[x*4:], colors[x*4/c.srcW][:])
	}
	if !c.UploadBGRA(bytes.Repeat(row, c.srcH), c.srcW*4) {
		t.Fatal("BGRA upload failed")
	}
	if err := c.ConvertGPUNV12(); err != nil {
		t.Fatal(err)
	}
	desc := d3d11Texture2DDesc{width: w, height: h, mipLevels: 1, arraySize: 1,
		format: dxgiFormatNV12, sampleCount: 1, usage: 3, cpuAccessFlags: 0x20000}
	var staging *comObj
	if hr := c.dev.call(5, uintptr(unsafe.Pointer(&desc)), 0, uintptr(unsafe.Pointer(&staging))); int32(hr) < 0 {
		t.Fatalf("NV12 staging: 0x%x", hr)
	}
	defer staging.release()
	c.ctx.call(47, uintptr(unsafe.Pointer(staging)), uintptr(unsafe.Pointer(c.nv12Tex)))
	var mapped d3d11MappedSubresource
	if hr := c.ctx.call(14, uintptr(unsafe.Pointer(staging)), 0, 1, 0, uintptr(unsafe.Pointer(&mapped))); int32(hr) < 0 {
		t.Fatalf("NV12 readback: 0x%x", hr)
	}
	defer c.ctx.call(15, uintptr(unsafe.Pointer(staging)), 0)
	y := unsafe.Slice((*byte)(unsafe.Pointer(mapped.pData)), w)
	for i, want := range []int{16, 235, 63, 173} {
		if got := int(y[(2*i+1)*w/8]); got < want-1 || got > want+1 {
			t.Fatalf("bar %d: luma %d, want %d", i, got, want)
		}
	}
}
