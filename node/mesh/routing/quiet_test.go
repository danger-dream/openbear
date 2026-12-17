package routing

import (
	"strings"
	"testing"
	"time"
)

// square: A-B-C-D-A, C reaching A by B at 20 ms and by D at 40 ms. quiet
// names the relays at the quiet cadence.
func square(t *testing.T, quiet ...string) (*testNet, map[[2]string]float64) {
	n := newNet(t, map[string]time.Duration{"A-B": 5 * time.Millisecond, "B-C": 5 * time.Millisecond, "C-D": 5 * time.Millisecond, "A-D": 15 * time.Millisecond}, nil)
	for _, name := range quiet {
		n.r[name].Configure(n.config(name, func(c *Config) { c.Quiet = true }))
	}
	return n, map[[2]string]float64{{"A", "B"}: 10, {"B", "C"}: 10, {"C", "D"}: 10, {"A", "D"}: 30}
}

// probed runs the net for d, every link probed once a second at rtt.
func (n *testNet) probed(d time.Duration, rtt map[[2]string]float64, check func()) {
	for range int(d / time.Second) {
		for l, ms := range rtt {
			n.probe(l[0], l[1], ms)
		}
		n.run(time.Second, check)
	}
}

// advertised is the cost relay at holds for the link from origin to peer,
// as origin last advertised it.
func advertised(n *testNet, at, origin, peer string) float64 {
	r := n.r[at]
	r.mu.Lock()
	defer r.mu.Unlock()
	if a := r.lsdb[origin]; a != nil {
		return a.links[peer].cost
	}
	return -1
}

func TestQuietCadenceSendsAFractionAndFailsOverAsFast(t *testing.T) {
	failover := map[bool]time.Duration{}
	sent := map[bool]int{}
	for _, quiet := range []bool{false, true} {
		var n *testNet
		var rtt map[[2]string]float64
		if quiet {
			n, rtt = square(t, "A", "B", "C", "D")
		} else {
			n, rtt = square(t)
		}
		n.probed(time.Minute, rtt, nil)
		if n.hop("C", "A") != "B" {
			t.Fatalf("quiet=%v: C reaches A by %s", quiet, n.hop("C", "A"))
		}
		n.onSend = func(string, Message) { sent[quiet]++ }
		n.probed(5*time.Minute, rtt, nil)
		n.onSend = nil
		// A-B goes down: C moves to D once the end that sees it says so.
		delete(rtt, [2]string{"A", "B"})
		n.cut("A", "B", true)
		start := n.now
		for n.hop("C", "A") != "D" && n.now.Sub(start) < 30*time.Second {
			n.probe("A", "B", -1)
			for l, ms := range rtt {
				n.probe(l[0], l[1], ms)
			}
			n.run(time.Second, nil)
		}
		failover[quiet] = n.now.Sub(start)
	}
	// Steady links: the refreshes alone, a third of legacy's.
	if sent[true]*3 > sent[false] {
		t.Fatalf("quiet sent %d messages in 5 minutes, legacy %d", sent[true], sent[false])
	}
	if failover[true] > failover[false] || failover[true] > 5*time.Second {
		t.Fatalf("failover: quiet %v, legacy %v", failover[true], failover[false])
	}
}

func TestALegacyRelayKeepsAQuietOnesRoutesBetweenItsRefreshes(t *testing.T) {
	n, rtt := square(t, "A")
	n.probed(time.Minute, rtt, nil)
	n.events = map[string][]string{}
	held := func() {
		if advertised(n, "C", "A", "B") < 0 {
			t.Fatal("C let A's advertisement expire")
		}
	}
	n.probed(2*time.Minute, rtt, held)
	// A refresh of A's lost on the way: the one before is still held.
	n.cut("A", "B", true)
	n.cut("A", "D", true)
	n.probed(40*time.Second, rtt, held)
	n.cut("A", "B", false)
	n.cut("A", "D", false)
	n.probed(2*time.Minute, rtt, held)
	for _, name := range []string{"B", "C", "D"} {
		for _, e := range n.eventsOf(name, "route.changed") {
			if strings.Contains(e, "-> none") {
				t.Fatalf("%s lost a route: %s", name, e)
			}
		}
	}
}

func TestQuietCostChangesBigAtOnceSmallWithTheRefresh(t *testing.T) {
	n, rtt := square(t, "A", "B", "C", "D")
	n.probed(time.Minute, rtt, nil)
	// A large change goes out within the big gap and its median's settling.
	rtt[[2]string{"A", "B"}] = 40
	n.probed(5*time.Second, rtt, nil)
	if c := advertised(n, "C", "A", "B"); c < 40 {
		t.Fatalf("5 s after A-B went from 10 to 40 ms, C holds %.1f", c)
	}
	// So does a rise by half that is short of doubling.
	rtt[[2]string{"A", "B"}] = 64
	n.probed(5*time.Second, rtt, nil)
	if c := advertised(n, "C", "A", "B"); c < 64 {
		t.Fatalf("5 s after A-B went from 40 to 64 ms, C holds %.1f", c)
	}
	// A small one waits for a refresh, which carries it.
	before := advertised(n, "C", "A", "D")
	rtt[[2]string{"A", "D"}] = 32
	n.probed(5*time.Second, rtt, nil)
	if c := advertised(n, "C", "A", "D"); c != before {
		t.Fatalf("a 2 ms change went out at once: %.1f -> %.1f", before, c)
	}
	n.probed(quietCadence.every, rtt, nil)
	if c := advertised(n, "C", "A", "D"); c < before+1.5 {
		t.Fatalf("a refresh did not carry the 2 ms change: %.1f -> %.1f", before, c)
	}
}

func TestQuietStateChangesGoOutAgain(t *testing.T) {
	n, rtt := square(t, "A", "B", "C", "D")
	n.probed(time.Minute, rtt, nil)
	var times []time.Duration
	start := n.now
	n.onSend = func(from string, m Message) {
		if from == "A" && m.Peer == "D" {
			times = append(times, n.now.Sub(start))
		}
	}
	delete(rtt, [2]string{"A", "B"})
	n.cut("A", "B", true)
	for range 10 {
		n.probe("A", "B", -1)
		for l, ms := range rtt {
			n.probe(l[0], l[1], ms)
		}
		n.run(time.Second, nil)
	}
	// Down after the third lost probe, then once a second later and once
	// two seconds after that.
	near := func(d, want time.Duration) bool { return d > want-50*time.Millisecond && d < want+50*time.Millisecond }
	for i := 0; i+2 < len(times); i++ {
		if times[i] >= 2*time.Second && near(times[i+1]-times[i], time.Second) && near(times[i+2]-times[i+1], 2*time.Second) {
			return
		}
	}
	t.Fatalf("A's advertisements to D after A-B went down: %v", times)
}
