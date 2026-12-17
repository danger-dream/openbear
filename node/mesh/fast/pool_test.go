package fast

import (
	"context"
	"errors"
	"net"
	"net/netip"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func acceptDiscardLoop(t *testing.T) (string, func()) {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	var mu sync.Mutex
	var accepted []net.Conn
	done := make(chan struct{})
	go func() {
		defer close(done)
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			mu.Lock()
			accepted = append(accepted, c)
			mu.Unlock()
		}
	}()
	stop := func() {
		_ = ln.Close()
		<-done
		mu.Lock()
		for _, c := range accepted {
			_ = c.Close()
		}
		mu.Unlock()
	}
	return ln.Addr().String(), stop
}

func drainPoolIdle(p *pool, peer string) {
	p.mu.Lock()
	if e := p.peers[peer]; e != nil {
		for _, x := range e.idle {
			_ = x.c.Close()
		}
		e.idle = nil
	}
	p.mu.Unlock()
}

func waitPoolDialingDone(t *testing.T, p *pool, peer string) {
	t.Helper()
	waitFor(t, "pool dialing to settle", 2*time.Second, func() bool {
		p.mu.Lock()
		defer p.mu.Unlock()
		e := p.peers[peer]
		return e == nil || (e.dialing == 0 && !e.directProbing)
	})
}

func TestPoolDirectHoldAndSingleFlightRecovery(t *testing.T) {
	serverAddr, stopServer := acceptDiscardLoop(t)
	defer stopServer()

	offsetNano := atomic.Int64{}
	advance := func(d time.Duration) {
		offsetNano.Add(int64(d))
	}

	p := newPool()
	defer p.close()
	p.now = func() time.Time { return time.Now().Add(time.Duration(offsetNano.Load())) }

	const (
		directAddr = "203.0.113.9:52003"
		meshIP     = "100.96.0.9"
		meshPort   = 52003
	)
	meshAddr := netip.AddrPortFrom(netip.MustParseAddr(meshIP), meshPort).String()

	var (
		directOK    atomic.Bool
		directDials atomic.Int32
		meshDials   atomic.Int32
		holdProbe   atomic.Bool
		probeIn     = make(chan struct{}, 4)
		probeOut    = make(chan struct{})
	)
	p.dial = func(ctx context.Context, addr string) (*net.TCPConn, error) {
		switch addr {
		case directAddr:
			directDials.Add(1)
			if holdProbe.Load() {
				select {
				case probeIn <- struct{}{}:
				default:
				}
				select {
				case <-probeOut:
				case <-ctx.Done():
					return nil, ctx.Err()
				}
			}
			if !directOK.Load() {
				time.Sleep(80 * time.Millisecond)
				return nil, errors.New("direct timed out")
			}
		case meshAddr:
			meshDials.Add(1)
		default:
			return nil, errors.New("unexpected addr " + addr)
		}
		var d net.Dialer
		c, err := d.DialContext(ctx, "tcp", serverAddr)
		if err != nil {
			return nil, err
		}
		return c.(*net.TCPConn), nil
	}

	cfg := &Config{
		MeshPort: meshPort,
		Nodes: map[string]netip.Addr{
			"A": netip.MustParseAddr("100.96.0.38"),
			"B": netip.MustParseAddr(meshIP),
		},
		Next: map[string]string{"B": directAddr},
	}
	p.configure(cfg, "A")

	// Initial connection tries direct (~80ms), fails, falls back to mesh (<5ms), and arms hold.
	c1, err := p.get("B")
	if err != nil {
		t.Fatalf("initial get: %v", err)
	}
	_ = c1.Close()
	waitPoolDialingDone(t, p, "B")

	st := p.status()
	if len(st) != 1 || !st[0].ViaMesh || st[0].Target != meshAddr {
		t.Fatalf("status after fallback: %+v", st)
	}
	// RTT must reflect only the winning mesh leg (<20ms), not the 80ms failed direct leg.
	if st[0].RTTMs >= 40 {
		t.Fatalf("rtt polluted by failed direct dial: %+v", st[0])
	}

	// Within peerDirectHold, draining the pool and bursting get() must not dial direct.
	beforeDirect := directDials.Load()
	for range 8 {
		drainPoolIdle(p, "B")
		c, err := p.get("B")
		if err != nil {
			t.Fatalf("burst get during hold: %v", err)
		}
		_ = c.Close()
	}
	waitPoolDialingDone(t, p, "B")
	if got := directDials.Load(); got != beforeDirect {
		t.Fatalf("direct dialed during hold: before=%d after=%d", beforeDirect, got)
	}

	// Once peerDirectHold elapses and idle is empty, foreground get() must return
	// over mesh without stalling while exactly one background dial probes direct.
	drainPoolIdle(p, "B")
	holdProbe.Store(true)
	advance(peerDirectHold + time.Second)
	beforeDirect = directDials.Load()

	fgDone := make(chan error, 1)
	go func() {
		c, err := p.get("B")
		if c != nil {
			_ = c.Close()
		}
		fgDone <- err
	}()
	select {
	case err := <-fgDone:
		if err != nil {
			t.Fatalf("foreground get at hold expiry: %v", err)
		}
	case <-time.After(300 * time.Millisecond):
		t.Fatal("foreground get stalled waiting on background direct probe")
	}

	<-probeIn
	time.Sleep(30 * time.Millisecond)
	if probes := directDials.Load() - beforeDirect; probes != 1 {
		t.Fatalf("expected single-flight direct probe, got %d concurrent direct dials", probes)
	}
	holdProbe.Store(false)
	close(probeOut)
	waitPoolDialingDone(t, p, "B")

	// When direct recovers after the next hold window, tidy/fill switches the
	// pool back to direct and evicts stale viaMesh idle connections.
	directOK.Store(true)
	advance(poolMaxAge + peerDirectHold + time.Second)
	p.tidy()
	waitFor(t, "pool to recover to direct", time.Second, func() bool {
		st := p.status()
		return len(st) == 1 && !st[0].ViaMesh && st[0].Target == directAddr && st[0].Ready >= poolMin
	})
	waitPoolDialingDone(t, p, "B")
	p.mu.Lock()
	for _, x := range p.peers["B"].idle {
		if x.viaMesh {
			p.mu.Unlock()
			t.Fatal("stale viaMesh connection remained in idle pool after direct recovery")
		}
	}
	p.mu.Unlock()
}

func TestPoolConfigureAndMeshFailureBypassDirectHold(t *testing.T) {
	serverAddr, stopServer := acceptDiscardLoop(t)
	defer stopServer()

	p := newPool()
	defer p.close()

	var (
		directDead atomic.Bool
		meshDead   atomic.Bool
	)
	directDead.Store(true)

	const (
		directOld = "203.0.113.9:52003"
		directNew = "203.0.113.9:52004"
		meshIP    = "100.96.0.9"
	)
	meshOld := netip.AddrPortFrom(netip.MustParseAddr(meshIP), 52003).String()

	p.dial = func(ctx context.Context, addr string) (*net.TCPConn, error) {
		switch addr {
		case directOld:
			if directDead.Load() {
				return nil, errors.New("52003 dropped")
			}
		case directNew:
		case meshOld:
			if meshDead.Load() {
				return nil, errors.New("mesh down")
			}
		default:
			return nil, errors.New("unexpected " + addr)
		}
		var d net.Dialer
		c, err := d.DialContext(ctx, "tcp", serverAddr)
		if err != nil {
			return nil, err
		}
		return c.(*net.TCPConn), nil
	}

	nodes := map[string]netip.Addr{
		"A": netip.MustParseAddr("100.96.0.38"),
		"B": netip.MustParseAddr(meshIP),
	}
	p.configure(&Config{MeshPort: 52003, Nodes: nodes, Next: map[string]string{"B": directOld}}, "A")

	c, err := p.get("B")
	if err != nil {
		t.Fatal(err)
	}
	_ = c.Close()
	waitPoolDialingDone(t, p, "B")

	// If mesh suddenly fails while direct is in hold, dialPeer still tries direct
	// as a fallback before failing.
	drainPoolIdle(p, "B")
	meshDead.Store(true)
	directDead.Store(false)
	c, err = p.get("B")
	if err != nil {
		t.Fatalf("get when mesh failed but direct recovered during hold: %v", err)
	}
	_ = c.Close()
	waitPoolDialingDone(t, p, "B")
	if st := p.status(); len(st) != 1 || st[0].ViaMesh {
		t.Fatalf("expected recovery to direct, got %+v", st)
	}

	// Re-arm hold on 52003, then reconfigure B to 52004: hold must reset at once.
	meshDead.Store(false)
	directDead.Store(true)
	drainPoolIdle(p, "B")
	c, err = p.get("B")
	if err != nil {
		t.Fatal(err)
	}
	_ = c.Close()
	waitPoolDialingDone(t, p, "B")
	if st := p.status(); !st[0].ViaMesh {
		t.Fatalf("expected viaMesh before reconfigure: %+v", st)
	}

	p.configure(&Config{
		MeshPort:  52003,
		MeshPorts: map[string]int{"B": 52004},
		Nodes:     nodes,
		Next:      map[string]string{"B": directNew},
	}, "A")
	c, err = p.get("B")
	if err != nil {
		t.Fatalf("get after port change: %v", err)
	}
	_ = c.Close()
	waitPoolDialingDone(t, p, "B")
	if st := p.status(); len(st) != 1 || st[0].ViaMesh || st[0].Target != directNew {
		t.Fatalf("status after reconfigure to 52004: %+v", st)
	}
}

func TestGetDiscardsChangedTargetDuringDial(t *testing.T) {
	old, stopOld := acceptDiscardLoop(t)
	defer stopOld()
	next, stopNext := acceptDiscardLoop(t)
	defer stopNext()
	p := newPool()
	defer p.close()
	configure := func(addr string) {
		p.configure(&Config{Nodes: map[string]netip.Addr{"B": netip.MustParseAddr("127.0.0.1")}, Next: map[string]string{"B": addr}, MeshPort: 12001}, "A")
	}
	configure(old)
	entered := make(chan struct{}, poolMin*4)
	release := make(chan struct{})
	p.dial = func(ctx context.Context, addr string) (*net.TCPConn, error) {
		if addr == old {
			entered <- struct{}{}
			select {
			case <-release:
			case <-ctx.Done():
				return nil, ctx.Err()
			}
		}
		c, err := net.DialTimeout("tcp", addr, time.Second)
		if err != nil {
			return nil, err
		}
		return c.(*net.TCPConn), nil
	}
	done := make(chan string, 1)
	go func() {
		c, err := p.get("B")
		if err != nil {
			done <- err.Error()
			return
		}
		defer c.Close()
		done <- c.RemoteAddr().String()
	}()
	// Wait for the foreground dial as well as the initial background fill.
	for i := 0; i < poolMin*2+1; i++ {
		select {
		case <-entered:
		case <-time.After(2 * time.Second):
			t.Fatal("dial not started")
		}
	}
	configure(next)
	close(release)
	select {
	case address := <-done:
		if address != next {
			t.Errorf("got %s; want changed address", address)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("no dial result")
	}
}
