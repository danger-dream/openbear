package health

import (
	"testing"
	"time"
)

// refreshRelay is relay m linked to the relays peers, which may hold
// member x's claim with any of them as its owner.
func refreshRelay(t *testing.T, peers ...string) (*Manager, *offerBackend, time.Time) {
	t.Helper()
	m, _, now := policyManager(t)
	b := &offerBackend{}
	m.backend = b
	m.cfg.Role = "relay"
	m.cfg.Links = nil
	relays := map[string]bool{"m": true}
	for _, p := range peers {
		m.cfg.Links = append(m.cfg.Links, Link{Peer: p, Dial: true})
		m.links[p] = &candidateState{config: Candidate{ID: "link:" + p, Peer: p}, path: Path{p, 1}, ready: true, routeReady: true,
			track: newTracker(m.cfg.Parameters, now), pending: map[uint64]string{}, early: map[uint64]time.Time{}}
		relays[p] = true
	}
	if err := configureOwners(m.owners, 1, map[string][]string{"x": append([]string{"m"}, peers...)}, relays); err != nil {
		t.Fatal(err)
	}
	m.owners.relays = relays
	return m, b, now
}

// sentTo is every message b sent to peer of type typ.
func sentTo(b *offerBackend, peer, typ string) []message {
	var out []message
	for _, s := range b.sent {
		if v := s.read(); s.peer == peer && v.Type == typ {
			out = append(out, v)
		}
	}
	return out
}

func TestRefreshesGoOnceAndAreNotAnswered(t *testing.T) {
	m, b, now := refreshRelay(t, "R2", "R3")
	n := sn(Notice{Member: "x", Owner: "R2", Seq: 1, Refresh: 1, Generation: 1, LeaseMs: 60000})
	in := func(n Notice, noAck bool) {
		m.acceptNotice(Received{Peer: "R2", Path: Path{"R2", 1}, At: now}, message{Type: "owner", Notice: &n, NoAck: noAck}, now)
	}
	// A claim new to this relay: answered, and passed on until answered.
	in(n, false)
	if len(sentTo(b, "R2", "owner-ack")) != 1 {
		t.Fatal("a new claim was not answered")
	}
	if _, ok := m.notices["R3:x"]; !ok {
		t.Fatal("a new claim is not passed on until answered")
	}
	delete(m.notices, "R3:x")
	// Its refresh asks for no answer: none comes, and it goes on once.
	n.Refresh = 2
	in(sn(n), true)
	if len(sentTo(b, "R2", "owner-ack")) != 1 {
		t.Fatal("a refresh asking for no answer was answered")
	}
	if got := sentTo(b, "R3", "owner"); len(got) != 1 || !got[0].NoAck || got[0].Notice.Refresh != 2 {
		t.Fatalf("the refresh went on as %+v", got)
	}
	if len(m.notices) != 0 {
		t.Fatalf("a refresh waits for an answer: %+v", m.notices)
	}
	// A node from before asks for an answer with every refresh and gets it.
	n.Refresh = 3
	in(sn(n), false)
	if len(sentTo(b, "R2", "owner-ack")) != 2 {
		t.Fatal("a refresh from a node from before was not answered")
	}
}

func TestOwnRefreshesGoOnceUnlessTheClaimWaits(t *testing.T) {
	m, b, now := refreshRelay(t, "R2")
	n := sn(Notice{Member: "x", Owner: "m", Seq: 1, Refresh: 1, Generation: 1, LeaseMs: 60000})
	if _, err := m.owners.accept("m", n, now); err != nil {
		t.Fatal(err)
	}
	m.broadcast(n, "")
	// While the neighbor has not confirmed the claim, its refresh replaces
	// the notice that waits and goes as that one does.
	n.Refresh = 2
	n = sn(n)
	m.relayRefresh(n, "")
	if len(sentTo(b, "R2", "owner")) != 0 || m.notices["R2:x"].notice.Refresh != 2 {
		t.Fatalf("a refresh of a claim not yet confirmed: sent %d, waiting %+v", len(sentTo(b, "R2", "owner")), m.notices["R2:x"])
	}
	delete(m.notices, "R2:x")
	n.Refresh = 3
	m.relayRefresh(sn(n), "")
	if got := sentTo(b, "R2", "owner"); len(got) != 1 || !got[0].NoAck || len(m.notices) != 0 {
		t.Fatalf("a refresh of a confirmed claim: %+v, waiting %+v", got, m.notices)
	}
}

func TestALongerLeaseFromARelayAheadIsTaken(t *testing.T) {
	m, _, now := refreshRelay(t, "R2")
	m.owners.lease = 30 * time.Second
	for _, c := range []struct {
		leaseMs int64
		ok      bool
	}{{120000, true}, {120001, false}} {
		_, err := m.owners.accept("R2", sn(Notice{Member: "x", Owner: "R2", Seq: uint64(c.leaseMs), Refresh: 1, Generation: 1, LeaseMs: c.leaseMs}), now)
		if (err == nil) != c.ok {
			t.Fatalf("lease %d ms on a relay of 30 s: %v", c.leaseMs, err)
		}
	}
}
