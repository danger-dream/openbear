package windesk

import (
	"context"
	"encoding/json"
	"math"
	"sync"
	"sync/atomic"
	"time"
)

// The viewer draws the pointer itself, where its own mouse is, so that it
// follows the hand; the worker tells it the pointer's shape, and where the
// pointer is for when the viewer only watches or the desktop moves it.
const cursorEvery = 33 * time.Millisecond

// pointer is the system pointer as the viewer draws it: a CSS cursor for the
// standard shapes, else its image (a PNG data URL and its hot spot), and its
// place on the shared monitor, X and Y from 0 to 1 and negative off it.
// Drawn: the video shows it, so a viewer only watching draws none of its own.
type pointer struct {
	Shape   string
	Image   string
	HX, HY  int
	X, Y    float64
	Visible bool
	Drawn   bool
}

func (p pointer) sameShape(q pointer) bool {
	return p.Visible == q.Visible && p.Shape == q.Shape && p.Image == q.Image && p.HX == q.HX && p.HY == q.HY
}

type cursorMessage struct {
	T       string   `json:"t"`
	Visible bool     `json:"visible"`
	Drawn   bool     `json:"drawn"`
	Shape   string   `json:"shape,omitempty"`
	Image   string   `json:"image,omitempty"`
	HX      *int     `json:"hx,omitempty"`
	HY      *int     `json:"hy,omitempty"`
	X       *float64 `json:"x,omitempty"`
	Y       *float64 `json:"y,omitempty"`
}

// cursorPacket tells the viewer p, its shape only when it is not last's or
// nothing was sent yet: an image goes once, not with every move.
func cursorPacket(ctx context.Context, p, last pointer, first bool) packet {
	m := cursorMessage{T: "cursor", Visible: p.Visible, Drawn: p.Drawn}
	if first || !p.sameShape(last) {
		m.Shape, m.Image = p.Shape, p.Image
		if p.Image != "" {
			m.HX, m.HY = &p.HX, &p.HY
		}
	}
	if p.X >= 0 && p.Y >= 0 {
		m.X, m.Y = &p.X, &p.Y
	}
	b, _ := json.Marshal(m)
	return packet{jsonKind, b, ctx}
}

// unitPlace is v of size as a fraction, to 1/10000.
func unitPlace(v, size int) float64 {
	return math.Round(float64(v)/float64(size)*10000) / 10000
}

// pointerProbe tells from the capture whether the system draws the pointer
// into the captured image, as it does without a hardware cursor (virtual
// machines, cloud desktops): when the pointer moves on the captured monitor,
// duplication either reports a separate pointer (mouseUpdated && separate) or
// redraws the desktop image without one (mouseUpdated && !separate, or a
// desktop present with no mouse update while the OS pointer moved). Three
// observations in a row decide it either way.
type pointerProbe struct {
	mu       sync.Mutex
	votes    int
	embedded atomic.Bool
}

func (p *pointerProbe) observe(presented, mouseUpdated, separate, posChanged bool) {
	var isSeparate bool
	switch {
	case mouseUpdated:
		isSeparate = separate
	case presented && posChanged:
		isSeparate = false
	default:
		return
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	if isSeparate {
		p.votes = min(p.votes, 0) - 1
	} else {
		p.votes = max(p.votes, 0) + 1
	}
	switch {
	case p.votes >= 3:
		p.embedded.Store(true)
	case p.votes <= -3:
		p.embedded.Store(false)
	}
}
