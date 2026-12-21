package mesh

import (
	"bytes"
	"encoding/binary"
	"net/netip"
	"testing"
	"time"
)

func TestUDPLimitLeavesTheFramingAndPadding(t *testing.T) {
	for _, tc := range []struct {
		mtu  int
		v6   bool
		want int
	}{
		{1500, false, 1412}, // more than the network's MTU: nothing held
		{1400, false, 1316}, // 1264 bytes end to end
		{1400, true, 1300},
		{1280, false, 1188},
		{300, false, minOwnMTU},
	} {
		if got := udpLimit(tc.mtu, tc.v6); got != tc.want {
			t.Errorf("udpLimit(%d, %v) = %d, want %d", tc.mtu, tc.v6, got, tc.want)
		}
		l := udpLimit(tc.mtu, tc.v6)
		if l == minOwnMTU {
			continue
		}
		// Its end-to-end payload, padded by either end, stays as it is, and
		// the packet, sealed and padded for the link, fits the interface.
		ip := 20
		if tc.v6 {
			ip = 40
		}
		if inner := l - e2eOverhead; inner%16 != 0 || ip+udpFraming+(l+15)&^15 > tc.mtu {
			t.Errorf("mtu %d: %d does not fit", tc.mtu, l)
		}
	}
}

// A node sends its own packets up to the network's MTU whatever its
// interface takes, while TCP keeps to what that interface sends whole.
func TestOwnMTUIsTheNetworksAndTCPWhatGoesWhole(t *testing.T) {
	for _, tc := range []struct{ network, iface, mss int }{
		{1392, 1500, 0},
		{1392, 1460, 1288},
		{1392, 1400, 1224},
		{1392, 1280, 1096}, // a VM on a 1280-byte Docker network
		{1280, 1200, 1016},
	} {
		c := &Config{Network: Network{MTU: tc.network}}
		if l := udpLimit(tc.iface, false); l < tc.network {
			c.underlay = underlay{iface: "eth0", mtu: tc.iface, limit: l}
		}
		if own, mss := c.ownMTU(), c.tcpMSS(); own != tc.network || mss != tc.mss {
			t.Errorf("network %d, eth0 %d: own %d, MSS %d; want %d, %d", tc.network, tc.iface, own, mss, tc.network, tc.mss)
		}
	}
}

// This node's own packets are held to what its interface takes; what it
// forwards for others, to the network's MTU, and large paths keep theirs.
func TestOwnMTUHoldsOwnPacketsNotForwarded(t *testing.T) {
	p := newPaths(1400)
	p.configure(false, 1400, 1316)
	v := p.view.Load()
	z := &e2eNode{id: "B"}
	if got := v.innerMTU(z, "X"); got != 1264 {
		t.Fatalf("own end to end: %d", got)
	}
	if got := v.innerMTU(&e2eNode{id: "X"}, "X"); got != 1264 {
		t.Fatalf("own to a neighbour: %d", got)
	}
	if got := v.linkMTU("X"); got != 1400 {
		t.Fatalf("forwarded: %d", got)
	}
	p.configure(true, 1400, 1316)
	p.update(map[string]bool{"X": true}, nil)
	if got := p.view.Load().innerMTU(&e2eNode{id: "X"}, "X"); got != largeInner {
		t.Fatalf("a large link: %d", got)
	}
}

func TestUnderlayOnlyCountsUDPPeersAndShortInterfaces(t *testing.T) {
	c := &Config{Network: Network{MTU: 1400}, Links: []Link{{Endpoint: "udp://127.0.0.1:9"}, {Endpoint: "tls://127.0.0.1:9"}, {}, {Endpoint: "udp://example.com:9"}},
		Entry: &Entry{Candidates: []Candidate{{Endpoint: "udp://127.0.0.2:9"}}}}
	// The loopback interface takes far more than the network's MTU.
	if u := underlayFor(c, "obmesh0"); u != (underlay{}) {
		t.Fatalf("loopback: %+v", u)
	}
	if a, ok := udpPeerAddr("udp://[::ffff:10.0.0.1]:51999"); !ok || a != netip.MustParseAddrPort("10.0.0.1:51999") {
		t.Fatalf("mapped address: %v %v", a, ok)
	}
	if _, ok := udpPeerAddr("tcp://10.0.0.1:52000"); ok {
		t.Fatal("a TCP endpoint")
	}
}

func TestUnderlayDescribesItForEvents(t *testing.T) {
	c := &Config{Network: Network{MTU: 1392}, underlay: underlay{iface: "Ethernet", mtu: 1280, limit: 1188}}
	if got := c.describeUnderlay(); got != "Ethernet 1280: this node's own packets past 1136 bytes in fragments and TCP within it, up to the network's 1340" {
		t.Fatal(got)
	}
	c.underlay = underlay{}
	if got := c.describeUnderlay(); got != "none: this node's own packets up to the network's 1340 bytes whole" {
		t.Fatal(got)
	}
}

// syn is a TCP SYN, or SYN-ACK, offering mss after pad no-ops, with a valid
// checksum.
func syn(src, dst netip.Addr, sport, dport, mss uint16, pad int, ack bool) []byte {
	opts := append(bytes.Repeat([]byte{1}, pad), 2, 4, byte(mss>>8), byte(mss), 4, 2)
	for len(opts)%4 != 0 {
		opts = append(opts, 0)
	}
	l4 := ports(sport, dport, 20+len(opts))
	l4[12] = byte((20+len(opts))/4) << 4
	l4[13] = 0x02
	if ack {
		l4[13] |= 0x10
	}
	copy(l4[20:], opts)
	b := packet(src, dst, protoTCP, 64, 1, 0, false, l4)
	binary.BigEndian.PutUint16(b[36:38], tcpSum(b))
	return b
}

// tcpSum is the checksum over b's TCP segment and pseudo-header: 0 for a
// valid one, the checksum to set for one whose field is 0.
func tcpSum(b []byte) uint16 {
	seg := b[20:]
	pseudo := append(append([]byte(nil), b[12:20]...), 0, protoTCP, byte(len(seg)>>8), byte(len(seg)))
	return checksum(append(pseudo, seg...))
}

// synMSS is the MSS b offers, 0 for none.
func synMSS(b []byte) int {
	tcp := b[20:]
	for i := 20; i+3 < int(tcp[12]>>4)*4; {
		switch tcp[i] {
		case 0:
			return 0
		case 1:
			i++
		case 2:
			return int(binary.BigEndian.Uint16(tcp[i+2:]))
		default:
			i += int(tcp[i+1])
		}
	}
	return 0
}

func TestClampMSS(t *testing.T) {
	a, z := netip.MustParseAddr("100.96.0.11"), netip.MustParseAddr("100.96.0.12")
	// The value at an even offset, at an odd one across two checksum words,
	// and past three no-ops.
	for _, pad := range []int{0, 1, 3} {
		b := syn(a, z, 40000, 80, 1300, pad, pad == 1)
		clampMSS(b, 1096)
		if synMSS(b) != 1096 || tcpSum(b) != 0 {
			t.Errorf("pad %d: MSS %d, checksum %#x", pad, synMSS(b), tcpSum(b))
		}
	}
	for name, b := range map[string][]byte{
		"an MSS below":  syn(a, z, 40000, 80, 1000, 0, false),
		"not a SYN":     func() []byte { b := syn(a, z, 40000, 80, 1300, 0, false); b[33] = 0x10; return b }(),
		"a fragment":    func() []byte { b := syn(a, z, 40000, 80, 1300, 0, false); b[6] = 0x20; return b }(),
		"not TCP":       packet(a, z, protoUDP, 64, 1, 0, false, ports(40000, 80, 40)),
		"short options": func() []byte { b := syn(a, z, 40000, 80, 1300, 0, false); b[32] = 5 << 4; return b }(),
	} {
		was := append([]byte(nil), b...)
		clampMSS(b, 1096)
		if !bytes.Equal(b, was) {
			t.Errorf("%s changed", name)
		}
	}
}

// With an MSS set, SYNs the OS sends into the mesh and those the mesh hands
// it offer no more; without one they go as they are.
func TestSYNsOfTheOSKeepToWhatGoesWhole(t *testing.T) {
	mt, ct, s, self := largeTUN(t, false, nil)
	z := netip.MustParseAddr("100.96.0.12")
	send := func(mss uint16) []byte {
		t.Helper()
		ct.Outbound <- syn(self, z, 40000, 80, mss, 0, false)
		var got []byte
		waitLarge(t, func() bool { got = s.tryDequeue(); return got != nil })
		return got
	}
	if got := send(1300); synMSS(got) != 1300 {
		t.Fatalf("no MSS set: %d", synMSS(got))
	}
	mt.mss.Store(1096)
	if got := send(1240); synMSS(got) != 1096 || tcpSum(got) != 0 {
		t.Fatalf("from the OS: MSS %d, checksum %#x", synMSS(got), tcpSum(got))
	}
	go mt.deliverInner([][]byte{syn(z, self, 80, 40000, 1300, 1, true)}, 0)
	select {
	case got := <-ct.Inbound:
		if synMSS(got) != 1096 || tcpSum(got) != 0 {
			t.Fatalf("to the OS: MSS %d, checksum %#x", synMSS(got), tcpSum(got))
		}
	case <-time.After(time.Second):
		t.Fatal("the SYN-ACK did not reach the OS")
	}
}
