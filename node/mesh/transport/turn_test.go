package transport

import (
	"bytes"
	"context"
	"encoding/binary"
	"fmt"
	"net"
	"net/netip"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/pion/turn/v4"
)

func TestTURNPacketBoundaries(t *testing.T) {
	for _, kind := range []uint16{0x0001, 0x0101, 0x0111, 0x0003, 0x0004, 0x0008, 0x0009, 0x0016, 0x0017, 0x0103} {
		p := make([]byte, 20)
		binary.BigEndian.PutUint16(p, kind)
		binary.BigEndian.PutUint32(p[4:], stunCookie)
		want := kind == 3 || kind == 4 || kind == 8 || kind == 9 || kind == 0x16
		if isTURN(p) != want {
			t.Errorf("method %x", kind)
		}
		p[3] = 4
		if isTURN(p) {
			t.Errorf("bad length %x", kind)
		}
		p[3], p[4] = 0, 0
		if isTURN(p) {
			t.Errorf("bad cookie %x", kind)
		}
	}
	for _, ch := range []uint16{0x4000, 0x4f42, 0x7fff} {
		p := []byte{0, 0, 0, 1, 42, 0, 0, 0}
		binary.BigEndian.PutUint16(p, ch)
		if !isTURN(p) || !isTURN(p[:5]) || isTURN(p[:4]) || isTURN(p[:6]) || isTURN(append(p, 0)) {
			t.Errorf("channel %x", ch)
		}
	}
	reflect := make([]byte, reflectSize)
	copy(reflect, reflectMagic)
	for _, p := range [][]byte{nil, []byte("OB"), reflect, packet4(), append([]byte(preamble+"\x00"), packet4()...),
		append([]byte(preamble+"\x01"), packet4()...), {0x80, 0, 0, 0}, {0x3f, 0xff, 0, 0}, append([]byte("OBR1"), make([]byte, 0x5231)...)} {
		if isTURN(p) {
			t.Fatalf("misclassified packet of length %d", len(p))
		}
	}
}

func localTURN(t *testing.T, port int, user, password string) *turn.Client {
	t.Helper()
	pc, err := net.ListenPacket("udp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { pc.Close() })
	client, err := turn.NewClient(&turn.ClientConfig{Conn: pc, TURNServerAddr: fmt.Sprintf("127.0.0.1:%d", port), Username: user, Password: password, RTO: 50 * time.Millisecond})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(client.Close)
	if err = client.Listen(); err != nil {
		t.Fatal(err)
	}
	return client
}

func TestScopedTURNOnMeshListener(t *testing.T) {
	port := freePort(t, "udp")
	ip := netip.MustParseAddr("127.0.0.1")
	cfg := TURNOptions{Key: strings.Repeat("a", 64), Address: ip, Prefix: netip.MustParsePrefix("127.0.0.0/24"), Routes: []netip.Prefix{netip.MustParsePrefix("10.2.0.0/16")}}
	opt := Options{ListenUDP: port, STUNServer: true, Reflector: true}
	b := newBind(t, opt)
	openBind(t, b)
	u := b.run.udp
	if u.turn.Load() != nil {
		t.Fatal("legacy STUN started TURN without a key")
	}
	opt.TURN = cfg
	if err := b.Reconfigure(opt); err != nil {
		t.Fatal(err)
	}
	srv := u.turn.Load()
	if srv == nil {
		t.Fatal("missing TURN listener")
	}
	user := fmt.Sprintf("%d:0123456789abcdef01234567:", time.Now().Unix()+900)
	if _, ok := cfg.grant(user + "10.2.3.4"); !ok {
		t.Fatal("gateway target not accepted")
	}
	for _, name := range []string{"0:0123456789abcdef01234567:127.0.0.1", user + "8.8.8.8", user + "10.3.0.1"} {
		if _, err := localTURN(t, port, name, cfg.password(name)).Allocate(); err == nil {
			t.Fatalf("accepted %s", name)
		}
	}
	user += ip.String()
	if _, err := localTURN(t, port, user, "wrong").Allocate(); err == nil {
		t.Fatal("accepted wrong password")
	}
	client := localTURN(t, port, user, cfg.password(user))
	conn, err := client.Allocate()
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	if conn.LocalAddr().(*net.UDPAddr).IP.String() != ip.String() {
		t.Fatal(conn.LocalAddr())
	}
	for _, host := range []string{"8.8.8.8", "127.0.0.2", "10.2.3.4"} {
		if err := client.CreatePermission(&net.UDPAddr{IP: net.ParseIP(host), Port: 4200}); err == nil {
			t.Fatalf("permitted %s", host)
		}
	}
	peer, err := net.ListenPacket("udp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer peer.Close()
	if err = client.CreatePermission(peer.LocalAddr()); err != nil {
		t.Fatal(err)
	}
	if err = b.Reconfigure(opt); err != nil || u.turn.Load() != srv {
		t.Fatal("ordinary reconfigure lost the allocation", err)
	}
	for i := 0; i < 3; i++ {
		body := bytes.Repeat([]byte{byte(i + 1)}, 1201)
		peer.SetDeadline(time.Now().Add(2 * time.Second))
		conn.SetReadDeadline(time.Now().Add(2 * time.Second))
		if _, err = conn.WriteTo(body, peer.LocalAddr()); err != nil {
			t.Fatal(err)
		}
		buf := make([]byte, 2048)
		n, from, err := peer.ReadFrom(buf)
		if err != nil || from.String() != conn.LocalAddr().String() || !bytes.Equal(buf[:n], body) {
			t.Fatal("to peer", n, from, err)
		}
		if _, err = peer.WriteTo(buf[:n], from); err != nil {
			t.Fatal(err)
		}
		n, from, err = conn.ReadFrom(buf)
		if err != nil || !bytes.Equal(buf[:n], body) {
			t.Fatal("to client", n, from, err)
		}
	}
	observer := newBind(t, Options{ListenUDP: freePort(t, "udp")})
	openBind(t, observer)
	for _, on := range []bool{true, false} {
		if !on {
			opt.TURN = TURNOptions{}
			if err = b.Reconfigure(opt); err != nil || u.turn.Load() != nil {
				t.Fatal("TURN not stopped", err)
			}
			select {
			case <-srv.done:
			default:
				t.Fatal("server not closed")
			}
			probe, err := net.ListenPacket("udp4", conn.LocalAddr().String())
			if err != nil {
				t.Fatal("relay port still busy at return", err)
			}
			probe.Close()
		}
		ctx, cancel := context.WithTimeout(context.Background(), time.Second)
		_, err = observer.STUN(ctx, netip.AddrPortFrom(ip, uint16(port)))
		cancel()
		if err != nil {
			t.Fatal("STUN lost", err)
		}
	}
}

func TestTURNLimitsAreIndependent(t *testing.T) {
	c := turnConn{queue: make(chan turnPacket, 256)}
	from := netip.MustParseAddrPort("192.0.2.1:9999")
	for i := 0; i < 100; i++ {
		c.enqueue([]byte{0, 3, 0, 0}, from)
	}
	if len(c.queue) != 64 {
		t.Fatal(len(c.queue))
	}
	c.enqueue([]byte{0x40, 1, 0, 0}, from)
	if len(c.queue) != 64 {
		t.Fatal("unallocated channel queued")
	}
	c.grants = map[netip.AddrPort]turnGrant{from: {expires: time.Now().Unix() + 60}}
	c.enqueue([]byte{0x40, 1, 0, 0}, from)
	if len(c.queue) != 65 {
		t.Fatal("control traffic starved data")
	}
}

func TestTURNBurstOwnsPackets(t *testing.T) {
	ip := netip.MustParseAddr("127.0.0.1")
	b := newBind(t, Options{ListenUDP: freePort(t, "udp"), STUNServer: true, TURN: TURNOptions{Key: strings.Repeat("f", 64), Address: ip, Prefix: netip.MustParsePrefix("127.0.0.0/24")}})
	openBind(t, b)
	src := netip.AddrPortFrom(ip, 2345)
	c := turnConn{queue: make(chan turnPacket, cap(b.run.udp.turn.Load().queue)), grants: map[netip.AddrPort]turnGrant{src: {expires: time.Now().Unix() + 60}}}
	p := make([]byte, 1200)
	p[0] = 0x40
	for i := range 336 {
		binary.BigEndian.PutUint16(p[4:], uint16(i))
		c.enqueue(p, src)
	}
	if len(c.queue) != 336 {
		t.Fatal("short burst lost", len(c.queue))
	}
	for i := range 336 {
		n, _, err := c.ReadFrom(p)
		if err != nil || n != 1200 || int(binary.BigEndian.Uint16(p[4:])) != i {
			t.Fatal("aliased packet", i)
		}
	}
}

type lockCheckConn struct {
	net.PacketConn
	mu     *sync.Mutex
	locked bool
}

func (c *lockCheckConn) Close() error {
	if c.mu.TryLock() {
		c.mu.Unlock()
	} else {
		c.locked = true
	}
	return c.PacketConn.Close()
}

func TestTURNCloseAndAddrSafety(t *testing.T) {
	c := &turnConn{done: make(chan struct{}), grants: map[netip.AddrPort]turnGrant{}}
	l := turnListener{c}
	_ = l.Close()
	_ = l.Close()
	_ = c.Close()
	_ = c.Close()

	tcp := &net.TCPAddr{IP: net.IPv4(127, 0, 0, 1), Port: 1234}
	for _, bad := range []net.Addr{nil, tcp, (*net.UDPAddr)(nil)} {
		if _, ok := c.auth("u", turnRealm, bad); ok {
			t.Fatalf("auth accepted %T", bad)
		}
		c.created(bad, nil, "", "u", turnRealm, nil, 0)
		c.deleted(bad, nil, "", "u", turnRealm)
		if c.permit(bad, net.IPv4(127, 0, 0, 1)) {
			t.Fatalf("permit accepted %T", bad)
		}
		if _, err := c.WriteTo([]byte{0x40, 0, 0, 1, 0}, bad); err == nil {
			t.Fatalf("WriteTo accepted %T", bad)
		}
	}
}

func TestTURNTeardownRunsOutsideBindMutex(t *testing.T) {
	ip := netip.MustParseAddr("127.0.0.1")
	cfg := TURNOptions{Key: strings.Repeat("b", 64), Address: ip, Prefix: netip.MustParsePrefix("127.0.0.0/24")}
	opt := Options{ListenUDP: freePort(t, "udp"), STUNServer: true, Reflector: true, TURN: cfg}
	b := newBind(t, opt)
	openBind(t, b)

	probe := func() *lockCheckConn {
		srv := b.run.udp.turn.Load()
		if srv == nil {
			t.Fatal("missing TURN server")
		}
		pc, err := net.ListenPacket("udp4", "127.0.0.1:0")
		if err != nil {
			t.Fatal(err)
		}
		chk := &lockCheckConn{PacketConn: pc, mu: &b.mu}
		srv.relays.mu.Lock()
		srv.relays.live[&relaySocket{PacketConn: chk, owner: &srv.relays}] = struct{}{}
		srv.relays.mu.Unlock()
		return chk
	}

	chkReconf := probe()
	optOff := opt
	optOff.TURN = TURNOptions{}
	if err := b.Reconfigure(optOff); err != nil {
		t.Fatal(err)
	}
	if chkReconf.locked {
		t.Fatal("Reconfigure tore down TURN while holding Bind.mu")
	}

	if err := b.Reconfigure(opt); err != nil {
		t.Fatal(err)
	}
	chkClose := probe()
	if err := b.Close(); err != nil {
		t.Fatal(err)
	}
	if chkClose.locked {
		t.Fatal("Close tore down TURN while holding Bind.mu")
	}
}
