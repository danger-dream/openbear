package mesh

import (
	"fmt"
	"os/exec"
	"regexp"
	"strconv"
	"strings"
	"testing"
	"time"

	"openbear/node/mesh/wire"
)

// TestCompactNetnsAcrossReleases runs three relays as
// TestCompatNetnsMixedReleases does: first all of the release before compact
// control messages (protocol up to wire.CompactControl-1), then A and C of
// this release with B of the one before, then all of this one. A pair that
// both speak wire.CompactControl goes compact, any other JSON, and the mesh
// works at every stage: routes through B, pings across it. What each link
// carries with no traffic of its own is logged at every stage.
func TestCompactNetnsAcrossReleases(t *testing.T) {
	rtSkip(t)
	l := newRTLab(t, []string{"A", "B", "C"}, []string{"A-B:10", "B-C:10", "A-C:60"},
		map[string]string{"A>B": "B", "A>C": "B", "B>A": "A", "B>C": "C", "C>A": "B", "C>B": "B"})
	before := fmt.Sprintf("OBLAB_PROTOCOL=%d,%d", wire.ProtocolMin, wire.CompactControl-1)
	peerProtocol := func(id, peer string) int {
		for _, p := range l.status(id).Peers {
			if p.ID == peer {
				return p.Protocol
			}
		}
		return -1
	}
	counter := func(ns, dev string) int64 {
		out, err := exec.Command("ip", "netns", "exec", ns, "cat", "/sys/class/net/"+dev+"/statistics/tx_bytes").Output()
		if err != nil {
			t.Fatal(err)
		}
		n, _ := strconv.ParseInt(strings.TrimSpace(string(out)), 10, 64)
		return n
	}
	carried := func() map[string]int64 {
		out := map[string]int64{}
		for _, k := range l.links {
			out[k.a+"-"+k.b] = counter(l.ns[k.a], k.devA) + counter(l.ns[k.b], k.devB)
		}
		return out
	}
	received := regexp.MustCompile(`(\d+) received`)
	stage := func(name string, previous []string, want map[string]int) map[string]float64 {
		t.Helper()
		l.env = map[string][]string{}
		for _, id := range previous {
			l.env[id] = []string{before}
		}
		l.start()
		defer l.stop()
		l.paths(60*time.Second, "A>B", "B>A", "B>C", "C>B", "A>B>C", "C>B>A")
		l.waitFor(name+": protocols", 45*time.Second, func() bool {
			for pair, v := range want {
				if peerProtocol(pair[:1], pair[2:]) != v || peerProtocol(pair[2:], pair[:1]) != v {
					return false
				}
			}
			return true
		})
		// Settled: routes chosen, advertisements at their steady pace.
		time.Sleep(20 * time.Second)
		from, start := carried(), time.Now()
		time.Sleep(30 * time.Second)
		to, took := carried(), time.Since(start).Seconds()
		rates := map[string]float64{}
		for k := range to {
			rates[k] = float64(to[k]-from[k]) / took
		}
		for _, p := range [][2]string{{"A", "C"}, {"C", "A"}, {"A", "B"}, {"B", "C"}} {
			out, _ := execIn(l.ns[p[0]], "ping", "-n", "-q", "-c", "20", "-i", "0.1", "-W", "1", l.addr[p[1]].String())
			n := 0
			if m := received.FindStringSubmatch(out); m != nil {
				n, _ = strconv.Atoi(m[1])
			}
			if n < 20 {
				t.Fatalf("%s: %s>%s: %s", name, p[0], p[1], out)
			}
		}
		for _, id := range l.ids {
			for _, e := range l.status(id).Events {
				if e.Kind == "routing.error" || e.Kind == "sign.rejected" {
					t.Errorf("%s: %s: %s %s", name, id, e.Kind, e.Detail)
				}
			}
		}
		t.Logf("%s: protocols A-B %d, B-C %d, A-C %d; idle bytes/s A-B %.0f, B-C %.0f, A-C %.0f", name,
			peerProtocol("A", "B"), peerProtocol("B", "C"), peerProtocol("A", "C"), rates["A-B"], rates["B-C"], rates["A-C"])
		return rates
	}
	old, c := wire.CompactControl-1, wire.CompactControl
	json := stage("release before", []string{"A", "B", "C"}, map[string]int{"A-B": old, "B-C": old, "A-C": old})
	stage("mixed", []string{"B"}, map[string]int{"A-B": old, "B-C": old, "A-C": c})
	compact := stage("this release", nil, map[string]int{"A-B": c, "B-C": c, "A-C": c})
	for k, v := range json {
		t.Logf("link %s: %.0f bytes/s with JSON, %.0f compact (%.0f%%)", k, v, compact[k], 100*compact[k]/v)
		if compact[k] >= v {
			t.Errorf("link %s carries no less compact", k)
		}
	}
}
