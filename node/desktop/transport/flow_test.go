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
