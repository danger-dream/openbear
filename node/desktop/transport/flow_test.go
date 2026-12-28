package transport

import (
	"bufio"
	"context"
	"encoding/binary"
	"encoding/json"
	"io"
	"net"
	"testing"
	"time"
)

func TestNetworkRecoveryAndPause(t *testing.T) {
	active := Config{FPS: 60, Kbps: 16000}
	bad, good := observeNetwork(0, 3, 1, 59)
	if bad != 0 || good != 0 {
		t.Fatal("single frame cut quality")
	}
	for range 3 {
		bad, good = observeNetwork(bad, good, 6, 40)
	}
	if bad != 3 || good != 0 {
		t.Fatal("ignored sustained load")
	}
	reduced := adaptNetwork(active, active, 60, true)
	if reduced.FPS != 45 || reduced.Kbps != 10666 {
		t.Fatal(reduced)
	}
	for range 2 {
		reduced = adaptNetwork(reduced, active, 52, false)
	}
	if reduced.Kbps != 16000 || reduced.FPS != 52 {
		t.Fatal("ceiling", reduced)
	}
	q := MediaQueue{Packets: make(chan []byte, 1), Request: make(chan struct{}, 1)}
	idr, delta := []byte{1, 0, 0, 1, 0x65}, []byte{1, 0, 0, 1, 0x41}
	q.Offer(idr)
	q.pause(true)
	for range 30 {
		q.Offer(delta)
	}
	if !q.paused.Load() || len(q.Packets) != 0 || q.Dropped.Load() != 0 || len(q.Request) != 0 {
		t.Fatal("pause counted congestion or kept video")
	}
	q.pause(false)
	q.Offer(delta)
	if len(q.Packets) != 0 {
		t.Fatal("resumed before IDR")
	}
	q.Offer(idr)
	if len(q.Packets) != 1 {
		t.Fatal("IDR lost")
	}
}

func TestSplitHandoffControlWhileMediaBlocked(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	box := func(dir string) *Box { return Derive("sample", "nonce", dir) }
	s := &call{ctx: ctx, cancel: cancel, rx: box("in"), tx: box("out"), mediaTx: box("media"), in: make(chan packet, 8)}
	s.route.Store("")
	worker, other := net.Pipe()
	defer worker.Close()
	defer other.Close()
	go io.Copy(io.Discard, other)
	go s.session(&WorkerSession{In: worker, Out: worker})
	tx, rx, media := box("in"), box("out"), box("media")
	ctrl := make(chan []byte, 8)
	blocked := make(chan []byte, 1)
	send := func(via, plain string) {
		p := packet{via: via, body: tx.Seal([]byte(plain)), write: func(b []byte) error { ctrl <- b; return nil }}
		if via == "rtc" {
			p.media = func(b []byte) error { blocked <- b; <-ctx.Done(); return ctx.Err() }
		}
		s.accept(p)
	}
	wait := func(want string) {
		t.Helper()
		select {
		case b := <-ctrl:
			p, e := rx.Open(b)
			var evt struct{ T string }
			if e != nil || json.Unmarshal(p[1:], &evt) != nil || evt.T != want {
				t.Fatal(want, e, string(p))
			}
		case <-time.After(900 * time.Millisecond):
			t.Fatal(want, "stalled")
		}
	}
	send("relay", "start")
	wait("policy")
	send("relay", `{"t":"switch","action":"rtc","code":"01234567890123456789012345678901"}`)
	wait("switchReady")
	send("rtc", `{"t":"resume","code":"01234567890123456789012345678901"}`)
	other.SetWriteDeadline(time.Now().Add(time.Second))
	if _, e := other.Write([]byte{1, 0, 0, 0, 4, 0, 0, 1, 0x65}); e != nil {
		t.Fatal(e)
	}
	select {
	case b := <-blocked:
		if p, e := media.Open(b); e != nil || !KeyFrame(p) {
			t.Fatal(e, p)
		}
	case <-time.After(time.Second):
		t.Fatal("media on control channel")
	}
	send("rtc", `{"t":"ping","time":200}`)
	wait("pong")
}

func TestWorkerBoundary(t *testing.T) {
	for _, how := range []string{"goodbye", "failure", "stop"} {
		t.Run(how, func(t *testing.T) {
			host, app := net.Pipe()
			defer app.Close()
			app.SetDeadline(time.Now().Add(3 * time.Second))
			finished := make(chan struct{})
			ep := peer(t, func(context.Context, bool) (*WorkerSession, bool, error) {
				return &WorkerSession{In: host, Out: host, Finish: func() { close(finished) }}, true, nil
			})
			v := openRelay(t, ep)
			scan := bufio.NewScanner(app)
			command := func(want string) {
				t.Helper()
				var msg struct{ T string }
				if !scan.Scan() || json.Unmarshal(scan.Bytes(), &msg) != nil || msg.T != want {
					t.Fatalf("expected %s got %s %v", want, scan.Text(), scan.Err())
				}
			}
			status := func(text string) {
				h := make([]byte, 5)
				h[0] = 3
				binary.BigEndian.PutUint32(h[1:], uint32(len(text)))
				if _, e := app.Write(append(h, text...)); e != nil {
					t.Fatal(e)
				}
			}
			command("config")
			v.send(Envelope{"t": "pause", "paused": true})
			command("pause")
			v.send(Envelope{"t": "pause", "paused": true})
			v.send(Envelope{"t": "pause", "paused": false})
			command("pause")
			command("idr")
			switch how {
			case "goodbye":
				ep.msg(Envelope{"t": "goodbye"})
			case "stop":
				status(`{"t":"stop"}`)
				go func() {
					for range 8 {
						time.Sleep(10 * time.Millisecond)
						v.send(Envelope{"t": "stopped"})
						select {
						case <-finished:
							return
						default:
						}
					}
				}()
			default:
				ep.Close()
			}
			command("release")
			if how == "failure" {
				command("disconnect")
				select {
				case <-finished:
					t.Fatal("closed without acknowledgement")
				case <-time.After(10 * time.Millisecond):
				}
				status(`{"t":"disconnectAck"}`)
			}
			select {
			case <-finished:
			case <-time.After(250 * time.Millisecond):
				t.Fatal("did not consume ACK or sent disconnect on clean exit")
			}
		})
	}
}

func TestDisplayBoundary(t *testing.T) {
	for _, tagged := range []bool{true, false} {
		t.Run(map[bool]string{true: "split", false: "legacy"}[tagged], func(t *testing.T) {
			ctx, cancel := context.WithTimeout(context.Background(), 4*time.Second)
			defer cancel()
			box := func(dir string) *Box { return Derive("sample", "nonce", dir) }
			s := &call{ctx: ctx, cancel: cancel, rx: box("in"), tx: box("out"), mediaTx: box("media"), in: make(chan packet, 8), end: &endReason{}}
			s.route.Store("")
			worker, app := net.Pipe()
			defer worker.Close()
			defer app.Close()
			app.SetDeadline(time.Now().Add(3 * time.Second))
			go s.session(&WorkerSession{In: worker, Out: worker})
			tx, rx, media := box("in"), box("out"), box("media")
			ctrl, frames := make(chan []byte, 8), make(chan []byte, 8)
			s.accept(packet{via: "rtc", body: tx.Seal([]byte("start")), write: func(p []byte) error { ctrl <- p; return nil }, media: func(p []byte) error { frames <- p; return nil }})
			read := func(ch chan []byte, b *Box) []byte {
				t.Helper()
				select {
				case enc := <-ch:
					p, err := b.Open(enc)
					if err != nil {
						t.Fatal(err)
					}
					return p
				case <-ctx.Done():
					t.Fatal("missing packet")
					return nil
				}
			}
			read(ctrl, rx) // policy
			s.accept(packet{via: "rtc", body: tx.Seal(JSONBytes(Envelope{"t": "config", "displayIds": tagged}))})
			if !bufio.NewScanner(app).Scan() {
				t.Fatal("missing config")
			}
			for i, msg := range []string{`{"t":"display","monitor":0}`, `{"t":"display","monitor":1}`, `{"t":"display","monitor":1,"audio":true}`, `{"t":"displayProgress"}`, `{"t":"display","monitor":1}`} {
				h := binary.BigEndian.AppendUint32([]byte{3}, uint32(len(msg)))
				if _, err := app.Write(append(h, msg...)); err != nil {
					t.Fatal(err)
				}
				var status struct {
					T         string
					DisplayID uint32
				}
				if json.Unmarshal(read(ctrl, rx)[1:], &status) != nil {
					t.Fatal("invalid display")
				}
				if status.T == "displayProgress" {
					continue
				}
				if _, err := app.Write([]byte{1, 0, 0, 0, 4, 0, 0, 1, 0x65}); err != nil {
					t.Fatal(err)
				}
				p := read(frames, media)
				if !tagged {
					if len(p) != 5 || p[0] != 1 || !KeyFrame(p) || status.DisplayID != 0 {
						t.Fatal("changed legacy video", p)
					}
					continue
				}
				want := []uint32{1, 2, 2, 0, 3}[i]
				if status.DisplayID != want || len(p) != 9 || p[0] != 6 || binary.BigEndian.Uint32(p[1:]) != want || !KeyFrame(p[5:]) {
					t.Fatalf("want display %d, status=%+v video=%v", want, status, p)
				}
			}
		})
	}
}

func TestOnlyRemainingDisplaySurvivesAdaptation(t *testing.T) {
	host, app := net.Pipe()
	defer app.Close()
	app.SetDeadline(time.Now().Add(6 * time.Second))
	ep := peer(t, func(context.Context, bool) (*WorkerSession, bool, error) {
		return &WorkerSession{In: host, Out: host}, true, nil
	})
	v := openRelay(t, ep)
	defer ep.Close()
	scan := bufio.NewScanner(app)
	config := func() Config {
		t.Helper()
		for scan.Scan() {
			var c Config
			if json.Unmarshal(scan.Bytes(), &c) == nil && c.T == "config" {
				return c
			}
		}
		t.Fatal("no config", scan.Err())
		return Config{}
	}
	config()
	v.send(Envelope{"t": "config", "monitor": 1, "fps": 30, "height": 1080, "kbps": 4500, "control": true})
	if config().Monitor != 1 {
		t.Fatal("did not switch")
	}
	msg := []byte(`{"t":"display","monitor":0,"monitors":[{"name":"only"}]}`)
	if _, err := app.Write(append(binary.BigEndian.AppendUint32([]byte{3}, uint32(len(msg))), msg...)); err != nil {
		t.Fatal(err)
	}
	for range 5 {
		v.send(Envelope{"t": "feedback", "queue": 5})
	}
	if c := config(); c.Monitor != 0 || c.Kbps >= 4500 || !c.Control || c.Height != 1080 {
		t.Fatalf("adaptation after recovery: %+v", c)
	}
}

func TestRetryLostReplacementFrame(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	box := func(dir string) *Box { return Derive("sample", "nonce", dir) }
	s := &call{ctx: ctx, cancel: cancel, rx: box("in"), tx: box("out"), mediaTx: box("media"), in: make(chan packet, 8)}
	s.route.Store("")
	worker, other := net.Pipe()
	defer worker.Close()
	defer other.Close()
	requests := make(chan struct{}, 8)
	sent := make(chan struct{}, 16)
	resume := make(chan struct{})
	go func() {
		scan := bufio.NewScanner(other)
		for scan.Scan() {
			if scan.Text() == `{"t":"idr"}` {
				requests <- struct{}{}
			}
		}
	}()
	go s.session(&WorkerSession{In: worker, Out: worker})
	s.accept(packet{via: "lan", body: box("in").Seal([]byte("start")), write: func([]byte) error { return nil }, media: func([]byte) error {
		sent <- struct{}{}
		select {
		case <-resume:
			return nil
		case <-ctx.Done():
			return ctx.Err()
		}
	}})
	wait := func(ch chan struct{}, what string) {
		t.Helper()
		select {
		case <-ch:
		case <-time.After(2400 * time.Millisecond):
			t.Fatal(what)
		}
	}
	frame := func(kind byte) {
		t.Helper()
		other.SetWriteDeadline(time.Now().Add(time.Second))
		if _, e := other.Write([]byte{1, 0, 0, 0, 4, 0, 0, 1, kind}); e != nil {
			t.Fatal(e)
		}
	}
	frame(0x65)
	wait(sent, "first frame")
	for range 7 {
		frame(0x41)
	}
	wait(requests, "missing initial request")
	frame(0x65)
	frame(0x41) // ensure the second overflow is processed before unblocking the writer
	close(resume)
	for range 6 {
		wait(sent, "queue did not drain")
	}
	wait(requests, "no retry after the replacement keyframe was dropped")
	frame(0x65)
	frame(0x41)
	wait(sent, "replacement")
	wait(sent, "delta")
}
