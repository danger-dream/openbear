package transport

import (
	"bufio"
	"context"
	"encoding/binary"
	"encoding/json"
	"io"
	"net"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// fakeWorker sends H.264-like frames at the rate its config asks for, a key
// frame six times as large every two seconds.
func fakeWorker(ctx context.Context) *WorkerSession {
	inR, inW := io.Pipe()
	outR, outW := io.Pipe()
	var kbps, fps atomic.Int64
	kbps.Store(4500)
	fps.Store(30)
	go func() {
		sc := bufio.NewScanner(inR)
		sc.Buffer(make([]byte, 1<<20), 1<<20)
		for sc.Scan() {
			var c struct {
				T         string
				Kbps, FPS int64
			}
			if json.Unmarshal(sc.Bytes(), &c) == nil && c.T == "config" && c.FPS > 0 {
				kbps.Store(c.Kbps)
				fps.Store(c.FPS)
			}
		}
	}()
	go func() {
		defer outW.Close()
		for n := 0; ctx.Err() == nil; n++ {
			f := fps.Load()
			size, nal := int(kbps.Load()*1000/8/f), byte(0x41)
			if n%int(2*f) == 0 {
				size, nal = size*6, 0x65
			}
			p := make([]byte, 5+size)
			p[0] = 1
			binary.BigEndian.PutUint32(p[1:], uint32(size))
			copy(p[5:], []byte{0, 0, 0, 1, nal})
			if _, err := outW.Write(p); err != nil {
				return
			}
			time.Sleep(time.Second / time.Duration(f))
		}
	}()
	return &WorkerSession{In: inW, Out: outR, Finish: func() { inR.Close(); outR.Close() }}
}

// relayViewer is the controller and a viewer on the relay: it starts the
// session, pings as both do, and reads through 512 KiB of buffering (the
// controller's sink and the tunnel's window) that it drains unless paused.
type relayViewer struct {
	ep     *endpoint
	tx, rx *Box
	media  atomic.Int64
	errors chan string
	ended  chan struct{}
	mu     sync.Mutex
	paused bool
}

func openRelay(t *testing.T, ep *endpoint) *relayViewer {
	t.Helper()
	ep.SetDeadline(time.Time{})
	ep.msg(Envelope{"t": "open", "origin": "https://x.test", "control": true})
	k, p, err := ep.read(5*time.Second, 1<<20)
	var hello struct{ T, Ticket, Nonce string }
	if err != nil || k != 1 || json.Unmarshal(p, &hello) != nil || hello.T != "hello" {
		t.Fatal("no hello", err, string(p))
	}
	v := &relayViewer{ep: ep, tx: Derive(hello.Ticket, hello.Nonce, "in"), rx: Derive(hello.Ticket, hello.Nonce, "out"),
		errors: make(chan string, 4), ended: make(chan struct{})}
	ep.send(2, v.tx.Seal([]byte("start")))
	v.send(Envelope{"t": "config", "fps": 30, "kbps": 4500, "height": 1080, "control": true})
	frames := make(chan []byte, 64)
	var queued atomic.Int64
	go func() {
		defer close(frames)
		for {
			k, p, err := ep.read(time.Hour, MaxPacketSize+64)
			if err != nil {
				return
			}
			for queued.Load() > 512<<10 {
				time.Sleep(time.Millisecond)
			}
			if k == 2 {
				queued.Add(int64(len(p)))
				frames <- p
			}
		}
	}()
	go func() {
		defer close(v.ended)
		for p := range frames {
			for v.isPaused() {
				time.Sleep(10 * time.Millisecond)
			}
			queued.Add(-int64(len(p)))
			d, err := v.rx.Open(p)
			if err != nil {
				return
			}
			if d[0] == 1 {
				v.media.Add(int64(len(d)))
			} else if d[0] == 3 {
				var m struct{ T, Code string }
				if json.Unmarshal(d[1:], &m) == nil && m.T == "error" {
					v.errors <- m.Code
				}
			}
		}
	}()
	go func() {
		ping, ctl := time.NewTicker(1500*time.Millisecond), time.NewTicker(3*time.Second)
		defer ping.Stop()
		defer ctl.Stop()
		for {
			select {
			case <-v.ended:
				return
			case <-ping.C:
				v.send(Envelope{"t": "ping", "time": time.Now().UnixMilli(), "rtt": 0})
			case <-ctl.C:
				ep.msg(Envelope{"t": "ping"})
			}
		}
	}()
	return v
}

func (v *relayViewer) send(m Envelope) { v.ep.send(2, v.tx.Seal(JSONBytes(m))) }

func (v *relayViewer) pause(on bool) {
	v.mu.Lock()
	v.paused = on
	v.mu.Unlock()
}

func (v *relayViewer) isPaused() bool {
	v.mu.Lock()
	defer v.mu.Unlock()
	return v.paused
}

// mediaWithin: media arrives within d.
func (v *relayViewer) mediaWithin(d time.Duration) bool {
	from := v.media.Load()
	for end := time.Now().Add(d); time.Now().Before(end); time.Sleep(50 * time.Millisecond) {
		if v.media.Load() > from {
			return true
		}
	}
	return false
}

func workerOptions() ServeOptions {
	return ServeOptions{OpenSession: func(ctx context.Context, control bool) (*WorkerSession, bool, error) {
		return fakeWorker(ctx), true, nil
	}}
}

// A viewer's link that stalls for longer than a send takes, as cross-border
// lines do for seconds at a time, holds the relayed session: media resumes
// where the link does.
func TestRelaySurvivesAStalledViewer(t *testing.T) {
	v := openRelay(t, peerWithOptions(t, workerOptions()))
	if !v.mediaWithin(3 * time.Second) {
		t.Fatal("no media")
	}
	v.pause(true)
	time.Sleep(6 * time.Second)
	v.pause(false)
	// What was buffered before the stall drains first.
	time.Sleep(2 * time.Second)
	select {
	case <-v.ended:
		t.Fatal("the session ended in the stall")
	default:
	}
	if !v.mediaWithin(3 * time.Second) {
		t.Fatal("no media after the stall")
	}
}

// A newer session takes the device over: the older one's viewer is told and
// its session ends, the newer one gets its hello.
func TestNewerSessionTakesOver(t *testing.T) {
	active := &slot{}
	open := func() *endpoint {
		a, b := net.Pipe()
		ctx, cancel := context.WithCancel(context.Background())
		go serveClient(ctx, a, workerOptions(), active)
		t.Cleanup(func() { cancel(); b.Close() })
		b.SetDeadline(time.Now().Add(4 * time.Second))
		banner := make([]byte, len(signature))
		if _, err := io.ReadFull(b, banner); err != nil {
			t.Fatal(err)
		}
		return &endpoint{Conn: b}
	}
	first := openRelay(t, open())
	if !first.mediaWithin(3 * time.Second) {
		t.Fatal("no media")
	}
	second := openRelay(t, open())
	select {
	case code := <-first.errors:
		if code != "replaced" {
			t.Fatalf("the older viewer was told %q", code)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("the older viewer was not told")
	}
	select {
	case <-first.ended:
	case <-time.After(3 * time.Second):
		t.Fatal("the older session did not end")
	}
	if !second.mediaWithin(3*time.Second) || !active.busy() {
		t.Fatal("the newer session does not run")
	}
}
