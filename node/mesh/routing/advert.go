package routing

import (
	"bytes"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"slices"
	"time"
)

// Advertisement parameters (README, "Advertisements").
const (
	// advertHold is how long another relay's advertisement is kept without
	// a newer one: three refreshes at the quiet cadence can be lost. Relays
	// of every cadence hold them so long, so a mesh turning quiet never
	// finds the refreshes of the relays that turned first overdue.
	advertHold = 60 * time.Second
	// advertGap is the shortest time between two of this relay's own
	// advertisements, so a burst of state changes goes out as one.
	advertGap = 100 * time.Millisecond
	// Each origin's new advertisements are accepted at originRate a second
	// with bursts of originBurst, twice what advertGap lets it send. A
	// neighbor's messages that do not decode or verify are taken at
	// senderRate a second with bursts of senderBurst; past them its messages
	// are dropped unread until the bucket refills. Sound ones, forwarded or
	// repeated, cost it nothing: when a link goes down every relay advertises
	// at once, and a neighbor forwards them all.
	originRate, originBurst = 20.0, 40.0
	senderRate, senderBurst = 50.0, 100.0
	maxAdvertCost           = 1e6
)

// cadence is how often a relay advertises what is not a state change;
// state changes go out after advertGap whatever the cadence.
type cadence struct {
	// every is how often a relay advertises with nothing new to say.
	every time.Duration
	// A pure cost change goes out once it moved by changePct of the larger
	// cost and by changeMinMs, at most every costGap; one that also moved
	// by bigPct of the smaller cost and bigMinMs at most every bigGap.
	changePct, changeMinMs float64
	costGap                time.Duration
	bigPct, bigMinMs       float64
	bigGap                 time.Duration
	// fresh: every refresh carries the costs as measured, so a change too
	// small to go out on its own is at most one refresh old.
	fresh bool
	// repeats: an advertisement with a link's new state goes out again
	// this many times, a second later and then twice as long each time, as
	// refreshes are too far apart to make up for one lost.
	repeats int
}

// legacyCadence is what relays sent before quietCadence, and send until
// the controller turns every relay quiet (Config.Quiet).
var legacyCadence = cadence{every: 5 * time.Second, changePct: 0.02, changeMinMs: 2, costGap: 2 * time.Second,
	bigPct: 0.02, bigMinMs: 2, bigGap: 2 * time.Second}

// quietCadence: every advertisement is flooded to every relay over every
// link, so the cadence is what each link carries for each relay. On 48
// hours of the mesh's own links replayed (cadence_replay_test.go) it
// sends 69-72% fewer than legacyCadence with routes as close to the best
// and failover as fast; a refresh every 30 s sent 77-82% fewer, but kept a
// path 10% off the best up to a tenth longer.
var quietCadence = cadence{every: 15 * time.Second, changePct: 0.10, changeMinMs: 5, costGap: 15 * time.Second,
	bigPct: 0.5, bigMinMs: 20, bigGap: 2 * time.Second, fresh: true, repeats: 2}

// Format is how an advertisement is written on the wire.
type Format uint8

const (
	// FormatJSON names relays by id: {"o":origin,"s":seq,"l":[...],"r":[...]};
	// with long ids only a few relays fit. Used when some relay has no
	// distinct control host number.
	FormatJSON Format = 1
	// FormatCompact names relays by the host number of their control
	// address, in a binary form written as unpadded standard base64; it
	// holds at least 32 relays with their routes in one control message.
	FormatCompact Format = 2
)

// Budget is the largest advertisement one control message holds in each format.
type Budget struct{ JSON, Compact int }

// Message is one advertisement to send to a linked relay, with its
// origin's signature of Format and Raw.
type Message struct {
	Peer   string
	Format Format
	Raw    []byte
	Sig    []byte
}

// advert is one relay's link state: {origin, seq, links: [{peer, cost,
// state}]} and the next hop it uses for each destination. Routes is nil
// when the origin left them out to stay within the size limit.
type advert struct {
	origin  string
	seq     uint64
	links   map[string]advLink
	members map[string]advLink
	routes  map[string]string // destination -> next hop
	// linksByID / routesByID cache links and routes indexed by Router.topoIndex
	// for allocation-free, map-free graph builds and path walks.
	linksByID  []advLink
	routesByID []int32
	at         time.Time // received
	// format, raw and sig: as the origin wrote and signed it, which is
	// what is forwarded.
	format Format
	raw    []byte
	sig    []byte
}

type advLink struct {
	cost  float64
	state string
}

// On the wire: {"o":origin,"s":seq,"l":[[peer,cost,"u"|"d"|"s"]...],"m":[[member,cost,"u"|"d"|"s"]...],"r":[[dest]|[dest,nextHop]...]}.
// A route through the destination itself is just [dest].
type wireAdvert struct {
	Origin  string            `json:"o"`
	Seq     uint64            `json:"s"`
	Links   []json.RawMessage `json:"l"`
	Members []json.RawMessage `json:"m,omitempty"`
	Routes  []json.RawMessage `json:"r,omitempty"`
}

var stateCode = map[string]string{StateUp: "u", StateDown: "d", StateSuppressed: "s"}
var codeState = map[string]string{"u": StateUp, "d": StateDown, "s": StateSuppressed}

// The compact form's state bytes.
var stateByte = map[string]byte{StateDown: 0, StateUp: 1, StateSuppressed: 2}
var byteState = map[byte]string{0: StateDown, 1: StateUp, 2: StateSuppressed}

const compactVersion = 2

func sortedLinks(a *advert) []string {
	out := make([]string, 0, len(a.links))
	for p := range a.links {
		out = append(out, p)
	}
	slices.Sort(out)
	return out
}

func sortedMembers(a *advert) []string {
	out := make([]string, 0, len(a.members))
	for p := range a.members {
		out = append(out, p)
	}
	slices.Sort(out)
	return out
}

// encodeJSON writes a in FormatJSON; routes follow order.
func encodeJSON(a *advert, order []string, withRoutes bool) []byte {
	var b bytes.Buffer
	fmt.Fprintf(&b, `{"o":%s,"s":%d,"l":[`, quote(a.origin), a.seq)
	for i, p := range sortedLinks(a) {
		if i > 0 {
			b.WriteByte(',')
		}
		l := a.links[p]
		cost := l.cost
		if l.state != StateUp {
			cost = 0
		}
		fmt.Fprintf(&b, `[%s,%s,"%s"]`, quote(p), formatCost(cost), stateCode[l.state])
	}
	b.WriteByte(']')
	if len(a.members) > 0 {
		b.WriteString(`,"m":[`)
		for i, p := range sortedMembers(a) {
			if i > 0 {
				b.WriteByte(',')
			}
			l := a.members[p]
			cost := l.cost
			if l.state != StateUp {
				cost = 0
			}
			fmt.Fprintf(&b, `[%s,%s,"%s"]`, quote(p), formatCost(cost), stateCode[l.state])
		}
		b.WriteByte(']')
	}
	if withRoutes && a.routes != nil {
		b.WriteString(`,"r":[`)
		first := true
		for _, d := range order {
			nh, ok := a.routes[d]
			if !ok {
				continue
			}
			if !first {
				b.WriteByte(',')
			}
			first = false
			if nh == d {
				fmt.Fprintf(&b, `[%s]`, quote(d))
			} else {
				fmt.Fprintf(&b, `[%s,%s]`, quote(d), quote(nh))
			}
		}
		b.WriteByte(']')
	}
	b.WriteByte('}')
	return b.Bytes()
}

// encodeCompact writes a in FormatCompact: version 2, origin, seq, the
// links as (peer, state, cost in tenths of a ms when up), then a flag and
// the routes as (destination, next hop or 0 for the destination itself),
// every number an unsigned varint and every relay its control host
// number. ok is false when a relay has no number.
func encodeCompact(a *advert, num map[string]uint32, order []string, withRoutes bool) ([]byte, bool) {
	b := []byte{compactVersion}
	n, ok := num[a.origin]
	if !ok {
		return nil, false
	}
	b = binary.AppendUvarint(b, uint64(n))
	b = binary.AppendUvarint(b, a.seq)
	b = binary.AppendUvarint(b, uint64(len(a.links)))
	for _, p := range sortedLinks(a) {
		n, ok := num[p]
		if !ok {
			return nil, false
		}
		l := a.links[p]
		b = binary.AppendUvarint(b, uint64(n))
		b = append(b, stateByte[l.state])
		if l.state == StateUp {
			b = binary.AppendUvarint(b, uint64(math.Round(l.cost*10)))
		}
	}
	if !withRoutes || a.routes == nil {
		b = append(b, 0)
	} else {
		b = append(b, 1)
		var routes []uint64
		for _, d := range order {
			nh, has := a.routes[d]
			if !has {
				continue
			}
			dn, ok1 := num[d]
			hn, ok2 := num[nh]
			if !ok1 || !ok2 {
				return nil, false
			}
			if nh == d {
				hn = 0
			}
			routes = append(routes, uint64(dn), uint64(hn))
		}
		b = binary.AppendUvarint(b, uint64(len(routes)/2))
		for _, v := range routes {
			b = binary.AppendUvarint(b, v)
		}
	}
	if len(a.members) > 0 {
		members := sortedMembers(a)
		var mbytes []byte
		mbytes = binary.AppendUvarint(mbytes, uint64(len(members)))
		for _, p := range members {
			n, ok := num[p]
			if !ok {
				mbytes = nil
				break
			}
			l := a.members[p]
			mbytes = binary.AppendUvarint(mbytes, uint64(n))
			mbytes = append(mbytes, stateByte[l.state])
			if l.state == StateUp {
				mbytes = binary.AppendUvarint(mbytes, uint64(math.Round(l.cost*10)))
			}
		}
		if len(mbytes) > 0 {
			b = append(b, 2)
			b = append(b, mbytes...)
		}
	}
	out := make([]byte, base64.RawStdEncoding.EncodedLen(len(b)))
	base64.RawStdEncoding.Encode(out, b)
	return out, true
}

func quote(s string) string {
	raw, _ := json.Marshal(s)
	return string(raw)
}

func formatCost(c float64) string {
	raw, _ := json.Marshal(round1(c))
	return string(raw)
}

// builder collects a decoded advertisement and checks it against the
// relays this one knows: the same rules for both formats.
type builder struct {
	a      *advert
	known  map[string]bool
	leaves map[string]bool
}

// maxUnknownEntries leaves room for relays or members added/removed in another
// rollout wave before this node applies the same revision.
const maxUnknownEntries = 256

func newBuilder(origin string, seq uint64, links, routes int, known, leaves map[string]bool) (*builder, error) {
	if !known[origin] || seq == 0 {
		return nil, errors.New("advert from an unknown relay")
	}
	if links > len(known)+maxUnknownEntries || routes > len(known)+len(leaves)+maxUnknownEntries {
		return nil, errors.New("advert lists more relays than there are")
	}
	return &builder{a: &advert{origin: origin, seq: seq, links: map[string]advLink{}, members: map[string]advLink{}}, known: known, leaves: leaves}, nil
}

func (b *builder) link(peer string, cost float64, state string) error {
	if peer == "" || peer == b.a.origin || state == "" || math.IsNaN(cost) || cost < 0 || cost > maxAdvertCost {
		return errors.New("advert link is invalid")
	}
	if !b.known[peer] {
		return nil
	}
	if _, dup := b.a.links[peer]; dup {
		return errors.New("advert repeats a link")
	}
	b.a.links[peer] = advLink{cost: round1(cost), state: state}
	return nil
}

func (b *builder) member(peer string, cost float64, state string) error {
	if state == "" || math.IsNaN(cost) || cost < 0 || cost > maxAdvertCost || peer == b.a.origin {
		return errors.New("advert member link is invalid")
	}
	if !b.leaves[peer] {
		return nil
	}
	if _, dup := b.a.members[peer]; dup {
		return errors.New("advert repeats a member link")
	}
	b.a.members[peer] = advLink{cost: round1(cost), state: state}
	return nil
}

func (b *builder) route(dest, nh string) error {
	if b.a.routes == nil {
		b.a.routes = map[string]string{}
	}
	if dest == "" || nh == "" || dest == b.a.origin || nh == b.a.origin {
		return errors.New("advert route is invalid")
	}
	if (!b.known[dest] && !b.leaves[dest]) || (!b.known[nh] && !(nh == dest && b.leaves[dest])) {
		return nil
	}
	if _, dup := b.a.routes[dest]; dup {
		return errors.New("advert repeats a route")
	}
	b.a.routes[dest] = nh
	return nil
}

// decodeJSON parses and checks a FormatJSON advertisement; it does not
// judge the sequence number.
func decodeJSON(raw []byte, known, leaves map[string]bool) (*advert, error) {
	var w wireAdvert
	if err := json.Unmarshal(raw, &w); err != nil {
		return nil, fmt.Errorf("advert: %w", err)
	}
	b, err := newBuilder(w.Origin, w.Seq, len(w.Links), len(w.Routes), known, leaves)
	if err != nil {
		return nil, err
	}
	for _, l := range w.Links {
		var f []any
		if err := json.Unmarshal(l, &f); err != nil || len(f) != 3 {
			return nil, errors.New("advert link is not [peer, cost, state]")
		}
		peer, _ := f[0].(string)
		cost, okCost := f[1].(float64)
		if !okCost {
			return nil, errors.New("advert link is invalid")
		}
		if err := b.link(peer, cost, codeState[fmt.Sprint(f[2])]); err != nil {
			return nil, err
		}
	}
	if len(w.Members) > len(leaves)+len(known)+256 {
		return nil, errors.New("advert lists too many members")
	}
	for _, l := range w.Members {
		var f []any
		if err := json.Unmarshal(l, &f); err != nil || len(f) != 3 {
			return nil, errors.New("advert member link is not [member, cost, state]")
		}
		peer, _ := f[0].(string)
		cost, okCost := f[1].(float64)
		if !okCost {
			return nil, errors.New("advert member link is invalid")
		}
		if err := b.member(peer, cost, codeState[fmt.Sprint(f[2])]); err != nil {
			return nil, err
		}
	}
	if w.Routes != nil {
		b.a.routes = map[string]string{}
		for _, r := range w.Routes {
			var f []string
			if err := json.Unmarshal(r, &f); err != nil || len(f) < 1 || len(f) > 2 {
				return nil, errors.New("advert route is not [dest] or [dest, nextHop]")
			}
			dest, nh := f[0], f[0]
			if len(f) == 2 {
				nh = f[1]
			}
			if err := b.route(dest, nh); err != nil {
				return nil, err
			}
		}
	}
	return b.a, nil
}

var errCompact = errors.New("compact advert is malformed")

// errNewerFormat: a compact advertisement of a later version, which a relay
// sends only once it knows the receiver reads it (package wire). It is
// ignored, not an error.
var errNewerFormat = errors.New("compact advert of a later version")

// peekCompactHeader reads version, origin and seq from a FormatCompact payload
// without decoding links or routes, allowing callers to skip already-seen
// advertisements cheaply during flooding.
func peekCompactHeader(raw []byte, ids map[uint32]string, known map[string]bool) (origin string, seq uint64, ok bool) {
	// At most 1 version byte + 2 uvarints (max 10 bytes each) = 21 decoded bytes -> 28 base64 chars.
	encLen := min(len(raw), 32)
	var buf [24]byte
	n, err := base64.RawStdEncoding.Decode(buf[:], raw[:encLen])
	if err != nil || n == 0 || buf[0] != compactVersion {
		return "", 0, false
	}
	data := buf[1:n]
	v, k := binary.Uvarint(data)
	if k <= 0 || v > math.MaxUint32 {
		return "", 0, false
	}
	data = data[k:]
	id, has := ids[uint32(v)]
	if !has || !known[id] {
		return "", 0, false
	}
	seq, k = binary.Uvarint(data)
	if k <= 0 || seq == 0 {
		return "", 0, false
	}
	return id, seq, true
}

// decodeCompact parses and checks a FormatCompact advertisement; ids maps
// control host numbers to the relays this one knows.
func decodeCompact(raw []byte, ids map[uint32]string, known, leaves map[string]bool) (*advert, error) {
	data := make([]byte, base64.RawStdEncoding.DecodedLen(len(raw)))
	n, err := base64.RawStdEncoding.Decode(data, raw)
	if err == nil && n > 0 && data[0] > compactVersion {
		return nil, errNewerFormat
	}
	if err != nil || n == 0 || data[0] != compactVersion {
		return nil, errCompact
	}
	data = data[1:n]
	next := func() (uint64, bool) {
		v, k := binary.Uvarint(data)
		if k <= 0 {
			return 0, false
		}
		data = data[k:]
		return v, true
	}
	relay := func() (string, bool) {
		v, ok := next()
		if !ok || v > math.MaxUint32 {
			return "", false
		}
		id, ok := ids[uint32(v)]
		return id, ok && known[id]
	}
	origin, ok1 := relay()
	seq, ok2 := next()
	links, ok3 := next()
	if !ok1 || !ok2 || !ok3 {
		return nil, errors.New("advert from an unknown relay")
	}
	b, err := newBuilder(origin, seq, int(min(links, uint64(len(known)+maxUnknownEntries+1))), 0, known, leaves)
	if err != nil {
		return nil, err
	}
	for range links {
		v, ok := next()
		if !ok || v > math.MaxUint32 || len(data) == 0 {
			return nil, errors.New("advert link is invalid")
		}
		state, ok := byteState[data[0]]
		data = data[1:]
		var cost uint64
		if ok && state == StateUp {
			cost, ok = next()
		}
		if !ok {
			return nil, errors.New("advert link is invalid")
		}
		c := float64(cost) / 10
		if math.IsNaN(c) || c < 0 || c > maxAdvertCost {
			return nil, errors.New("advert link is invalid")
		}
		if peer, ok := ids[uint32(v)]; ok {
			if err := b.link(peer, c, state); err != nil {
				return nil, err
			}
		}
	}
	if len(data) == 0 {
		return nil, errCompact
	}
	has := data[0]
	data = data[1:]
	switch has {
	case 0:
	case 1:
		count, ok := next()
		if !ok || count > uint64(len(known)+len(leaves)+maxUnknownEntries) {
			return nil, errors.New("advert lists more relays than there are")
		}
		b.a.routes = map[string]string{}
		for range count {
			dv, ok1 := next()
			hv, ok2 := next()
			if !ok1 || !ok2 || dv > math.MaxUint32 || hv > math.MaxUint32 {
				return nil, errors.New("advert route is invalid")
			}
			dest, hasDest := ids[uint32(dv)]
			if !hasDest {
				continue
			}
			nh, hasNH := dest, true
			if hv != 0 {
				nh, hasNH = ids[uint32(hv)]
			}
			if !hasNH {
				continue
			}
			if err := b.route(dest, nh); err != nil {
				return nil, err
			}
		}
	default:
		return nil, errCompact
	}
	if len(data) > 0 && data[0] == 2 {
		data = data[1:]
		mcount, ok := next()
		if !ok || mcount > uint64(len(leaves)+len(known)+256) {
			return nil, errCompact
		}
		for range mcount {
			v, ok := next()
			if !ok || v > math.MaxUint32 || len(data) == 0 {
				return nil, errCompact
			}
			state, ok := byteState[data[0]]
			data = data[1:]
			var cost uint64
			if ok && state == StateUp {
				cost, ok = next()
			}
			if !ok {
				return nil, errCompact
			}
			if peer, knownID := ids[uint32(v)]; knownID {
				if err := b.member(peer, float64(cost)/10, state); err != nil {
					return nil, err
				}
			}
		}
	}
	if len(data) != 0 {
		return nil, errCompact
	}
	return b.a, nil
}

// bucket is a token bucket.
type bucket struct {
	tokens float64
	at     time.Time
}

func (b *bucket) take(now time.Time, rate, burst float64) bool {
	if !b.ready(now, rate, burst) {
		return false
	}
	b.tokens--
	return true
}

// ready refills b and says whether it holds a token, taking none.
func (b *bucket) ready(now time.Time, rate, burst float64) bool {
	if b.at.IsZero() {
		b.tokens = burst
	} else if now.After(b.at) {
		b.tokens = min(burst, b.tokens+now.Sub(b.at).Seconds()*rate)
	}
	b.at = now
	return b.tokens >= 1
}
