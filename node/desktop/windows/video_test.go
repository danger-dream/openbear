package windesk

import (
	"bytes"
	"encoding/binary"
	"io"
	"strings"
	"testing"
	"testing/iotest"
	"time"
)

func TestDuplicationRequiresTargetOutput(t *testing.T) {
	// The default adapter can have one attached output, but not the selected one.
	target := monitor{handle: 2}
	if target.matchesOutput(1, true) || target.matchesOutput(2, false) || (monitor{}).matchesOutput(0, true) {
		t.Fatal("must stay on GDI when the adapter cannot confirm the selected display")
	}
	if !target.matchesOutput(2, true) {
		t.Fatal("cannot recover to the selected display")
	}
}

func TestVideoSpecs(t *testing.T) {
	cfg := message{FPS: 30, Kbps: 4500, Height: 1080}
	for _, tt := range [][4]int{{1024, 768, 1024, 768}, {2560, 1440, 1920, 1080}, {1921, 1081, 1920, 1080}, {1365, 767, 1364, 766}} {
		s := newVideoSpec(monitor{Width: tt[0], Height: tt[1], left: -tt[0], top: -125}, cfg)
		if s.width != tt[2] || s.height != tt[3] {
			t.Fatalf("%+v", s)
		}
	}
}

func TestRefineIdleDesktop(t *testing.T) {
	key := [][]byte{{0, 0, 1, 0x65, 1}}
	small := [][]byte{{0, 0, 1, 0x41, 0}}
	large := [][]byte{make([]byte, 32000)}
	for _, fps := range []int{15, 30, 60} {
		s := videoSpec{fps: fps, kbps: 9000}
		budget := fps * 2 / 5
		if s.refinement(0, true, false, small) != 0 || s.refinement(0, true, false, nil) != 1 {
			t.Fatal("a tiny update should not arm refinement, but a buffered first input needs a follow-up")
		}
		left := s.refinement(0, true, false, large)
		if left != budget || s.refinement(0, true, false, key) != budget || s.refinement(0, false, true, key) != budget {
			t.Fatal("motion or an explicit refresh must allow the desktop to sharpen")
		}
		for i := 0; i < budget; i++ {
			left = s.refinement(left, false, false, large)
		}
		if left != 0 || s.refinement(left, false, false, key) != 0 {
			t.Fatal("idle frame triggered another burst")
		}
	}
}

func TestNormalizeMFT(t *testing.T) {
	sps := []byte{0, 0, 0, 1, 0x67, 0x42, 0x00, 0x1e}
	pps := []byte{0, 0, 0, 1, 0x68, 0xce, 0x3c, 0x80}
	idr := []byte{0, 0, 0, 1, 0x65, 0x88, 0x84}
	delta := []byte{0, 0, 0, 1, 0x41, 0x9a, 0x22}

	var ps parameterSets
	// Delta before first IDR rejected
	if _, err := ps.normalizeMFT(delta); err == nil {
		t.Fatal("accepted delta before IDR")
	}
	first := append(append(bytes.Clone(sps), pps...), idr...)
	out, err := ps.normalizeMFT(first)
	if err != nil || !bytes.Equal(out, first) {
		t.Fatalf("first IDR: %v", err)
	}
	// Second IDR without inline SPS/PPS must automatically get SPS+PPS prepended
	out2, err := ps.normalizeMFT(idr)
	if err != nil || !bytes.Equal(out2, first) {
		t.Fatalf("IDR missing SPS/PPS injection: %v %x", err, out2)
	}
	out3, err := ps.normalizeMFT(delta)
	if err != nil || !bytes.Equal(out3, delta) {
		t.Fatalf("delta: %v", err)
	}
}

func TestAnnexB(t *testing.T) {
	aud := "\x00\x00\x00\x01\x09\xf0"
	sps := "\x00\x00\x00\x01\x67\x42\x01"
	pps := "\x00\x00\x01\x68\x01"
	idr := "\x00\x00\x01\x65\x42"
	p := "\x00\x00\x01\x41\x00\x00\x03\x01\x09"
	stream := aud + sps + pps + idr + idr + aud + p + p + aud + idr
	var got []string
	err := readAnnexB(iotest.OneByteReader(strings.NewReader(stream)), func(b []byte) bool { got = append(got, string(b)); return true })
	if err != nil || len(got) != 3 || got[0] != aud+sps+pps+idr+idr || got[1] != aud+p+p || got[2] != aud+sps+pps+idr {
		t.Fatalf("%v %q", err, got)
	}
}

func TestNoNextAUD(t *testing.T) {
	frame := []byte("\x00\x00\x00\x01\x09\xf0\x00\x00\x01\x67\x42\x00\x00\x01\x68\x21\x00\x00\x01\x65\x88")
	b := []byte("RIFF\xff\xff\xff\xffAVI LIST\xff\xff\xff\xffmovi00dc")
	b = binary.LittleEndian.AppendUint32(b, uint32(len(frame)))
	b = append(b, frame...)
	r := io.MultiReader(iotest.OneByteReader(bytes.NewReader(b)), iotest.ErrReader(io.ErrNoProgress))
	var got []byte
	if err := readAVI(r, func(p []byte) bool { got = p; return false }); err != nil || !bytes.Equal(got, frame) {
		t.Fatalf("waited for next frame: %v", err)
	}
}

func TestDesktopProbeAfterTimeout(t *testing.T) {
	var p desktopProbe
	now := time.Unix(1, 0)
	pixels := []byte{1, 2, 3, 4}
	if !p.due(now, false) || !p.sample(now, pixels) {
		t.Fatal("missing first frame on a headless desktop")
	}
	now = now.Add(time.Second)
	if !p.due(now, false) || p.sample(now, pixels) || p.due(now.Add(50*time.Millisecond), false) {
		t.Fatal("static desktop needs sparse checks without duplicate frames")
	}
	if !p.due(now.Add(50*time.Millisecond), true) {
		t.Fatal("refresh must read current pixels, not resend a frozen texture")
	}
	for i := range 30 {
		now = now.Add(time.Second / 30)
		if i == 0 {
			now = now.Add(200 * time.Millisecond)
		}
		pixels[1]++ // The DIB is reused by each grab.
		if !p.due(now, false) || !p.sample(now, pixels) {
			t.Fatalf("lost desktop update %d during continuous DXGI timeouts", i)
		}
	}
	p.presented(now)
	if p.due(now.Add(100*time.Millisecond), false) || now.Before(p.activeUntil) {
		t.Fatal("DXGI recovered but GDI kept polling at frame rate")
	}
	now = now.Add(time.Second)
	if !p.due(now, false) || !p.sample(now, pixels) {
		t.Fatal("old GDI baseline hid a change following DXGI recovery")
	}
}

func TestCaptureWait(t *testing.T) {
	period := time.Second / 30
	if captureTimeout(period, period, false, false, false) != 8 || captureTimeout(period, period, true, false, false) != 24 || captureTimeout(period, 5*time.Millisecond, true, true, false) != 5 || captureTimeout(period, period, true, false, true) != 1 {
		t.Fatal("motion must retain cadence; idle acquisition must respect refinement and IDR deadlines")
	}
}

func TestDesktopIdleComparisonAndRetry(t *testing.T) {
	var p desktopProbe
	now := time.Now()
	if !p.retry(now) || p.retry(now.Add(time.Second)) || !p.retry(now.Add(2*time.Second)) {
		t.Fatal("duplication must retry without polling every frame")
	}
	mapped := []byte{1, 2, 3, 255, 9, 9, 9, 9, 4, 5, 6, 255, 9, 9, 9, 9}
	pixels := []byte{1, 2, 3, 0, 4, 5, 6, 0}
	for i := range 3 {
		now = now.Add(time.Second)
		p.presented(now)
		p.matchesLast(pixels, mapped, 1, 2, 8)
		if p.sample(now.Add(400*time.Millisecond), pixels) {
			t.Fatalf("healthy desktop switched to fallback: %d", i)
		}
	}
	p.presented(now)
	pixels[4]++
	p.matchesLast(pixels, mapped, 1, 2, 8)
	if !p.sample(now.Add(time.Second), pixels) {
		t.Fatal("missed one desktop change before the first probe")
	}
}
