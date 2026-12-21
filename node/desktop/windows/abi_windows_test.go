//go:build windows

package windesk

import (
	"testing"
	"unsafe"
)

func TestWin64Layout(t *testing.T) {
	if unsafe.Sizeof(deviceMode{}) != 220 || unsafe.Offsetof(deviceMode{}.width) != 172 || unsafe.Offsetof(deviceMode{}.refresh) != 184 {
		t.Fatal("unexpected DEVMODEW ABI")
	}
	if unsafe.Sizeof(bitmapHeader{}) != 40 || unsafe.Sizeof(cursorInfo{}) != 24 || unsafe.Sizeof(iconInfo{}) != 32 {
		t.Fatal("unexpected capture ABI")
	}
	if unsafe.Sizeof(monitorInfo{}) != 104 || unsafe.Sizeof(wndClass{}) != 80 || unsafe.Sizeof(winMessage{}) != 48 {
		t.Fatal("unexpected Win64 user32 ABI")
	}
	if unsafe.Offsetof(sessionPrefix{}.Session) != 8 || unsafe.Offsetof(sessionPrefix{}.Flags) != 16 {
		t.Fatal("unexpected WTSINFOEXW layout")
	}
	if unsafe.Offsetof(waveFormat{}.extra) != 16 || unsafe.Sizeof(uintptr(0)) != 8 {
		t.Fatal("unexpected WASAPI ABI")
	}
	if unsafe.Sizeof(winVariant{}) != 24 || unsafe.Sizeof(mftOutputDataBuffer{}) != 32 {
		t.Fatal("unexpected Media Foundation ABI")
	}
	if unsafe.Offsetof(d3d11VideoProcessorStream{}.pInputSurface) != 32 {
		t.Fatal("unexpected D3D11_VIDEO_PROCESSOR_STREAM ABI")
	}
}
