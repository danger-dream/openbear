package transport

import (
	"bufio"
	"context"
	"encoding/json"
	"io"
	"net"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func peerWithOptions(t *testing.T, opts ServeOptions) *endpoint {
	t.Helper()
	a, b := net.Pipe()
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() {
		defer close(done)
		serveClient(ctx, a, opts, &slot{})
	}()
	t.Cleanup(func() {
		cancel()
		b.Close()
		select {
		case <-done:
		case <-time.After(3 * time.Second):
			t.Error("session did not shut down")
		}
	})
	b.SetDeadline(time.Now().Add(4 * time.Second))
	banner := make([]byte, len(signature))
	if _, err := io.ReadFull(b, banner); err != nil || string(banner) != signature {
		t.Fatal("invalid greeting", err)
	}
	return &endpoint{Conn: b}
}

func peer(t *testing.T, approve Approve) *endpoint {
	return peerWithOptions(t, ServeOptions{OpenSession: approve})
}

func TestProbeStatusAndDenial(t *testing.T) {
	called := make(chan bool, 1)
	opts := ServeOptions{
		OpenSession: func(ctx context.Context, control bool) (*WorkerSession, bool, error) {
			called <- control
			return nil, false, nil
		},
		Status: func(ctx context.Context) StatusReport {
			return StatusReport{
				State:     "ready",
				Installed: true,
				Running:   true,
				Ready:     true,
				Version:   "1.0.0-test",
			}
		},
	}
	statusPeer := peerWithOptions(t, opts)
	statusPeer.msg(Envelope{"t": "status"})
	k, p, err := statusPeer.read(time.Second, 2048)
	if err != nil || k != 1 || !strings.Contains(string(p), `"1.0.0-test"`) || !strings.Contains(string(p), `"ready":true`) {
		t.Fatal("status probe failed", err, string(p))
	}
	statusPeer.Close()

	probe := peerWithOptions(t, opts)
	probe.Close()
	bad := peerWithOptions(t, opts)
	bad.msg(Envelope{"t": "open", "origin": "http://example.invalid"})
	if _, _, err := bad.read(time.Second, 1024); err == nil {
		t.Fatal("insecure origin")
	}
	client := peerWithOptions(t, opts)
	client.msg(Envelope{"t": "open", "origin": "https://example.invalid", "control": true})
	k, p, err = client.read(time.Second, 1024)
	if err != nil || k != 1 || !strings.Contains(string(p), `"denied"`) || !<-called {
		t.Fatal("denial not reported", err)
	}
}

func TestSessionCapabilitiesSASAndSessionAction(t *testing.T) {
	for _, allow := range []bool{false, true} {
		t.Run(map[bool]string{true: "control", false: "view"}[allow], func(t *testing.T) {
			host, worker := net.Pipe()
			defer host.Close()
			host.SetDeadline(time.Now().Add(4 * time.Second))
			finish := make(chan struct{})
			var sasCount atomic.Int32
			var lastAction atomic.Value
			var lastState atomic.Value

			client := peerWithOptions(t, ServeOptions{
				OpenSession: func(ctx context.Context, control bool) (*WorkerSession, bool, error) {
					// Regression: ctx passed to OpenSession must remain alive for the whole session,
					// not be cancelled as soon as OpenSession returns.
					go func() {
						<-ctx.Done()
						worker.Close()
					}()
					return &WorkerSession{In: worker, Out: worker, Finish: func() { close(finish) }}, allow, nil
				},
				Capabilities: func() Envelope {
					return Envelope{"sas": true, "sessions": true}
				},
				OnSAS: func(ctx context.Context) error {
					sasCount.Add(1)
					return nil
				},
				OnSessionAction: func(ctx context.Context, action string, sessionID int) error {
					lastAction.Store(action)
					return nil
				},
				OnStateChange: func(state, detail string) {
					lastState.Store(state)
				},
			})
			client.msg(Envelope{"t": "open", "origin": "https://example.invalid", "control": true})
			var hello struct{ T, Nonce, Ticket string }
			k, p, err := client.read(time.Second, 2048)
			if k != 1 || err != nil || json.Unmarshal(p, &hello) != nil || hello.T != "hello" || len(hello.Nonce) != 43 || len(hello.Ticket) != 43 {
				t.Fatal("missing pairing", err)
			}
			tx, rx := Derive(hello.Ticket, hello.Nonce, "in"), Derive(hello.Ticket, hello.Nonce, "out")
			send := func(msg string) {
				t.Helper()
				if err := client.send(2, tx.Seal([]byte(msg))); err != nil {
					t.Fatal(err)
				}
			}
			send("start")
			k, p, err = client.read(time.Second, 2048)
			d, authErr := rx.Open(p)
			var pol struct {
				T        string
				Control  bool
				SAS      bool
				Sessions bool
			}
			if err != nil || authErr != nil || k != 2 || len(d) < 2 || d[0] != 3 || json.Unmarshal(d[1:], &pol) != nil ||
				pol.T != "policy" || pol.Control != allow || !pol.SAS || !pol.Sessions {
				t.Fatal("policy", err, authErr, string(d))
			}
			if _, err := rx.Open(p); err == nil {
				t.Fatal("replay accepted")
			}
			send(`{"t":"config","control":true,"fps":120,"kbps":0}`)
			scan := bufio.NewScanner(host)
			var cfg Config
			if !scan.Scan() || json.Unmarshal(scan.Bytes(), &cfg) != nil || cfg.Control != allow || cfg.FPS != 60 || cfg.Kbps != 250 {
				t.Fatal("config", scan.Text(), scan.Err())
			}
			if cfg.Metrics[1] != "主控中继" || cfg.Metrics[0] != "00:00:00" {
				t.Fatal(cfg.Metrics)
			}
			for _, want := range []Config{{FPS: 15, Kbps: 2000, Height: 720}, {FPS: 60, Kbps: 16000, Height: 2160}} {
				send(`{"t":"feedback","queue":5}`)
				want.T, want.Control = "config", true
				send(string(JSONBytes(want)))
				if !scan.Scan() || json.Unmarshal(scan.Bytes(), &cfg) != nil || cfg.FPS != want.FPS ||
					cfg.Kbps != want.Kbps || cfg.Height != want.Height || cfg.Control != allow {
					t.Fatalf("quality change did not reach worker: want %+v, got %s", want, scan.Text())
				}
			}
			send(`{"t":"metrics","metrics":["spoof"]}`)
			send(`{"t":"unsupported"}`)
			send(`{"t":"sas"}`)
			send(`{"t":"sessionAction","action":"attach","sessionId":2}`)
			send(`{"t":"text","text":"中文"}`)
			send(`{"t":"clipGet"}`)
			send(`{"t":"release"}`)
			if allow {
				for _, want := range []string{"中文", "clipGet"} {
					if !scan.Scan() || !strings.Contains(scan.Text(), want) {
						t.Fatal(scan.Text(), scan.Err())
					}
				}
			}
			if !scan.Scan() || scan.Text() != `{"t":"release"}` {
				t.Fatal("unauthorized event", scan.Text(), scan.Err())
			}
			if allow {
				if sasCount.Load() != 1 || lastAction.Load() != "attach" {
					t.Fatalf("expected sas=1 action=attach, got sas=%d action=%v", sasCount.Load(), lastAction.Load())
				}
			} else {
				if sasCount.Load() != 0 || lastAction.Load() != nil {
					t.Fatalf("view-only allowed sas/sessionAction")
				}
			}
			client.Close()
			select {
			case <-finish:
			case <-time.After(2 * time.Second):
				t.Fatal("orphaned desktop")
			}
		})
	}
}

func TestCongestionRecovery(t *testing.T) {
	q := MediaQueue{Packets: make(chan []byte, 1), Request: make(chan struct{}, 1)}
	key, delta := []byte{1, 0, 0, 1, 0x65}, []byte{1, 0, 0, 1, 0x41}
	q.Offer(key)
	q.Offer(delta)
	<-q.Packets
	q.Offer(delta)
	q.Offer(key)
	if len(q.Request) != 1 || q.Dropped.Load() != 2 || len(q.Packets) != 1 || !KeyFrame(<-q.Packets) {
		t.Fatal("broken inter-frame sequence")
	}
	b := FrameBudget{Ceiling: 60}
	if b.Observe(Config{FPS: 60}, 30, 30) || !b.Observe(Config{FPS: 60}, 30, 30) || b.Ceiling != 45 {
		t.Fatal("budget did not adapt")
	}
}

func TestLiveMetrics(t *testing.T) {
	if got := metrics(3723*time.Second, "mesh", 30, 4580, 8, true); got != (Metrics{"01:02:03", "组网直连", "30 fps", "4.6 Mbps", "8 ms"}) {
		t.Fatal(got)
	}
	if got := metrics(time.Second, "rtc", 0, 304, -1, true); got[1] != "WebRTC" || got[3] != "304 Kbps" || got[4] != "- ms" {
		t.Fatal(got)
	}
}

func TestAFrontAsksNoSTUNServer(t *testing.T) {
	mesh := []string{"stun:198.51.100.11:51999"}
	if got := iceServers(mesh, false); len(got) != 1 || strings.Join(got[0].URLs, ",") != mesh[0] {
		t.Fatalf("the controller's: %v", got)
	}
	if got := iceServers(nil, false); len(got) != 1 || strings.Join(got[0].URLs, ",") != strings.Join(stunServers, ",") {
		t.Fatalf("none given: %v", got)
	}
	for _, stun := range [][]string{mesh, nil} {
		if got := iceServers(stun, true); got != nil {
			t.Fatalf("a front asked %v", got)
		}
	}
}

func TestDesktopTURNOnlyOnOrdinaryNodes(t *testing.T) {
	r := turnServer{"turn:relay.example:51999?transport=udp", "viewer", "secret"}
	if got := iceServers(nil, true, r); len(got) != 0 {
		t.Fatalf("front received ICE servers: %+v", got)
	}
	got := iceServers([]string{"stun:example.test:51999"}, false, turnServer{}, r, r, r)
	if len(got) != 3 || got[1].URLs[0] != r.URLs || got[1].Username != r.Username || got[1].Credential != r.Credential {
		t.Fatal(got)
	}
}
