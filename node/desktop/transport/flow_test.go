package transport

import (
	"bufio"
	"bytes"
	"context"
	"encoding/binary"
	"encoding/json"
	"io"
	"net"
	"strings"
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
	reduced := adaptNetwork(active, active, 60, true, false)
	if reduced.FPS != 60 || reduced.Kbps != 10666 {
		t.Fatal(reduced)
	}
	reduced = adaptNetwork(reduced, active, 60, true, false)
	if held := adaptNetwork(reduced, active, 60, true, true); held.FPS != 60 || held.Kbps >= reduced.Kbps {
		t.Fatal("changed capture rate mid-drag", held)
	}
	reduced = adaptNetwork(reduced, active, 60, true, false)
	if reduced.FPS != 45 {
		t.Fatal("sustained congestion never cut fps", reduced)
	}
	for range 6 {
		reduced = adaptNetwork(reduced, active, 52, false, true)
	}
	if reduced.FPS != 45 {
		t.Fatal("restarted capture on recovery mid-drag")
	}
	reduced = adaptNetwork(reduced, active, 52, false, false)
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
	firstRequest := time.Now()
	frame(0x65)
	frame(0x41) // ensure the second overflow is processed before unblocking the writer
	close(resume)
	for range 6 {
		wait(sent, "queue did not drain")
	}
	wait(requests, "no retry after the replacement keyframe was dropped")
	if delay := time.Since(firstRequest); delay < 300*time.Millisecond || delay > 800*time.Millisecond {
		t.Fatalf("expected retry at the end of the keyframe cooldown, got %v", delay)
	}
	frame(0x65)
	frame(0x41)
	wait(sent, "replacement")
	wait(sent, "delta")
}

func TestRelayCreditAndFreshKey(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	box := func(dir string) *Box { return Derive("sample", "nonce", dir) }
	s := &call{ctx: ctx, cancel: cancel, rx: box("in"), tx: box("out"), in: make(chan packet, 8)}
	s.route.Store("")
	worker, other := net.Pipe()
	defer worker.Close()
	defer other.Close()
	other.SetDeadline(time.Now().Add(4 * time.Second))
	go s.session(&WorkerSession{In: worker, Out: worker})
	out := make(chan []byte, 32)
	tx, rx := box("in"), box("out")
	send := func(p string) {
		s.accept(packet{via: "relay", body: tx.Seal([]byte(p)), write: func(b []byte) error {
			select {
			case out <- b:
				return nil
			case <-ctx.Done():
				return ctx.Err()
			}
		}})
	}
	read := func() []byte {
		t.Helper()
		select {
		case data := <-out:
			p, err := rx.Open(data)
			if err != nil {
				t.Fatal(err)
			}
			return p
		case <-time.After(time.Second):
			t.Fatal("relay stalled")
			return nil
		}
	}
	send("start")
	policy := read()
	if !bytes.Contains(policy, []byte(`"relayAck":true`)) {
		t.Fatal("missing flow control capability")
	}
	send(`{"t":"relayAck","received":0}`)
	send(`{"t":"config","kbps":4500,"fps":30,"height":1080}`)
	scan := bufio.NewScanner(other)
	if !scan.Scan() || !strings.Contains(scan.Text(), "config") {
		t.Fatal("missing config")
	}
	go io.Copy(io.Discard, other)
	frame := func(n int, nal, id byte) {
		raw := make([]byte, n)
		copy(raw, []byte{0, 0, 1, nal, id})
		if _, err := other.Write(append(binary.BigEndian.AppendUint32([]byte{1}, uint32(n)), raw...)); err != nil {
			t.Fatal(err)
		}
	}
	frame(300000, 0x65, 1)
	if len(read()) != 300001 {
		t.Fatal("oversized first keyframe blocked")
	}
	for i := 0; i < 8; i++ {
		frame(12, 0x41, byte(i+2))
	}
	frame(12, 0x65, 10)
	frame(12, 0x41, 11)
	send(`{"t":"relayAck","received":9999999}`)
	send(`{"t":"ping","time":12}`)
	if p := read(); p[0] != 3 || !bytes.Contains(p, []byte("pong")) {
		t.Fatalf("stale frame or blocked control: %d", p[0])
	}
	send(`{"t":"relayAck","received":300001}`)
	for _, id := range []byte{10, 11} {
		if p := read(); len(p) != 13 || p[5] != id {
			t.Fatalf("wanted fresh frame %d, got %v", id, p)
		}
	}
}

func TestHeldInputsSurviveFeedbackButExpireWithoutViewer(t *testing.T) {
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	box := func(dir string) *Box { return Derive("sample", "nonce", dir) }
	s := &call{ctx: ctx, cancel: cancel, control: true, rx: box("in"), tx: box("out"), in: make(chan packet, 16)}
	s.route.Store("")
	worker, other := net.Pipe()
	defer worker.Close()
	defer other.Close()
	other.SetReadDeadline(time.Now().Add(11 * time.Second))
	go s.session(&WorkerSession{In: worker, Out: worker})
	tx := box("in")
	send := func(p string) {
		s.accept(packet{via: "relay", body: tx.Seal([]byte(p)), write: func([]byte) error { return nil }})
	}
	send("start")
	send(`{"t":"config","monitor":0,"control":true,"fps":30,"kbps":4500,"height":1080}`)
	send(`{"t":"key","code":"ControlLeft","down":true}`)
	send(`{"t":"button","button":0,"down":true,"x":0.4,"y":0.5}`)
	for range 5 {
		send(`{"t":"feedback","queue":5}`)
	}
	scan := bufio.NewScanner(other)
	var ping time.Time
	adapted := false
	for scan.Scan() {
		var m Config
		if json.Unmarshal(scan.Bytes(), &m) != nil {
			t.Fatal(scan.Text())
		}
		switch m.T {
		case "config":
			if m.FPS != 30 {
				t.Fatal("changed FPS while dragging", m)
			}
			if m.Kbps < 4500 {
				adapted = true
			}
		case "metrics":
			if !adapted {
				send(`{"t":"ping"}`)
			} else if ping.IsZero() {
				send(`{"t":"key","code":"ControlLeft","down":false}`)
				send(`{"t":"ping"}`)
				ping = time.Now()
			}
		case "release":
			elapsed := time.Since(ping)
			if !adapted || ping.IsZero() || elapsed < inputSilence-100*time.Millisecond || elapsed > inputSilence+time.Second || ctx.Err() != nil {
				t.Fatalf("wrong release after %s (adapted=%v)", elapsed, adapted)
			}
			send(`{"t":"key","code":"KeyA","down":true}`)
			for scan.Scan() {
				if strings.Contains(scan.Text(), "KeyA") {
					return
				}
			}
		}
	}
	t.Fatal("no standalone release or lost connection", scan.Err())
}

func TestAssistantStillStartingIsRetryable(t *testing.T) {
	ep := peer(t, func(context.Context, bool) (*WorkerSession, bool, error) { return nil, false, ErrAgentStarting })
	if err := ep.msg(Envelope{"t": "open", "origin": "https://desk.test", "control": false}); err != nil {
		t.Fatal(err)
	}
	k, p, err := ep.read(time.Second, 4096)
	if err != nil || k != 1 || !bytes.Contains(p, []byte(`"code":"recovering"`)) {
		t.Fatal(string(p), err)
	}
}

func TestRelayStartupRate(t *testing.T) {
	w := relayWindow{}
	w.acknowledge(0, 0, 35)
	w.resize(4500, 437)
	if got := w.limit.Load(); got != 4500*(35+80)/8 {
		t.Fatal("queue delay inflated credit", got)
	}
	for _, tc := range []struct {
		bytes, lost uint64
		want        int
	}{
		{15000, 0, 4500}, {30000, 1, 4500}, {250000, 8, 1800}, {0, 15, 4500}, {10000, 8, 700},
	} {
		w.acknowledge(w.sent.Add(tc.bytes), 4500, 400)
		if got := w.target(4500, tc.lost, 6); got != tc.want {
			t.Fatal(tc, got)
		}
	}
}

func TestViewerAndOneShotDoNotReleaseEachOthersKeys(t *testing.T) {
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	host := NewHost(ServeOptions{})
	box := func(dir string) *Box { return Derive("sample", "nonce", dir) }
	s := &call{slot: host.active, ctx: ctx, cancel: cancel, control: true, rx: box("in"), tx: box("out"), in: make(chan packet, 16)}
	s.route.Store("")
	worker, app := net.Pipe()
	defer worker.Close()
	defer app.Close()
	app.SetReadDeadline(time.Now().Add(6 * time.Second))
	finished := make(chan struct{})
	go func() {
		defer close(finished)
		s.session(&WorkerSession{In: worker, Out: worker})
	}()
	tx := box("in")
	send := func(p string) {
		s.accept(packet{via: "relay", body: tx.Seal([]byte(p)), write: func([]byte) error { return nil }})
	}
	scan := bufio.NewScanner(app)
	expect := func(want string) {
		t.Helper()
		for scan.Scan() {
			var m struct {
				T string `json:"t"`
			}
			if err := json.Unmarshal(scan.Bytes(), &m); err != nil {
				t.Fatal(err)
			}
			if m.T == "metrics" {
				continue
			}
			if m.T != want {
				t.Fatalf("got %s want %s", scan.Text(), want)
			}
			return
		}
		t.Fatal("worker closed", scan.Err())
	}
	send("start")
	send(`{"t":"config","monitor":0,"control":true,"fps":30,"kbps":4500,"height":1080}`)
	expect("config")
	send(`{"t":"key","code":"ControlLeft","down":true}`)
	expect("key")
	waiting := make(chan func(), 1)
	wait, cancelWait := context.WithTimeout(ctx, 4*time.Second)
	defer cancelWait()
	go func() { release, _ := host.WaitInput(wait, false, nil); waiting <- release }()
	send(`{"t":"button","button":0,"down":true,"x":0.4,"y":0.5}`)
	expect("button")
	send(`{"t":"key","code":"ControlLeft","down":false}`)
	expect("key")
	select {
	case early := <-waiting:
		if early != nil {
			early()
		}
		t.Error("tool did not wait for viewer drag")
	case <-time.After(20 * time.Millisecond):
		send(`{"t":"button","button":0,"down":false,"x":0.4,"y":0.5}`)
		expect("button")
		if done := <-waiting; done == nil {
			t.Fatal("tool did not automatically resume")
		} else {
			done()
		}
	}
	send(`{"t":"key","code":"ShiftLeft","down":true}`)
	expect("key")
	go func() { release, _ := host.WaitInput(wait, false, nil); waiting <- release }()
	send(`{"t":"release"}`)
	expect("release")
	if done := <-waiting; done == nil {
		t.Fatal("all-up did not resume tool")
	} else {
		done()
	}
	send(`{"t":"clipGet"}`)
	expect("clipGet")
	claim := func() func() {
		done, err := host.WaitInput(wait, false, nil)
		if err != nil {
			t.Fatal(err)
		}
		return done
	}
	done := claim()
	send(`{"t":"key","code":"ControlLeft","down":true}`)
	send(`{"t":"key","code":"KeyC","down":true}`)
	send(`{"t":"key","code":"KeyC","down":false}`)
	send(`{"t":"key","code":"ControlLeft","down":false}`)
	send(`{"t":"button","button":0,"down":true,"x":0.4,"y":0.5}`)
	send(`{"t":"move","x":0.5,"y":0.5}`)
	send(`{"t":"button","button":0,"down":false,"x":0.5,"y":0.5}`)
	send(`{"t":"wheel","dy":1}`)
	send(`{"t":"text","text":"bear"}`)
	send(`{"t":"idr"}`) // media control must not queue behind input
	expect("idr")
	done()
	for _, key := range []string{"ControlLeft", "KeyC", "KeyC", "ControlLeft"} {
		expect("key")
		if !strings.Contains(scan.Text(), key) {
			t.Fatal("reordered chord", scan.Text())
		}
	}
	for _, want := range []string{"button", "move", "button", "wheel", "text"} {
		expect(want)
	}
	for _, reset := range []string{`{"t":"release"}`, `{"t":"pause","paused":true}`, `{"t":"config","control":false}`, `{"t":"config","control":true,"monitor":1}`} {
		done = claim()
		send(`{"t":"key","code":"ControlLeft","down":true}`)
		send(`{"t":"text","text":"must not arrive"}`)
		send(reset)
		switch {
		case strings.Contains(reset, "pause"):
			expect("pause")
			send(`{"t":"pause","paused":false}`)
			expect("pause")
			expect("idr")
		case strings.Contains(reset, "config"):
			expect("release")
			expect("config")
			send(`{"t":"config","control":true,"monitor":0}`)
			if strings.Contains(reset, "monitor") {
				expect("release")
			}
			expect("config")
		default:
			expect("release")
		}
		done()
		send(`{"t":"clipGet"}`)
		expect("clipGet")
	}
	done = claim()
	send(`{"t":"key","code":"KeyB","down":true}`)
	send(`{"t":"clipGet"}`)
	expect("clipGet")
	cancel()
	expect("release")
	select {
	case <-time.After(time.Second):
		t.Fatal("session blocked on tool")
	case <-finished:
	}
	done()
	ready, stop := context.WithTimeout(t.Context(), time.Second)
	defer stop()
	if release, err := host.WaitInput(ready, false, nil); err == nil {
		release()
	} else {
		t.Fatal("input held after disconnect", err)
	}
}
