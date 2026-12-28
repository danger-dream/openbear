package windesk

import (
	"bytes"
	"sync/atomic"
	"time"

	"openbear/node/desktop/transport"
)

type monitor struct {
	Name      string `json:"name"`
	Width     int    `json:"width"`
	Height    int    `json:"height"`
	left, top int
	primary   bool
	handle    uintptr
}

// The D3D device's adapter may not drive this monitor. Coordinates alone
// can also be reused during hotplug; without a matching HMONITOR stay on GDI.
func (m monitor) matchesOutput(handle uintptr, attached bool) bool {
	return attached && m.handle != 0 && handle == m.handle
}

type captureMode struct {
	control  atomic.Bool
	verified atomic.Bool
	kbps     atomic.Int32
}

type videoSpec struct {
	mode *captureMode
	monitor
	width, height, fps, kbps int
}

func newVideoSpec(m monitor, cfg message) videoSpec {
	h := min(m.Height, cfg.Height) &^ 1
	// Nearest even width while preserving the aspect ratio; never enlarge.
	w := min((m.Width*h+m.Height)/(2*m.Height)*2, m.Width&^1)
	return videoSpec{monitor: m, width: max(2, w), height: h, fps: cfg.FPS, kbps: cfg.Kbps}
}

type videoFrame struct {
	encoder string
	data    []byte
}

// Never replay missed deadlines in a burst after a slow capture/write.
func nextCapture(last, now time.Time, period time.Duration) time.Time {
	next := last.Add(period)
	if next.Before(now) {
		return now
	}
	return next
}

func (s videoSpec) showCursor() bool { return s.mode == nil || !s.mode.control.Load() }

// Keep the latest rate across device resets, rather than replaying commands
// from the previous encoder after an FPS or resolution change.
func (s videoSpec) targetKbps() int {
	if s.mode != nil {
		if rate := int(s.mode.kbps.Load()); rate > 0 {
			return rate
		}
	}
	return s.kbps
}

// After a big change CBR may spend most of its budget on the first picture.
// Give it up to 400ms to refine that reference instead of discarding it with
// another IDR. Tiny updates (cursor, clock) and repeats cannot keep it running.
func (s videoSpec) refinement(remaining int, changed, requested bool, aus [][]byte) int {
	if requested || changed {
		threshold := max(2048, s.targetKbps()*1000/(32*s.fps))
		for _, au := range aus {
			if requested || len(au) >= threshold || transport.KeyFrame(au) {
				return min(24, s.fps*2/5)
			}
		}
		if len(aus) == 0 {
			return max(1, remaining)
		}
	}
	return max(0, remaining-1)
}

// A disconnected output can keep returning WAIT_TIMEOUT even as the desktop
// changes. Sample GDI sparsely until motion warrants the normal frame clock.
type desktopProbe struct {
	previous                   []byte
	next, activeUntil, retryAt time.Time
}

func (p *desktopProbe) retry(now time.Time) bool {
	if now.Before(p.retryAt) {
		return false
	}
	p.retryAt = now.Add(2 * time.Second)
	return true
}

func (p *desktopProbe) presented(now time.Time) {
	// Never compare across a DXGI frame: the desktop may have changed back.
	p.previous = p.previous[:0]
	p.next = now.Add(350 * time.Millisecond)
	p.activeUntil = time.Time{}
}

func (p *desktopProbe) due(now time.Time, refresh bool) bool {
	return refresh || !now.Before(p.next)
}

// DXGI and GDI can give the same RGB pixels different padding and alpha.
func sameDesktop(pixels, mapped []byte, width, height, pitch int) bool {
	stride := width * 4
	if pitch < stride || len(pixels) != stride*height || len(mapped) < pitch*height {
		return false
	}
	for y := 0; y < height; y++ {
		a, b := pixels[y*stride:][:stride], mapped[y*pitch:][:stride]
		if bytes.Equal(a, b) {
			continue
		}
		for i := 0; i < stride; i += 4 {
			if a[i] != b[i] || a[i+1] != b[i+1] || a[i+2] != b[i+2] {
				return false
			}
		}
	}
	return true
}

func (p *desktopProbe) matchesLast(pixels, mapped []byte, width, height, pitch int) {
	if sameDesktop(pixels, mapped, width, height, pitch) {
		p.previous = append(p.previous[:0], pixels...)
	}
}

func (p *desktopProbe) sample(now time.Time, pixels []byte) bool {
	changed := !bytes.Equal(p.previous, pixels)
	if changed {
		p.activeUntil = now.Add(600 * time.Millisecond)
		p.previous = append(p.previous[:0], pixels...)
	}
	p.next = now
	if !now.Before(p.activeUntil) {
		p.next = now.Add(200 * time.Millisecond)
	}
	return changed
}

func captureTimeout(period, until time.Duration, idle, refining, requested bool) uint32 {
	if requested {
		return 1
	}
	if !idle {
		return uint32(min(max(period/time.Millisecond/2, 2), 8))
	}
	if refining {
		return uint32(min(max((until+time.Millisecond-1)/time.Millisecond, 1), 24))
	}
	return 24
}
