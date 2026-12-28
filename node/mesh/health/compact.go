package health

import (
	"encoding/base64"
	"encoding/binary"
	"encoding/hex"
	"errors"
	"net/netip"
)

// A control message of wire.CompactControl or later goes between two nodes
// that speak it in a binary form: compactMagic, then fields, each a tag
// byte, a uvarint length and the value. A receiver skips a tag it does not
// know, as it does an unknown JSON field, so a later release adds fields
// without a new version. The envelope's network and ends are not sent: the
// control WireGuard key proves the sender, the inner destination address
// the receiver, and the device the mesh (control.go); the receiver puts in
// its own. Every other field comes back exactly as it was sent.
//
// A string goes in the shortest form it comes back from unchanged (a UUID,
// hex, base64 or an address in binary), else as it is: see packText.
const compactMagic = 0xc5

// Fields of a message; 0 is never a tag.
const (
	cVersion = iota + 1
	cMin
	cMax
	cRevision
	cType
	cTypeText
	cNonce
	cToken
	cGeneration
	cProbe
	cSequence
	cFlags
	cNotice
	cMSig
	cClaim
	cOffer
	cPunch
	cReach
	cAdvert
	cAdvertCompact
	cAdvertSig
	cEcho
	cObserved
)

// Bits of cFlags.
const (
	fReclaim = 1 << iota
	fNoAck
	fDirect
	fTrial
	fLargeFrames
)

// compactTypes numbers the message types, from 1; one not here goes as
// text. Numbers are never reused or reordered.
var compactTypes = []string{"ping", "pong", "seen", "prepare", "ready", "commit", "committed", "conflict",
	"owner", "owner-ack", "offer", "punch", msgAdvert, "reach", "reach-relay", "reach-ack"}

var errCompact = errors.New("invalid compact control message")

// Forms of a packed string, its value's first byte.
const (
	textRaw = iota
	textUUID
	textHex
	textBase64
	textBase64Raw
	textAddrPort
)

// packText is s in the shortest form unpackText gives it back from.
func packText(s string) []byte {
	best := append([]byte{textRaw}, s...)
	try := func(form byte, b []byte, err error) {
		if err != nil || 1+len(b) >= len(best) {
			return
		}
		if c := append([]byte{form}, b...); unpackText(c) == s {
			best = c
		}
	}
	if len(s) == 36 {
		u, err := parseUUID(s)
		try(textUUID, u, err)
	}
	if len(s) >= 4 && len(s)%2 == 0 {
		b, err := hex.DecodeString(s)
		try(textHex, b, err)
	}
	if len(s) >= 4 {
		if len(s)%4 == 0 {
			b, err := base64.StdEncoding.DecodeString(s)
			try(textBase64, b, err)
		} else {
			b, err := base64.RawStdEncoding.DecodeString(s)
			try(textBase64Raw, b, err)
		}
	}
	if a, err := netip.ParseAddrPort(s); err == nil {
		b, err := a.MarshalBinary()
		try(textAddrPort, b, err)
	}
	return best
}

// unpackText is the string packText packed into b; for a form this build
// does not know, nothing.
func unpackText(b []byte) string {
	if len(b) == 0 {
		return ""
	}
	v := b[1:]
	switch b[0] {
	case textRaw:
		return string(v)
	case textUUID:
		if len(v) == 16 {
			return formatUUID(v)
		}
	case textHex:
		return hex.EncodeToString(v)
	case textBase64:
		return base64.StdEncoding.EncodeToString(v)
	case textBase64Raw:
		return base64.RawStdEncoding.EncodeToString(v)
	case textAddrPort:
		var a netip.AddrPort
		if a.UnmarshalBinary(v) == nil && a.IsValid() {
			return a.String()
		}
	}
	return ""
}

func parseUUID(s string) ([]byte, error) {
	if s[8] != '-' || s[13] != '-' || s[18] != '-' || s[23] != '-' {
		return nil, errCompact
	}
	return hex.DecodeString(s[:8] + s[9:13] + s[14:18] + s[19:23] + s[24:])
}

func formatUUID(b []byte) string {
	h := hex.EncodeToString(b)
	return h[:8] + "-" + h[8:12] + "-" + h[12:16] + "-" + h[16:20] + "-" + h[20:]
}

// cwriter appends fields; a zero value is left out, as JSON's omitempty.
type cwriter struct{ b []byte }

func (w *cwriter) field(tag byte, v []byte) {
	w.b = append(w.b, tag)
	w.b = binary.AppendUvarint(w.b, uint64(len(v)))
	w.b = append(w.b, v...)
}
func (w *cwriter) uint(tag byte, v uint64) {
	if v != 0 {
		w.field(tag, binary.AppendUvarint(nil, v))
	}
}
func (w *cwriter) int(tag byte, v int64) {
	if v != 0 {
		w.field(tag, binary.AppendVarint(nil, v))
	}
}
func (w *cwriter) text(tag byte, s string) {
	if s != "" {
		w.field(tag, packText(s))
	}
}
func (w *cwriter) texts(tag byte, list []string) {
	if len(list) == 0 {
		return
	}
	var b []byte
	for _, s := range list {
		p := packText(s)
		b = binary.AppendUvarint(b, uint64(len(p)))
		b = append(b, p...)
	}
	w.field(tag, b)
}
func (w *cwriter) bytes(tag byte, v []byte) {
	if len(v) > 0 {
		w.field(tag, v)
	}
}

// fields calls f with each field of b in turn.
func fields(b []byte, f func(tag byte, v []byte) error) error {
	for len(b) > 0 {
		tag := b[0]
		n, k := binary.Uvarint(b[1:])
		if k <= 0 || n > uint64(len(b)-1-k) {
			return errCompact
		}
		v := b[1+k : 1+k+int(n)]
		b = b[1+k+int(n):]
		if err := f(tag, v); err != nil {
			return err
		}
	}
	return nil
}

func cuint(v []byte) (uint64, error) {
	n, k := binary.Uvarint(v)
	if k != len(v) {
		return 0, errCompact
	}
	return n, nil
}
func cint(v []byte) (int64, error) {
	n, k := binary.Varint(v)
	if k != len(v) {
		return 0, errCompact
	}
	return n, nil
}
func ctexts(v []byte) ([]string, error) {
	var out []string
	for len(v) > 0 {
		n, k := binary.Uvarint(v)
		if k <= 0 || n > uint64(len(v)-k) {
			return nil, errCompact
		}
		out = append(out, unpackText(v[k:k+int(n)]))
		v = v[k+int(n):]
	}
	return out, nil
}

// encodeCompact is v in the compact form, without its network and ends.
func encodeCompact(v message) []byte {
	w := cwriter{b: []byte{compactMagic}}
	w.int(cVersion, int64(v.Version))
	w.int(cMin, int64(v.Min))
	w.int(cMax, int64(v.Max))
	w.int(cRevision, v.Revision)
	if i := typeNumber(v.Type); i > 0 {
		w.uint(cType, uint64(i))
	} else {
		w.text(cTypeText, v.Type)
	}
	w.text(cNonce, v.Nonce)
	w.text(cToken, v.Token)
	w.uint(cGeneration, v.Generation)
	w.uint(cProbe, v.Probe)
	w.uint(cSequence, v.Sequence)
	w.uint(cFlags, boolBit(v.Reclaim)*fReclaim|boolBit(v.NoAck)*fNoAck|boolBit(v.Direct)*fDirect|
		boolBit(v.Trial)*fTrial|boolBit(v.LargeFrames)*fLargeFrames)
	if n := v.Notice; n != nil {
		var s cwriter
		s.text(1, n.Member)
		s.text(2, n.Owner)
		s.uint(3, n.Seq)
		s.uint(4, n.Refresh)
		s.int(5, n.Generation)
		s.int(6, n.LeaseMs)
		s.text(7, n.MSig)
		s.text(8, n.OSig)
		w.field(cNotice, s.b)
	}
	w.text(cMSig, v.MSig)
	if c := v.Claim; c != nil {
		var s cwriter
		s.text(1, c.Owner)
		s.uint(2, c.Seq)
		s.text(3, c.MSig)
		w.field(cClaim, s.b)
	}
	if o := v.Offer; o != nil {
		var s cwriter
		s.text(1, o.From)
		s.text(2, o.To)
		s.text(3, o.Session)
		s.uint(4, o.Gen)
		s.text(5, o.Ack)
		s.uint(6, boolBit(o.Reply))
		s.texts(7, o.Candidates)
		s.int(8, int64(o.Hops))
		s.text(9, o.Sig)
		w.field(cOffer, s.b)
	}
	if p := v.Punch; p != nil {
		var s cwriter
		s.text(1, p.From)
		s.text(2, p.To)
		s.text(3, p.Session)
		s.uint(4, p.Attempt)
		s.uint(5, boolBit(p.Opened))
		s.int(6, int64(p.Hops))
		s.uint(7, boolBit(p.Probe))
		s.text(8, p.Sig)
		w.field(cPunch, s.b)
	}
	if r := v.Reach; r != nil {
		var s cwriter
		s.text(1, r.ID)
		s.text(2, r.Target)
		s.uint(3, boolBit(r.Seen))
		s.int(4, int64(r.Others))
		s.texts(5, r.Linked)
		w.field(cReach, s.b)
	}
	w.bytes(cAdvert, v.Advert)
	w.text(cAdvertCompact, v.AdvertCompact)
	w.bytes(cAdvertSig, v.AdvertSig)
	w.text(cEcho, v.Echo)
	w.text(cObserved, v.Observed)
	return w.b
}

func typeNumber(t string) int {
	for i, s := range compactTypes {
		if s == t {
			return i + 1
		}
	}
	return 0
}

func boolBit(b bool) uint64 {
	if b {
		return 1
	}
	return 0
}

// decodeCompact reads a compact message from peer to self in network; it
// checks the envelope as decode does.
func decodeCompact(payload []byte, network, peer, self string) (message, error) {
	m := message{Network: network, From: peer, To: self}
	if len(payload) == 0 || payload[0] != compactMagic {
		return m, errCompact
	}
	err := fields(payload[1:], func(tag byte, v []byte) error {
		var err error
		var n int64
		var u uint64
		switch tag {
		case cVersion:
			n, err = cint(v)
			m.Version = int(n)
		case cMin:
			n, err = cint(v)
			m.Min = int(n)
		case cMax:
			n, err = cint(v)
			m.Max = int(n)
		case cRevision:
			m.Revision, err = cint(v)
		case cType:
			u, err = cuint(v)
			if u >= 1 && u <= uint64(len(compactTypes)) {
				m.Type = compactTypes[u-1]
			}
		case cTypeText:
			m.Type = unpackText(v)
		case cNonce:
			m.Nonce = unpackText(v)
		case cToken:
			m.Token = unpackText(v)
		case cGeneration:
			m.Generation, err = cuint(v)
		case cProbe:
			m.Probe, err = cuint(v)
		case cSequence:
			m.Sequence, err = cuint(v)
		case cFlags:
			u, err = cuint(v)
			m.Reclaim, m.NoAck, m.Direct, m.Trial, m.LargeFrames = u&fReclaim != 0, u&fNoAck != 0, u&fDirect != 0, u&fTrial != 0, u&fLargeFrames != 0
		case cNotice:
			m.Notice = &Notice{}
			err = decodeNotice(v, m.Notice)
		case cMSig:
			m.MSig = unpackText(v)
		case cClaim:
			m.Claim = &SignedClaim{}
			err = decodeClaim(v, m.Claim)
		case cOffer:
			m.Offer = &Offer{}
			err = decodeOffer(v, m.Offer)
		case cPunch:
			m.Punch = &PunchState{}
			err = decodePunch(v, m.Punch)
		case cReach:
			m.Reach = &Reach{}
			err = decodeReach(v, m.Reach)
		case cAdvert:
			m.Advert = append([]byte(nil), v...)
		case cAdvertCompact:
			m.AdvertCompact = unpackText(v)
		case cAdvertSig:
			m.AdvertSig = append([]byte(nil), v...)
		case cEcho:
			m.Echo = unpackText(v)
		case cObserved:
			m.Observed = unpackText(v)
		}
		return err
	})
	if err == nil && (m.Version <= 0 || m.From == "" || m.To == "" || m.Network == "" || m.Revision <= 0) {
		err = errors.New("invalid control envelope")
	}
	return m, err
}

func decodeNotice(b []byte, n *Notice) error {
	return fields(b, func(tag byte, v []byte) (err error) {
		switch tag {
		case 1:
			n.Member = unpackText(v)
		case 2:
			n.Owner = unpackText(v)
		case 3:
			n.Seq, err = cuint(v)
		case 4:
			n.Refresh, err = cuint(v)
		case 5:
			n.Generation, err = cint(v)
		case 6:
			n.LeaseMs, err = cint(v)
		case 7:
			n.MSig = unpackText(v)
		case 8:
			n.OSig = unpackText(v)
		}
		return err
	})
}

func decodeClaim(b []byte, c *SignedClaim) error {
	return fields(b, func(tag byte, v []byte) (err error) {
		switch tag {
		case 1:
			c.Owner = unpackText(v)
		case 2:
			c.Seq, err = cuint(v)
		case 3:
			c.MSig = unpackText(v)
		}
		return err
	})
}

func decodeOffer(b []byte, o *Offer) error {
	return fields(b, func(tag byte, v []byte) (err error) {
		var u uint64
		var n int64
		switch tag {
		case 1:
			o.From = unpackText(v)
		case 2:
			o.To = unpackText(v)
		case 3:
			o.Session = unpackText(v)
		case 4:
			o.Gen, err = cuint(v)
		case 5:
			o.Ack = unpackText(v)
		case 6:
			u, err = cuint(v)
			o.Reply = u != 0
		case 7:
			o.Candidates, err = ctexts(v)
		case 8:
			n, err = cint(v)
			o.Hops = int(n)
		case 9:
			o.Sig = unpackText(v)
		}
		return err
	})
}

func decodePunch(b []byte, p *PunchState) error {
	return fields(b, func(tag byte, v []byte) (err error) {
		var u uint64
		var n int64
		switch tag {
		case 1:
			p.From = unpackText(v)
		case 2:
			p.To = unpackText(v)
		case 3:
			p.Session = unpackText(v)
		case 4:
			p.Attempt, err = cuint(v)
		case 5:
			u, err = cuint(v)
			p.Opened = u != 0
		case 6:
			n, err = cint(v)
			p.Hops = int(n)
		case 7:
			u, err = cuint(v)
			p.Probe = u != 0
		case 8:
			p.Sig = unpackText(v)
		}
		return err
	})
}

func decodeReach(b []byte, r *Reach) error {
	return fields(b, func(tag byte, v []byte) (err error) {
		var u uint64
		var n int64
		switch tag {
		case 1:
			r.ID = unpackText(v)
		case 2:
			r.Target = unpackText(v)
		case 3:
			u, err = cuint(v)
			r.Seen = u != 0
		case 4:
			n, err = cint(v)
			r.Others = int(n)
		case 5:
			r.Linked, err = ctexts(v)
		}
		return err
	})
}
