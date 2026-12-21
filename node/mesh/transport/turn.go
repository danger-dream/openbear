package transport

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/binary"
	"net"
	"net/netip"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/pion/turn/v4"
)

const (
	turnRealm = "openbear"
	turnMTU   = 2048
)

// TURNOptions never includes a public relay address: the far end is a
// WireGuard peer or a machine on a subnet routed through one.
type TURNOptions struct {
	Key     string
	Address netip.Addr
	Prefix  netip.Prefix
	Routes  []netip.Prefix
}

func (o TURNOptions) equal(other TURNOptions) bool {
	return o.Key == other.Key && o.Address == other.Address && o.Prefix == other.Prefix && slices.Equal(o.Routes, other.Routes)
}

// Both OBM and OBR begin with a valid channel number. Their next two
// bytes as a length exceed the largest TURN packet we accept. An ordinary
// channel numbered 0x4f42 ("OB") still works, with or without UDP padding.
func isTURN(p []byte) bool {
	if len(p) < 4 || len(p) >= turnMTU {
		return false
	}
	if p[0]&0xc0 == 0x40 {
		n := 4 + int(binary.BigEndian.Uint16(p[2:4]))
		return len(p) == n || len(p) == (n+3)&^3
	}
	switch binary.BigEndian.Uint16(p) {
	case 0x0003, 0x0004, 0x0008, 0x0009, 0x0016: // Allocate, Refresh, CreatePermission, ChannelBind, Send
		return isSTUN(p)
	}
	return false
}

type turnPacket struct {
	from netip.AddrPort
	buf  *[turnMTU]byte
	n    int
}

var turnBuffers = sync.Pool{New: func() any { return new([turnMTU]byte) }}

// Pion tears allocations down asynchronously after its read loop exits.
// Own the sockets too, so a successful hot change is a port-release barrier.
type relaySockets struct {
	turn.RelayAddressGeneratorStatic
	mu   sync.Mutex
	live map[*relaySocket]struct{}
}

type relaySocket struct {
	net.PacketConn
	owner *relaySockets
}

func (r *relaySockets) AllocatePacketConn(network string, port int) (net.PacketConn, net.Addr, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.live == nil {
		return nil, nil, net.ErrClosed
	}
	pc, addr, err := r.RelayAddressGeneratorStatic.AllocatePacketConn(network, port)
	if err != nil {
		return nil, nil, err
	}
	conn := &relaySocket{pc, r}
	r.live[conn] = struct{}{}
	return conn, addr, nil
}

func (s *relaySocket) Close() error {
	r := s.owner
	r.mu.Lock()
	defer r.mu.Unlock()
	if _, ok := r.live[s]; !ok {
		return nil
	}
	delete(r.live, s)
	return s.PacketConn.Close()
}

func (r *relaySockets) close() {
	r.mu.Lock()
	defer r.mu.Unlock()
	for s := range r.live {
		_ = s.PacketConn.Close()
	}
	r.live = nil
}

type turnGrant struct {
	user    string
	target  netip.Addr
	expires int64
}

// AuthHandler runs *before* integrity verification. Only the allocation
// event, after verification, may associate a client with its signed target.
func (o TURNOptions) grant(user string) (turnGrant, bool) {
	stamp, tail, _ := strings.Cut(user, ":")
	nonce, host, _ := strings.Cut(tail, ":")
	expires, err := strconv.ParseInt(stamp, 10, 64)
	now := time.Now().Unix()
	if err != nil || expires <= now || expires > now+5*3600 || len(nonce) != 24 {
		return turnGrant{}, false
	}
	addr, err := netip.ParseAddr(host)
	if err != nil || !addr.Is4() || addr.IsUnspecified() || addr.IsMulticast() {
		return turnGrant{}, false
	}
	allowed := o.Prefix.Contains(addr) || slices.ContainsFunc(o.Routes, func(p netip.Prefix) bool { return p.Contains(addr) })
	return turnGrant{user, addr, expires}, allowed
}

func (o TURNOptions) password(user string) string {
	mac := hmac.New(sha256.New, []byte(o.Key))
	mac.Write([]byte(user))
	return base64.StdEncoding.EncodeToString(mac.Sum(nil))
}

// turnConn is Pion's view of the listener. It has its own bounded queue,
// limits and close signal; no server operation may close or set deadlines
// on the socket carrying the mesh.
type turnConn struct {
	socket           *udpSocket
	opt              TURNOptions
	queue            chan turnPacket
	done             chan struct{}
	doneOnce         sync.Once
	closeOnce        sync.Once
	server           *turn.Server
	relays           relaySockets
	mu               sync.Mutex
	grants           map[netip.AddrPort]turnGrant
	control, in, out reflectLimiter
}

func udpAddrPort(addr net.Addr) (netip.AddrPort, bool) {
	u, ok := addr.(*net.UDPAddr)
	if !ok || u == nil {
		return netip.AddrPort{}, false
	}
	ap := u.AddrPort()
	if !ap.IsValid() {
		return netip.AddrPort{}, false
	}
	return netip.AddrPortFrom(ap.Addr().Unmap(), ap.Port()), true
}

func (c *turnConn) closeDone() { c.doneOnce.Do(func() { close(c.done) }) }

func (c *turnConn) auth(user, realm string, addr net.Addr) ([]byte, bool) {
	if realm != turnRealm {
		return nil, false
	}
	from, ok := udpAddrPort(addr)
	if !ok {
		return nil, false
	}
	if _, ok := c.opt.grant(user); !ok {
		return nil, false
	}
	c.mu.Lock()
	g, active := c.grants[from]
	c.mu.Unlock()
	if active && g.user != user {
		return nil, false
	}
	return turn.GenerateAuthKey(user, realm, c.opt.password(user)), true
}

func (c *turnConn) quota(user, _ string, _ net.Addr) bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	if len(c.grants) >= 128 {
		return false
	}
	n := 0
	for _, g := range c.grants {
		if g.user == user {
			n++
		}
	}
	return n < 8
}

func (c *turnConn) created(addr, _ net.Addr, _, user, _ string, _ net.Addr, _ int) {
	from, ok := udpAddrPort(addr)
	if !ok {
		return
	}
	g, ok := c.opt.grant(user)
	if !ok {
		return
	}
	c.mu.Lock()
	c.grants[from] = g
	c.mu.Unlock()
}

func (c *turnConn) deleted(addr, _ net.Addr, _, user, _ string) {
	from, ok := udpAddrPort(addr)
	if !ok {
		return
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.grants[from].user == user {
		delete(c.grants, from)
	}
}

func (c *turnConn) permit(addr net.Addr, ip net.IP) bool {
	from, ok := udpAddrPort(addr)
	if !ok {
		return false
	}
	c.mu.Lock()
	g := c.grants[from]
	c.mu.Unlock()
	return g.expires > time.Now().Unix() && ip.Equal(g.target.AsSlice())
}

func (u *udpSocket) configureTURN(opt Options) {
	cfg := opt.TURN
	if !opt.STUNServer || opt.ListenUDP == 0 || len(cfg.Key) < 32 || !cfg.Address.Is4() || !cfg.Prefix.Contains(cfg.Address) {
		if old := u.turn.Swap(nil); old != nil {
			old.Close()
		}
		return
	}
	if old := u.turn.Load(); old != nil && old.opt.equal(cfg) {
		return
	}
	c := &turnConn{socket: u, opt: cfg, queue: make(chan turnPacket, 1024), done: make(chan struct{}), grants: make(map[netip.AddrPort]turnGrant)}
	if old := u.turn.Swap(nil); old != nil {
		old.Close()
	}
	c.relays.RelayAddressGeneratorStatic = turn.RelayAddressGeneratorStatic{Address: cfg.Address.String(), RelayAddress: cfg.Address.AsSlice()}
	c.relays.live = make(map[*relaySocket]struct{})
	server, err := turn.NewServer(turn.ServerConfig{
		Realm: turnRealm, AuthHandler: c.auth, QuotaHandler: c.quota, InboundMTU: turnMTU,
		EventHandler: turn.EventHandler{OnAllocationCreated: c.created, OnAllocationDeleted: c.deleted},
		PacketConnConfigs: []turn.PacketConnConfig{{PacketConn: turnListener{c}, PermissionHandler: c.permit,
			RelayAddressGenerator: &c.relays}},
	})
	if err != nil {
		c.Close()
		if opt.Logf != nil {
			opt.Logf("TURN unavailable: %v", err)
		}
		return
	}
	c.server = server
	u.turn.Store(c)
}

// The shared reader never waits for authentication, DNS or relay I/O.
func (c *turnConn) enqueue(p []byte, from netip.AddrPort) {
	if len(c.queue) == cap(c.queue) || len(p) < 4 || len(p) > turnMTU {
		return
	}
	now := time.Now()
	data := p[0]&0xc0 == 0x40 || binary.BigEndian.Uint16(p) == 0x0016
	c.mu.Lock()
	ok := false
	if data {
		ok = c.grants[from].expires > now.Unix() && c.in.take(from.Addr(), now, 8000, 32000)
	} else {
		ok = c.control.take(from.Addr(), now, 64, 1024)
	}
	c.mu.Unlock()
	if ok {
		buf := turnBuffers.Get().(*[turnMTU]byte)
		packet := turnPacket{from, buf, copy(buf[:], p)}
		select {
		case c.queue <- packet:
		default:
			turnBuffers.Put(buf)
		}
	}
}

func (c *turnConn) ReadFrom(p []byte) (int, net.Addr, error) {
	select {
	case <-c.done:
		return 0, nil, net.ErrClosed
	case packet := <-c.queue:
		n := copy(p, packet.buf[:packet.n])
		turnBuffers.Put(packet.buf)
		select {
		case <-c.done:
			return 0, nil, net.ErrClosed
		default:
		}
		return n, net.UDPAddrFromAddrPort(packet.from), nil
	}
}

func (c *turnConn) WriteTo(p []byte, addr net.Addr) (int, error) {
	select {
	case <-c.done:
		return 0, net.ErrClosed
	default:
	}
	to, ok := udpAddrPort(addr)
	if !ok {
		return 0, net.InvalidAddrError("non-UDP TURN address")
	}
	if len(p) >= 4 && (p[0]&0xc0 == 0x40 || binary.BigEndian.Uint16(p) == 0x0017) {
		now := time.Now()
		c.mu.Lock()
		ok := c.grants[to].expires > now.Unix() && c.out.take(to.Addr(), now, 8000, 32000)
		c.mu.Unlock()
		if !ok {
			return len(p), nil
		}
	}
	return c.socket.WriteToUDPAddrPort(p, to)
}

// Server.Close calls its listener's Close, never the shared mesh socket.
type turnListener struct{ *turnConn }

func (l turnListener) Close() error { l.closeDone(); return nil }

func (c *turnConn) Close() error {
	c.closeOnce.Do(func() {
		if c.server != nil {
			_ = c.server.Close()
		}
		c.closeDone()
		c.relays.close()
	})
	return nil
}
func (c *turnConn) LocalAddr() net.Addr              { return c.socket.LocalAddr() }
func (c *turnConn) SetDeadline(time.Time) error      { return nil }
func (c *turnConn) SetReadDeadline(time.Time) error  { return nil }
func (c *turnConn) SetWriteDeadline(time.Time) error { return nil }
