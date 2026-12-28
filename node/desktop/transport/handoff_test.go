package transport

import (
	"context"
	"encoding/json"
	"io"
	"net"
	"net/netip"
	"strings"
	"testing"
	"time"
)

func TestRelayHandoffKeepsWorkerAndPacketOrder(t *testing.T) {
	for _, target := range []string{"lan", "mesh", "rtc", "relay"} {
		t.Run(target, func(t *testing.T) {
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			s := &call{ctx: ctx, cancel: cancel, in: make(chan packet, 8), rx: Derive("ticket", "nonce", "in"), tx: Derive("ticket", "nonce", "out")}
			s.route.Store("")
			tx, rx := Derive("ticket", "nonce", "in"), Derive("ticket", "nonce", "out")
			worker, app := net.Pipe()
			defer worker.Close()
			defer app.Close()
			go io.Copy(io.Discard, app)
			go s.session(&WorkerSession{In: worker, Out: worker})
			out := make(chan packet, 16)
			send := func(via string, body []byte) {
				s.accept(packet{via: via, body: body, write: func(b []byte) error { out <- packet{via: via, body: b}; return nil }})
			}
			expect := func(via, want string) {
				t.Helper()
				for {
					select {
					case v := <-out:
						if v.via != via {
							t.Fatalf("got %s, expected %s", v.via, via)
						}
						if want == "echo" && string(v.body) == pathProbe {
							return
						}
						p, err := rx.Open(v.body)
						var m struct{ T string }
						if err != nil || len(p) < 2 || json.Unmarshal(p[1:], &m) != nil {
							t.Fatalf("bad sequence or data: %v", err)
						}
						if m.T == "stats" {
							continue
						}
						if m.T != want {
							t.Fatalf("got %s, expected %s", m.T, want)
						}
						return
					case <-time.After(2 * time.Second):
						t.Fatal("no response", want)
					}
				}
			}
			send("relay", tx.Seal([]byte("start")))
			expect("relay", "policy")
			via := target
			if target == "relay" {
				via = "lan" // candidate closed before commit
			}
			send(via, []byte(pathProbe))
			expect(via, "echo")
			if s.route.Load() != "relay" {
				t.Fatal("probe changed the active path")
			}
			code := strings.Repeat("a", 32)
			send("relay", tx.Seal(JSONBytes(Envelope{"t": "switch", "code": code, "action": via})))
			expect("relay", "switchReady")
			send(via, make([]byte, 40))
			send(target, tx.Seal(JSONBytes(Envelope{"t": "resume", "code": code})))
			send(target, tx.Seal([]byte(`{"t":"ping","time":20}`)))
			expect(target, "pong")
			if s.route.Load() != target {
				t.Fatal(s.route.Load())
			}
			if target == "lan" && metrics(0, target, 0, 0, 0, false)[1] != "局域网直连" {
				t.Fatal("incorrect sharing card route")
			}
		})
	}
}

// A pointer message that only moves the pointer keeps the shape of the one
// it replaced unsent; one with a shape of its own keeps that.
func TestMergeCursor(t *testing.T) {
	shaped := append([]byte{3}, `{"t":"cursor","visible":true,"image":"data:image/png;base64,AA==","hx":2,"hy":3,"x":0.1,"y":0.2}`...)
	moved := append([]byte{3}, `{"t":"cursor","visible":true,"x":0.5,"y":0.6}`...)
	got := mergeCursor(shaped, moved)
	var m map[string]any
	if got[0] != 3 || json.Unmarshal(got[1:], &m) != nil || m["image"] != "data:image/png;base64,AA==" || m["hx"] != float64(2) || m["x"] != 0.5 || m["t"] != "cursor" {
		t.Fatalf("%s", got)
	}
	text := append([]byte{3}, `{"t":"cursor","visible":true,"shape":"text","x":0.5,"y":0.6}`...)
	if string(mergeCursor(shaped, text)) != string(text) {
		t.Fatal("an own shape replaced")
	}
}

func TestDirectOriginAllowed(t *testing.T) {
	const origin = "https://openbear.example"
	subnet := netip.MustParsePrefix("10.20.20.0/24")
	for _, tc := range []struct {
		name   string
		origin string
		via    string
		remote string
		want   bool
	}{
		{"same subnet", origin, "lan", "10.20.20.2:50000", true},
		{"cross private subnet", origin, "lan", "10.10.10.253:50000", true},
		{"mesh peer without snat", origin, "lan", "100.96.0.24:50000", true},
		{"rfc1918 192.168", origin, "lan", "192.168.1.9:50000", true},
		{"rfc1918 172.16", origin, "lan", "172.16.5.2:50000", true},
		{"ipv4 mapped private", origin, "lan", "[::ffff:10.10.10.5]:50000", true},
		{"public rejected on lan", origin, "lan", "203.0.113.5:50000", false},
		{"wrong origin rejected", "https://evil.example", "lan", "10.20.20.2:50000", false},
		{"invalid remote", origin, "lan", "not-an-addr", false},
		{"mesh via allowed", origin, "mesh", "203.0.113.5:50000", true},
	} {
		if got := directOriginAllowed(tc.origin, origin, tc.via, tc.remote, subnet); got != tc.want {
			t.Errorf("%s: got %v, want %v", tc.name, got, tc.want)
		}
	}
}
