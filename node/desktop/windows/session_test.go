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
	bitrates := make(chan int, 8)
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
			if m.Type == "clipSet" {
				clip = *m.Text
			}
			return clip, nil
		},
		video: func(c context.Context, spec videoSpec, soft bool, out chan<- videoFrame) {
			starts <- stream{c, spec, soft, out}
		},
		forceIDR:   func() { idrs <- struct{}{} },
		setBitrate: func(kbps int) { bitrates <- kbps },
		audio:      func(_ context.Context, enabled bool, out chan<- audioEvent) { sounds <- sound{enabled, out} },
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
	const get = `{"t":"clipGet"}`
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
	// Live bitrate update must NOT restart the encoder.
	send(`{"t":"config","monitor":0,"fps":30,"kbps":9000,"height":1080,"audio":false,"control":true}`)
	status("display")
	if recv(t, bitrates) != 9000 || len(starts) != 0 {
		t.Fatal("live bitrate update restarted encoder")
	}
	// Live ForceKeyFrame must NOT restart the encoder.
	send(`{"t":"idr"}`)
	recv(t, idrs)
	if len(starts) != 0 {
		t.Fatal("live IDR restarted encoder")
	}
	send(set)
	send(get)
	if status("clip")["text"] != "汉字" || recv(t, clipOps) != "clipSet" || recv(t, clipOps) != "clipGet" {
		t.Fatal("explicit clipboard")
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
	if v.ctx.Err() == nil || next.spec.width != 1920 || next.spec.fps != 60 || next.spec.kbps != 9000 {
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
