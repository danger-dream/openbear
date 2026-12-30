package windesk

import (
	"bytes"
	"context"
	"encoding/binary"
	"encoding/json"
	"io"
	"strings"
	"testing"
	"time"
)

func recv[T any](t *testing.T, ch <-chan T) T {
	t.Helper()
	select {
	case v := <-ch:
		return v
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for worker")
	}
	var zero T
	return zero
}

func TestSession(t *testing.T) {
	ctx, stop := context.WithCancelCause(context.Background())
	defer stop(io.EOF)
	type stream struct {
		ctx  context.Context
		spec videoSpec
		soft bool
		out  chan<- videoFrame
	}
	starts := make(chan stream, 4)
	type sound struct {
		enabled bool
		out     chan<- audioEvent
	}
	sounds := make(chan sound, 4)
	input := make(chan nativeInput, 32)
	idrs := make(chan struct{}, 8)
	var clip string
	clipOps := make(chan string, 8)
	s := session{
		monitors: []monitor{{Name: "primary", Width: 1024, Height: 768}, {Name: "other", Width: 2560, Height: 1440, left: -2560}},
		in: inputs{virtual: monitor{Width: 3584, Height: 1440, left: -2560}, send: func(batch []nativeInput) int {
			for _, e := range batch {
				input <- e
			}
			return len(batch)
		}},
		mode: func(bool) {},
		clipboard: func(_ context.Context, m message) (string, error) {
			clipOps <- m.Type
			if m.ClipID == 24 {
				return "", io.ErrUnexpectedEOF
			}
			if m.Type == "clipSet" {
				clip = *m.Text
			}
			return clip, nil
		},
		video: func(c context.Context, spec videoSpec, soft bool, out chan<- videoFrame) {
			starts <- stream{c, spec, soft, out}
		},
		forceIDR: func() { idrs <- struct{}{} },
		audio:    func(_ context.Context, enabled bool, out chan<- audioEvent) { sounds <- sound{enabled, out} },
	}
	out := &output{queue: make(chan packet, 16)}
	cmd := make(chan message)
	done := make(chan struct{})
	go func() { defer close(done); s.run(ctx, stop, cmd, out) }()
	send := func(raw string) {
		t.Helper()
		m := decode(t, raw)
		select {
		case cmd <- m:
		case <-ctx.Done():
			t.Fatal(context.Cause(ctx))
		case <-time.After(time.Second):
			t.Fatal("command blocked")
		}
	}
	status := func(name string) object {
		t.Helper()
		p := recv(t, out.queue)
		var o object
		if p.kind != jsonKind || json.Unmarshal(p.data, &o) != nil || o["t"] != name {
			t.Fatalf("expected %s; got %v", name, o)
		}
		return o
	}
	frame := func(v stream) object {
		t.Helper()
		v.out <- videoFrame{"MF Software H.264", []byte{42}}
		o := status("display")
		if p := recv(t, out.queue); p.kind != videoKind || !bytes.Equal(p.data, []byte{42}) {
			t.Fatal("not a frame")
		}
		return o
	}
	const key = `{"t":"key","code":"KeyA","down":true}`
	const get = `{"t":"clipGet","clipId":23}`
	const set = `{"t":"clipSet","text":"汉字"}`
	const view = `{"t":"config","monitor":0,"fps":30,"kbps":4500,"height":1080,"audio":false,"control":false}`
	const allow = `{"t":"config","monitor":0,"fps":30,"kbps":4500,"height":1080,"audio":false,"control":true}`
	send(key)
	send(get)
	send(`{"t":"idr"}`)
	send(`{"t":"release"}`)
	if len(starts)+len(sounds)+len(input)+len(clipOps) > 0 {
		t.Fatal("activity before configuration")
	}
	send(view)
	v := recv(t, starts)
	if v.soft || recv(t, sounds).enabled {
		t.Fatal("wrong initial encoder or audio")
	}
	d := frame(v)
	if d["width"] != float64(1024) || d["control"] != true || d["encoder"] != "MF Software H.264" {
		t.Fatal(d)
	}
	send(key)
	send(set)
	send(get)
	send(`{"t":"text","text":"字"}`)
	send(`{"t":"button","button":0,"x":1,"y":1,"down":true}`)
	send(allow)
	status("display")
	if v.spec.showCursor() || len(input)+len(clipOps)+len(starts) > 0 {
		t.Fatal("view-only operation or unnecessary restart")
	}
	send(key)
	send(`{"t":"button","button":0,"x":1,"y":1,"down":true}`)
	if recv(t, input) != keyboard(0, 30, 8) {
		t.Fatal("missing key down")
	}
	recv(t, input) // move
	recv(t, input) // button down
	// Live bitrate update must NOT restart the encoder.
	send(`{"t":"config","monitor":0,"fps":30,"kbps":9000,"height":1080,"audio":false,"control":true}`)
	status("display")
	if v.spec.targetKbps() != 9000 || len(starts) != 0 || len(input) != 0 {
		t.Fatal("live bitrate update restarted encoder or released inputs")
	}
	send(`{"t":"release"}`)
	recv(t, input)
	recv(t, input)
	// Live ForceKeyFrame must NOT restart the encoder.
	send(`{"t":"idr"}`)
	recv(t, idrs)
	if len(starts) != 0 {
		t.Fatal("live IDR restarted encoder")
	}
	send(set)
	send(get)
	if got := status("clip"); got["clipId"] != float64(23) || got["text"] != "汉字" || recv(t, clipOps) != "clipSet" || recv(t, clipOps) != "clipGet" {
		t.Fatal("explicit clipboard")
	}
	send(`{"t":"clipGet","clipId":24}`)
	if got := status("clip"); got["clipId"] != float64(24) || got["message"] != io.ErrUnexpectedEOF.Error() || recv(t, clipOps) != "clipGet" {
		t.Fatal("unmatched error", got)
	}
	send(`{"t":"clipGet"}`)
	if got := status("clip"); got["text"] != "汉字" || recv(t, clipOps) != "clipGet" {
		t.Fatal("legacy get", got)
	}
	send(key)
	send(`{"t":"release"}`)
	if recv(t, input) != keyboard(0, 30, 8) || recv(t, input) != keyboard(0, 30, 10) {
		t.Fatal("release")
	}
	send(key)
	send(view)
	status("display")
	if recv(t, input) != keyboard(0, 30, 8) || recv(t, input) != keyboard(0, 30, 10) {
		t.Fatal("revocation")
	}
	send(`{"t":"config","monitor":1,"fps":60,"kbps":9000,"height":1080,"audio":true,"control":true}`)
	next := recv(t, starts)
	if v.ctx.Err() == nil || next.spec.width != 1920 || next.spec.fps != 60 || next.spec.kbps != 9000 || next.spec.targetKbps() != 9000 || v.spec.targetKbps() != 4500 {
		t.Fatal("reconfigure")
	}
	send(key)
	send(`{"t":"release"}`)
	if len(input) != 0 {
		t.Fatal("accepted input before new monitor ready")
	}
	if frame(next)["monitor"] != float64(1) {
		t.Fatal("monitor")
	}
	a := recv(t, sounds)
	if !a.enabled {
		t.Fatal("audio not started")
	}
	a.out <- audioEvent{}
	if status("display")["audio"] != true {
		t.Fatal("audio capability")
	}
	a.out <- audioEvent{pcm: make([]byte, pcmBytes)}
	if p := recv(t, out.queue); p.kind != audioKind || len(p.data) != 3840 {
		t.Fatal("PCM")
	}
	a.out <- audioEvent{err: audioError("GetBuffer", 0x88890010)}
	if !strings.Contains(status("error")["message"].(string), "GetBuffer，HRESULT 0x88890010") {
		t.Fatal("missing audio diagnostic")
	}
	send(`{"t":"config","monitor":1,"fps":60,"kbps":9000,"height":1080,"audio":false,"control":true}`)
	probe := recv(t, sounds)
	if probe.enabled || status("display")["audio"] != true {
		t.Fatal("audio capability lost during toggle")
	}
	close(probe.out)
	if status("display")["audio"] != false {
		t.Fatal("failed audio probe not reported")
	}
	stop(io.EOF)
	recv(t, done)
	if next.ctx.Err() == nil {
		t.Fatal("EOF did not cancel video")
	}
}

func TestFramingAndStop(t *testing.T) {
	ctx, stop := context.WithCancelCause(context.Background())
	var buf bytes.Buffer
	if (packet{videoKind, make([]byte, 513), ctx}).writeTo(&buf) != nil || !bytes.Equal(buf.Bytes()[:5], []byte{1, 0, 0, 2, 1}) {
		t.Fatal("binary header")
	}
	if (packet{audioKind, make([]byte, maxPacket+1), ctx}).writeTo(&buf) == nil {
		t.Fatal("oversize packet")
	}
	buf.Reset()
	out := startOutput(ctx, stop, &buf)
	stop(errLocal)
	recv(t, out.done)
	b := buf.Bytes()
	if len(b) < 5 || b[0] != 3 || int(binary.BigEndian.Uint32(b[1:5])) != len(b)-5 || string(b[5:]) != `{"t":"stop"}` {
		t.Fatal("local stop frame")
	}
}

func TestStdin(t *testing.T) {
	ctx, stop := context.WithCancelCause(context.Background())
	ch := make(chan message, 2)
	readCommands(ctx, stop, strings.NewReader("{\"t\":\"text\",\"text\":\"汉字\"}\r\n{\"t\":\"release\"}\n"), ch)
	if *recv(t, ch).Text != "汉字" || recv(t, ch).Type != "release" || context.Cause(ctx) != io.EOF {
		t.Fatal("stdin/EOF")
	}
}

func TestPauseAndDisconnect(t *testing.T) {
	ctx, cancel := context.WithCancelCause(context.Background())
	defer cancel(io.EOF)
	commands := make(chan message, 8)
	out := &output{queue: make(chan packet, 8)}
	starts := make(chan videoSpec, 4)
	released := make(chan bool, 4)
	held := false
	s := session{monitors: []monitor{{Name: "main", Width: 1600, Height: 1200}},
		hold: func() { held = true },
		video: func(ctx context.Context, spec videoSpec, _ bool, _ chan<- videoFrame) {
			starts <- spec
			<-ctx.Done()
			released <- true
		},
	}
	go s.run(ctx, cancel, commands, out)
	cfg := decode(t, `{"t":"config","monitor":0,"control":true,"audio":false,"height":1080,"fps":30,"kbps":4500}`)
	pause := decode(t, `{"t":"pause","paused":true}`)
	resume := decode(t, `{"t":"pause","paused":false}`)
	commands <- pause
	commands <- cfg
	cfg.FPS = 60
	commands <- cfg
	commands <- resume
	if got := recv(t, starts); got.fps != 60 {
		t.Fatal("hidden session encoded stale config")
	}
	commands <- resume
	commands <- pause
	recv(t, released)
	commands <- decode(t, `{"t":"idr"}`)
	commands <- decode(t, `{"t":"disconnect"}`)
	p := recv(t, out.queue)
	if !held || !bytes.Contains(p.data, []byte("disconnectAck")) || len(starts) > 0 {
		t.Fatalf("disconnect or duplicate resume: %s", p.data)
	}
}

func TestBlockedCaptureRequiresSoftwareWorker(t *testing.T) {
	// Native code ignores cancellation. The original worker must tell the
	// service how to restart, not silently close its pipe. The replacement
	// must give up with a visible error rather than request a third worker.
	software := false
	for attempt := range 2 {
		ctx, stop := context.WithCancelCause(context.Background())
		defer stop(io.EOF)
		commands := make(chan message)
		var wire bytes.Buffer
		out := startOutput(ctx, stop, &wire)
		started := make(chan bool, 1)
		unblock := make(chan struct{})
		defer close(unblock)
		s := session{software: software, monitors: []monitor{{Width: 800, Height: 600}},
			video: func(_ context.Context, _ videoSpec, soft bool, _ chan<- videoFrame) {
				started <- soft
				<-unblock
			},
		}
		go s.run(ctx, stop, commands, out)
		commands <- decode(t, `{"t":"config","monitor":0,"control":false,"audio":false,"height":600,"fps":30,"kbps":4500}`)
		if recv(t, started) != (attempt == 1) {
			t.Fatal("wrong initial capture path", attempt)
		}
		select {
		case <-out.done:
		case <-time.After(9 * time.Second):
			t.Fatal("blocked capture did not terminate")
		}
		if attempt == 0 {
			if wire.Len() < 5 || string(wire.Bytes()[5:]) != `{"t":"_retrySoftware"}` {
				t.Fatalf("lost restart reason: %v wire=%q", context.Cause(ctx), wire.Bytes())
			}
			software = true
		} else if !strings.Contains(wire.String(), "桌面采集无响应") || !strings.HasSuffix(wire.String(), `{"t":"stop"}`) {
			t.Fatalf("no terminal error after software timeout: %q", wire.Bytes())
		}
	}
}

func TestCaptureStopsResponding(t *testing.T) {
	ctx, stop := context.WithCancelCause(context.Background())
	defer stop(io.EOF)
	commands := make(chan message)
	out := &output{queue: make(chan packet, 8)}
	input := make(chan nativeInput, 8)
	starts := make(chan bool, 3)
	frames := make(chan videoFrame, 1)
	s := session{monitors: []monitor{{Width: 800, Height: 600}}, in: inputs{send: func(b []nativeInput) int { input <- b[0]; return len(b) }}, forceIDR: func() {}, video: func(c context.Context, spec videoSpec, soft bool, ch chan<- videoFrame) {
		starts <- soft
		for {
			select {
			case f := <-frames:
				ch <- f
			case <-c.Done():
				return
			}
		}
	}}
	go s.run(ctx, stop, commands, out)
	commands <- decode(t, `{"t":"config","monitor":0,"control":true,"audio":false,"height":600,"fps":30,"kbps":4500}`)
	if recv(t, starts) {
		t.Fatal("unexpected initial fallback")
	}
	frame := func() { frames <- videoFrame{"test", []byte{1}}; recv(t, out.queue); recv(t, out.queue) }
	frame()
	key := decode(t, `{"t":"key","code":"KeyA","down":true}`)
	commands <- key
	recv(t, input)
	commands <- decode(t, `{"t":"idr"}`)
	if recv(t, input) != keyboard(0, 30, 10) || !recv(t, starts) {
		t.Fatal("missing key release or encoder recovery")
	}
	commands <- key
	commands <- message{Type: "metrics"}
	if len(input) != 0 {
		t.Fatal("blind input while frozen")
	}
	frame()
	commands <- key
	recv(t, input)
}
