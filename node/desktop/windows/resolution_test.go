package windesk

import (
	"context"
	"io"
	"testing"

	"openbear/node/desktop/transport"
)

func TestViewportLimits(t *testing.T) {
	v := transport.Viewport{ViewportWidth: 1200, ViewportHeight: 800}
	for _, tt := range []struct {
		v                       transport.Viewport
		control, allowed, valid bool
	}{
		{v, true, true, true}, {v, true, false, false}, {v, false, true, false},
		{transport.Viewport{ViewportWidth: 1040}, true, true, false},
		{transport.Viewport{ViewportWidth: 1040, ViewportHeight: 65536}, true, true, false},
	} {
		c := transport.Config{Viewport: tt.v, Control: tt.control}
		c.Limit(tt.allowed)
		if c.Viewport.Valid() != tt.valid || !tt.valid && c.Viewport != (transport.Viewport{}) {
			t.Fatal(c)
		}
	}
	if v.Distance(1024, 768) > v.Distance(2560, 1440) || v.Distance(1200, 800) != 0 {
		t.Fatal("incorrect mode preference")
	}
}

func TestResizeMonitorReconfiguration(t *testing.T) {
	ctx, cancel := context.WithCancelCause(context.Background())
	defer cancel(io.EOF)
	commands := make(chan message)
	out := &output{queue: make(chan packet, 4)}
	type change struct {
		monitor string
		width   int
	}
	changes := make(chan change, 8)
	starts := make(chan videoSpec, 8)
	monitors := []monitor{{Name: "A", Width: 1920, Height: 1080}, {Name: "B", Width: 1280, Height: 720, left: 1920}}
	s := session{monitors: monitors, resize: func(m monitor, v transport.Viewport, before func()) ([]monitor, monitor) {
		before()
		changes <- change{m.Name, v.ViewportWidth}
		list := append([]monitor(nil), monitors...)
		for i, a := range list {
			if a.Name == m.Name && v.Valid() {
				list[i].Width = v.ViewportWidth
				list[i].Height = v.ViewportHeight
			}
		}
		return list, monitor{Width: 3200, Height: 1080}
	}, video: func(ctx context.Context, spec videoSpec, _ bool, _ chan<- videoFrame) { starts <- spec; <-ctx.Done() }}
	done := make(chan bool)
	go func() { s.run(ctx, cancel, commands, out); close(done) }()
	cfg := decode(t, `{"t":"config","control":true,"height":1080,"monitor":1,"fps":30,"kbps":4000,"audio":false,"viewportWidth":1024,"viewportHeight":768}`)
	commands <- cfg
	if c := recv(t, changes); c != (change{"B", 1024}) || recv(t, starts).Width != 1024 {
		t.Fatal(c)
	}
	cfg.Kbps = 5000
	commands <- cfg
	cfg.Monitor = new(int)
	commands <- cfg
	if c := recv(t, changes); c != (change{"A", 1024}) || recv(t, starts).Name != "A" {
		t.Fatal(c)
	}
	cfg.Control = new(bool)
	commands <- cfg
	if c := recv(t, changes); c != (change{"A", 0}) || recv(t, starts).Width != 1920 {
		t.Fatal(c)
	}
	cancel(io.EOF)
	recv(t, done)
}
