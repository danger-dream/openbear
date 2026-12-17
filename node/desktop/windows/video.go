package windesk

import (
	"sync/atomic"
	"time"
)

type monitor struct {
	Name      string `json:"name"`
	Width     int    `json:"width"`
	Height    int    `json:"height"`
	left, top int
	primary   bool
	handle    uintptr
}

type captureMode struct {
	control atomic.Bool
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
