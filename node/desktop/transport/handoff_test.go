package transport

import (
	"context"
	"encoding/json"
	"io"
	"net"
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
				s.accept(packet{via, body, func(b []byte) error { out <- packet{via, b, nil}; return nil }})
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
