package health

import (
	"encoding/base64"
	"encoding/json"
	"math/rand"
	"reflect"
	"strings"
	"testing"

	"openbear/node/mesh/wire"
)

const (
	tNetwork = "dd5435f3-d228-4f62-8633-33da08733d0d"
	tRelay   = "ee7f2353-acd6-46e4-b226-c32ba733a898"
	tMember  = "27c9e2e4-0f8a-4f46-9a2b-8cd33d7296a9"
)

func sig64(seed byte) string {
	b := make([]byte, 64)
	for i := range b {
		b[i] = seed + byte(i)
	}
	return base64.StdEncoding.EncodeToString(b)
}

// compactSamples are messages as the manager sends them, one of each kind.
func compactSamples() []message {
	env := message{Version: wire.CompactControl, Min: wire.ProtocolMin, Max: wire.CompactControl, Network: tNetwork, Revision: 860,
		From: tRelay, To: tMember, LargeFrames: true}
	with := func(f func(*message)) message {
		v := env
		f(&v)
		return v
	}
	notice := &Notice{Member: tMember, Owner: tRelay, Seq: 286, Refresh: 51234, Generation: 860, LeaseMs: 60000, MSig: sig64(1), OSig: sig64(2)}
	return []message{
		with(func(v *message) {
			v.Type, v.Nonce, v.Token, v.Generation, v.Probe = "ping", nonce(), nonce(), 3, 182733
		}),
		with(func(v *message) {
			v.Type, v.Nonce, v.Token, v.Generation, v.Probe, v.Echo, v.Observed, v.Reclaim = "pong", nonce(), nonce(), 3, 182733, nonce(), "198.51.100.22:51997", true
		}),
		with(func(v *message) {
			v.Type, v.Nonce, v.Token, v.Generation, v.Probe, v.Echo = "seen", nonce(), nonce(), 3, 182733, nonce()
		}),
		with(func(v *message) { v.Type, v.Token, v.Generation = "prepare", nonce(), 3 }),
		with(func(v *message) { v.Type, v.Notice, v.NoAck = "owner", notice, true }),
		with(func(v *message) { base := notice.base(); v.Type, v.Notice = "owner-ack", &base }),
		with(func(v *message) {
			v.Type, v.Token, v.Generation, v.Sequence, v.Nonce, v.MSig = "commit", nonce(), 3, 287, nonce(), sig64(3)
		}),
		with(func(v *message) { v.Type, v.Claim = "conflict", &SignedClaim{Owner: "local", Seq: 287, MSig: sig64(4)} }),
		with(func(v *message) {
			v.Type, v.Offer = "offer", &Offer{From: tMember, To: "160245ec-ccde-4b5c-96f6-cc0c654f7f58", Session: nonce(), Gen: 2, Ack: nonce() + "/1",
				Reply: true, Candidates: []string{"lan:10.42.42.7:51820", "public:203.0.113.5:51999"}, Hops: 1, Sig: sig64(5)}
		}),
		with(func(v *message) {
			v.Type, v.Punch = "punch", &PunchState{From: tMember, To: tRelay, Session: nonce(), Attempt: 4, Opened: true, Hops: 2, Probe: true, Sig: sig64(6)}
		}),
		with(func(v *message) {
			v.Type, v.Reach = "reach", &Reach{ID: "a1b2c3d4e5f60718", Target: "203.0.113.5:51999", Linked: []string{tRelay, "local"}}
		}),
		with(func(v *message) { v.Type, v.Reach = "reach-ack", &Reach{ID: "a1b2c3d4e5f60718", Seen: true, Others: 3} }),
		with(func(v *message) {
			v.Type, v.Min, v.Max, v.LargeFrames = msgAdvert, 0, 0, false
			v.AdvertCompact = base64.RawStdEncoding.EncodeToString([]byte(strings.Repeat("\x01\x8f\x02advert", 30)))
			v.AdvertSig = []byte(sig64(7))[:64]
		}),
		with(func(v *message) {
			v.Type, v.Min, v.Max, v.LargeFrames = msgAdvert, 0, 0, false
			v.Advert = json.RawMessage(`{"origin":"` + tRelay + `","seq":9,"links":{"local":{"s":"up","c":12.5}}}`)
			v.AdvertSig = []byte(sig64(8))[:64]
		}),
		with(func(v *message) {
			v.Type, v.Token, v.Generation, v.Direct, v.Trial = "ping", nonce(), 1, true, true
			v.Nonce = nonce()
			v.Probe = 1
		}),
	}
}

// What a compact message reads as is what the same message in JSON reads
// as: a receiver cannot tell the forms apart.
func TestCompactReadsAsJSON(t *testing.T) {
	for _, v := range compactSamples() {
		js, err := json.Marshal(v)
		if err != nil {
			t.Fatal(err)
		}
		fromJSON, err := decode(js, "other", "other", "other")
		if err != nil {
			t.Fatalf("%s: JSON: %v", v.Type, err)
		}
		c := encodeCompact(v)
		fromCompact, err := decode(c, v.Network, v.From, v.To)
		if err != nil {
			t.Fatalf("%s: compact: %v", v.Type, err)
		}
		if !reflect.DeepEqual(fromCompact, fromJSON) {
			t.Fatalf("%s: compact reads as\n%+v\nJSON as\n%+v", v.Type, fromCompact, fromJSON)
		}
		if len(c) >= len(js) {
			t.Fatalf("%s: compact %d bytes, JSON %d", v.Type, len(c), len(js))
		}
		t.Logf("%-12s JSON %4d bytes, compact %4d (%.0f%%)", v.Type, len(js), len(c), 100*float64(len(c))/float64(len(js)))
	}
}

// Any message comes back exactly, whatever its strings look like: those
// a packed form would not give back unchanged go as they are.
func TestCompactRoundTripsAnyMessage(t *testing.T) {
	rng := rand.New(rand.NewSource(1))
	texts := []func() string{
		func() string { return "" },
		func() string { return "local" },
		func() string { return tRelay },
		func() string { return strings.ToUpper(tRelay) },
		func() string { return tRelay[:35] + "g" },
		func() string { return nonce() },
		func() string { return strings.ToUpper(nonce()) },
		func() string { return nonce()[:31] },
		func() string { return sig64(byte(rng.Intn(256))) },
		func() string { return base64.RawStdEncoding.EncodeToString([]byte("abcde")) },
		func() string { return "QUJDRA=" },
		func() string { return "QUJDRB==" },
		func() string { return "1.2.3.4:5" },
		func() string { return "[2001:db8::1]:51999" },
		func() string { return "[::ffff:1.2.3.4]:80" },
		func() string { return "01.2.3.4:5" },
		func() string { return "lan:10.0.0.1:51820" },
		func() string { return "ping" },
		func() string { return "\x00\xff" },
		func() string {
			b := make([]byte, rng.Intn(40))
			rng.Read(b)
			return string(b)
		},
	}
	text := func() string { return texts[rng.Intn(len(texts))]() }
	list := func() []string {
		var out []string
		for range rng.Intn(4) {
			out = append(out, text())
		}
		return out
	}
	uint64s := []uint64{0, 1, 127, 128, 1 << 32, ^uint64(0)}
	ints := []int64{0, 1, -1, 63, -64, 1 << 40, -(1 << 62)}
	u := func() uint64 { return uint64s[rng.Intn(len(uint64s))] }
	i := func() int64 { return ints[rng.Intn(len(ints))] }
	b := func() bool { return rng.Intn(2) == 0 }
	types := append([]string{"", "later-kind", "x"}, compactTypes...)
	for n := 0; n < 20000; n++ {
		v := message{Version: int(i()), Min: int(i()), Max: int(i()), Network: "n", Revision: i(), From: "a", To: "b",
			Type: types[rng.Intn(len(types))], Nonce: text(), Token: text(), Generation: u(), Probe: u(), Sequence: u(),
			Reclaim: b(), NoAck: b(), MSig: text(), Direct: b(), AdvertCompact: text(), Trial: b(), Echo: text(), Observed: text(), LargeFrames: b()}
		if b() {
			v.Notice = &Notice{Member: text(), Owner: text(), Seq: u(), Refresh: u(), Generation: i(), LeaseMs: i(), MSig: text(), OSig: text()}
		}
		if b() {
			v.Claim = &SignedClaim{Owner: text(), Seq: u(), MSig: text()}
		}
		if b() {
			v.Offer = &Offer{From: text(), To: text(), Session: text(), Gen: u(), Ack: text(), Reply: b(), Candidates: list(), Hops: int(i()), Sig: text()}
		}
		if b() {
			v.Punch = &PunchState{From: text(), To: text(), Session: text(), Attempt: u(), Opened: b(), Hops: int(i()), Probe: b(), Sig: text()}
		}
		if b() {
			v.Reach = &Reach{ID: text(), Target: text(), Seen: b(), Others: int(i()), Linked: list()}
		}
		if b() {
			v.Advert = json.RawMessage(`{"x":` + "1" + `}`)
		}
		if b() {
			v.AdvertSig = []byte(text())
			if len(v.AdvertSig) == 0 {
				v.AdvertSig = nil
			}
		}
		got, _ := decodeCompact(encodeCompact(v), "n", "a", "b")
		if !reflect.DeepEqual(got, v) {
			t.Fatalf("sent\n%#v\ngot\n%#v", v, got)
		}
	}
}

// A field of a later release is skipped; a cut or damaged message is an
// error, never a panic.
func TestCompactSkipsUnknownFieldsAndRejectsDamage(t *testing.T) {
	for _, v := range compactSamples() {
		c := encodeCompact(v)
		later := append(append([]byte(nil), c...), 200, 3, 'n', 'e', 'w')
		got, err := decode(later, v.Network, v.From, v.To)
		want, _ := decode(c, v.Network, v.From, v.To)
		if err != nil || !reflect.DeepEqual(got, want) {
			t.Fatalf("%s with a later field: %v", v.Type, err)
		}
		for n := 1; n < len(c); n++ {
			decode(c[:n], v.Network, v.From, v.To)
			damaged := append([]byte(nil), c...)
			damaged[n] ^= 0xff
			decode(damaged, v.Network, v.From, v.To)
		}
		if _, err := decode(c[:len(c)-1], v.Network, v.From, v.To); err == nil {
			t.Fatalf("%s: a message cut short decoded", v.Type)
		}
	}
	if _, err := decode([]byte{compactMagic}, "n", "a", "b"); err == nil {
		t.Fatal("an empty compact message decoded")
	}
}

func FuzzDecodeCompact(f *testing.F) {
	for _, v := range compactSamples() {
		f.Add(encodeCompact(v))
	}
	f.Fuzz(func(t *testing.T, b []byte) {
		decode(append([]byte{compactMagic}, b...), "n", "a", "b")
	})
}

// Between two nodes of this release control messages go compact; to a
// node of the release before, and while a peer's range is not known, they
// stay JSON, and a compact one from a peer is read like any other.
func TestCompactOnlyBetweenNodesThatSpeakIt(t *testing.T) {
	m, b := versionManager(t, wire.Local())
	for _, c := range []struct {
		peer      string
		low, high int
		compact   bool
	}{
		{"old", 2, 4, false},
		{"new", 2, wire.CompactControl, true},
	} {
		before := len(b.sent)
		m.receive(ping(t, c.peer, 2, c.low, c.high, nil))
		if len(b.sent) != before+1 {
			t.Fatalf("%s: not answered", c.peer)
		}
		raw := b.sent[len(b.sent)-1].raw
		if compact := raw[0] == compactMagic; compact != c.compact {
			t.Fatalf("%s: answered compact %v, want %v: %s", c.peer, compact, c.compact, raw)
		}
		if v := b.sent[len(b.sent)-1].read(); v.Type != "pong" || v.Version != min(c.high, wire.Protocol) {
			t.Fatalf("%s: answered %+v", c.peer, v)
		}
	}
	// A compact ping from the new peer is answered like the JSON one.
	before := len(b.sent)
	v := message{Version: wire.CompactControl, Min: 2, Max: wire.CompactControl, Network: "n", Revision: 1, From: "new", To: "m", Type: "ping",
		Nonce: nonce(), Token: nonce(), Generation: 1, Probe: 2}
	m.receive(Received{Peer: "new", Path: Path{ID: "p-new", Generation: 1}, Payload: encodeCompact(v)})
	if len(b.sent) != before+1 || b.sent[len(b.sent)-1].read().Nonce != v.Nonce {
		t.Fatal("a compact ping was not answered")
	}
	// Once the new peer's range is forgotten, it gets JSON again.
	m.expireProtocols(m.protocols["new"].at.Add(protocolExpiry))
	m.receive(ping(t, "new", 2, 0, 0, nil))
	if raw := b.sent[len(b.sent)-1].raw; raw[0] == compactMagic {
		t.Fatal("answered compact to a peer whose range is not known")
	}
}
