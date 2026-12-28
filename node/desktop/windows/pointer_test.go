package windesk

import (
	"context"
	"encoding/json"
	"io"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func cursorJSON(t *testing.T, p packet) map[string]any {
	t.Helper()
	var o map[string]any
	if p.kind != jsonKind || json.Unmarshal(p.data, &o) != nil || o["t"] != "cursor" {
		t.Fatalf("not a cursor message: %s", p.data)
	}
	return o
}

// The shape goes when it changes, an image once with its hot spot; the
// place goes with every message, and not at all off the monitor.
func TestCursorPacket(t *testing.T) {
	ctx := context.Background()
	text := pointer{Shape: "text", X: 0.25, Y: 0.5, Visible: true}
	o := cursorJSON(t, cursorPacket(ctx, text, pointer{}, true))
	if o["shape"] != "text" || o["x"] != 0.25 || o["y"] != 0.5 || o["visible"] != true || o["image"] != nil {
		t.Fatal(o)
	}
	moved := text
	moved.X = 0.3
	if o := cursorJSON(t, cursorPacket(ctx, moved, text, false)); o["shape"] != nil || o["x"] != 0.3 {
		t.Fatal("the shape went again", o)
	}
	custom := pointer{Image: "data:image/png;base64,AA==", HX: 3, HY: 7, X: -1, Y: -1, Visible: true}
	o = cursorJSON(t, cursorPacket(ctx, custom, moved, false))
	if o["image"] != custom.Image || o["hx"] != float64(3) || o["hy"] != float64(7) || o["x"] != nil || o["y"] != nil {
		t.Fatal(o)
	}
	hidden := custom
	hidden.Visible = false
	if o := cursorJSON(t, cursorPacket(ctx, hidden, custom, false)); o["visible"] != false {
		t.Fatal("hiding not told", o)
	}
	if string(cursorPacket(ctx, text, pointer{}, true).data[:13]) != `{"t":"cursor"` {
		t.Fatal("the node tells cursor messages by their first bytes")
	}
}

func TestPointerProbeNeedsThreeInARow(t *testing.T) {
	var p pointerProbe
	// Desktop updates without pointer movement do not decide.
	for range 5 {
		p.observe(true, false, false, false)
	}
	if p.embedded.Load() {
		t.Fatal("decided without pointer movement")
	}
	// Software cursor (e.g. VirtIO GPU DOD): desktop presents while the OS
	// pointer moves, with no separate DXGI mouse update.
	p.observe(true, false, false, true)
	p.observe(true, false, false, true)
	if p.embedded.Load() {
		t.Fatal("decided on two")
	}
	p.observe(true, false, false, true)
	if !p.embedded.Load() {
		t.Fatal("three reports of a pointer in the image")
	}
	// Hardware cursor: DXGI reports a separate pointer.
	p.observe(false, true, true, true)
	p.observe(false, true, true, true)
	if !p.embedded.Load() {
		t.Fatal("undecided on two")
	}
	p.observe(false, true, true, true)
	if p.embedded.Load() {
		t.Fatal("three reports of a separate pointer")
	}
	// DXGI mouse update explicitly reporting pointer not separate.
	for range 3 {
		p.observe(true, true, false, true)
	}
	if !p.embedded.Load() {
		t.Fatal("three reports of mouse update with visible=false")
	}
}

// The viewer is told the pointer while video runs; the system pointer is
// hidden only while the viewer controls a desktop whose image carries it,
// and shown again when control or the session ends.
func TestSessionPointer(t *testing.T) {
	ctx, stop := context.WithCancelCause(context.Background())
	defer stop(io.EOF)
	starts := make(chan chan<- videoFrame, 4)
	var mu sync.Mutex
	current := pointer{Shape: "default", X: 0.5, Y: 0.5, Visible: true}
	var embedded atomic.Bool
	hides := make(chan bool, 8)
	s := session{
		monitors: []monitor{{Name: "primary", Width: 1024, Height: 768}},
		in:       inputs{virtual: monitor{Width: 1024, Height: 768}, send: func(b []nativeInput) int { return len(b) }},
		mode:     func(bool) {},
		video:    func(_ context.Context, _ videoSpec, _ bool, out chan<- videoFrame) { starts <- out },
		cursor: func(monitor) (pointer, bool) {
			mu.Lock()
			defer mu.Unlock()
			return current, true
		},
		hide:     func(on bool) { hides <- on },
		embedded: embedded.Load,
	}
	out := &output{queue: make(chan packet, 16)}
	cmd := make(chan message)
	done := make(chan struct{})
	go func() { defer close(done); s.run(ctx, stop, cmd, out) }()
	send := func(raw string) { cmd <- decode(t, raw) }
	next := func(kind byte, t0 string) packet {
		t.Helper()
		for {
			p := recv(t, out.queue)
			var o map[string]any
			json.Unmarshal(p.data, &o)
			if p.kind == kind && (kind != jsonKind || o["t"] == t0) {
				return p
			}
		}
	}
	send(`{"t":"config","monitor":0,"fps":30,"kbps":4500,"height":1080,"audio":false,"control":true}`)
	recv(t, starts) <- videoFrame{"MF Software H.264", []byte{42}}
	if o := cursorJSON(t, next(jsonKind, "cursor")); o["shape"] != "default" {
		t.Fatal(o)
	}
	mu.Lock()
	current.Shape = "text"
	mu.Unlock()
	if o := cursorJSON(t, next(jsonKind, "cursor")); o["shape"] != "text" {
		t.Fatal(o)
	}
	select {
	case <-hides:
		t.Fatal("hidden with a separate pointer")
	case <-time.After(100 * time.Millisecond):
	}
	embedded.Store(true)
	if !recv(t, hides) {
		t.Fatal("not hidden while controlled")
	}
	send(`{"t":"config","monitor":0,"fps":30,"kbps":4500,"height":1080,"audio":false,"control":false}`)
	if recv(t, hides) {
		t.Fatal("still hidden when only watched")
	}
	send(`{"t":"config","monitor":0,"fps":30,"kbps":4500,"height":1080,"audio":false,"control":true}`)
	if !recv(t, hides) {
		t.Fatal("not hidden again")
	}
	stop(io.EOF)
	recv(t, done)
	if recv(t, hides) {
		t.Fatal("left hidden when the session ended")
	}
}
