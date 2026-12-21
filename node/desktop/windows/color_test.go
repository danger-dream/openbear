package windesk

import (
	"bytes"
	"encoding/hex"
	"testing"
)

func TestDesktopNV12(t *testing.T) {
	for _, tt := range []struct{ r, g, b, y, u, v byte }{
		{0, 0, 0, 16, 128, 128}, {255, 255, 255, 235, 128, 128},
		{255, 0, 0, 63, 102, 240}, {0, 255, 0, 173, 42, 26}, {0, 0, 255, 32, 240, 118},
		{16, 16, 16, 30, 128, 128}, {235, 235, 235, 218, 128, 128},
	} {
		for _, w := range []int{2, 4} {
			stride := w*4 + 8
			bgra := make([]byte, stride*w)
			for y := range w {
				for x := range w {
					copy(bgra[y*stride+x*4:], []byte{tt.b, tt.g, tt.r, 255})
				}
			}
			nv := make([]byte, 6)
			bgraToNV12(bgra, w, w, stride, nv, 2, 2)
			if !bytes.Equal(nv, []byte{tt.y, tt.y, tt.y, tt.y, tt.u, tt.v}) {
				t.Fatalf("%d×%d: %+v -> %v", w, w, tt, nv)
			}
		}
	}
}

func TestScaledChromaUsesEntireBlock(t *testing.T) {
	bgra := make([]byte, 4*4*4)
	bgra[2], bgra[2*4+1], bgra[2*16] = 255, 255, 255
	nv := make([]byte, 6)
	bgraToNV12(bgra, 4, 4, 16, nv, 2, 2)
	if !bytes.Equal(nv, []byte{63, 173, 32, 16, 128, 128}) {
		t.Fatal(nv)
	}
}

func TestMFTColorAndTiming(t *testing.T) {
	// Software MFT SPS with crop, SAR, timing and emulation prevention. Expected
	// bytes generated independently with FFmpeg's h264_metadata bitstream filter.
	original, _ := hex.DecodeString("000000016742c02895a0168089f970110000030001000003003c0da08846a0")
	tagged, _ := hex.DecodeString("000000016742c02895a0168089f97016a0202028000003000800000301e06d044235")
	pps, idr := []byte{0, 0, 1, 0x68, 0xce, 0x3c, 0x80}, []byte{0, 0, 1, 0x65, 0xb8, 4}
	withPS := func(sps []byte) []byte { return bytes.Join([][]byte{sps, pps, idr}, nil) }
	var ps parameterSets
	for _, frame := range [][]byte{withPS(original), idr, withPS(tagged)} {
		got, err := ps.normalizeMFT(frame)
		if err != nil || !bytes.Equal(got, withPS(tagged)) {
			t.Fatalf("unexpected SPS, PPS or slice: %v %x", err, got)
		}
	}
	for _, sps := range [][]byte{{}, {66, 0, 31}, {77, 0, 0, 0, 0, 0}, {100, 0, 31, 0, 1}} {
		if !bytes.Equal(desktopSPS(sps), sps) {
			t.Fatalf("changed unsupported/truncated SPS %x", sps)
		}
	}
}
