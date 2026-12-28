package fast

import (
	"context"
	"errors"
	"maps"
	"math"
	"net"
	"net/netip"
	"slices"
	"sync"
	"time"

	"openbear/node/mesh/bypass"
)

const (
	headerWait      = 60 * time.Second
	poolMin         = 2
	poolMax         = 16
	poolMaxAge      = 45 * time.Second
	poolIdle        = 5 * time.Minute
	peerDialTimeout = 3 * time.Second
	peerDownHold    = 5 * time.Second
	peerDirectHold  = 30 * time.Second
)

type pooledConn struct {
	c       *net.TCPConn
	at      time.Time
	target  string
	viaMesh bool
}

type peerTarget struct {
	direct string
	mesh   string
}

type peerPool struct {
	idle          []pooledConn
	want          int
	used          time.Time
	dialing       int
	gen           uint64
	directRetry   time.Time
	directProbing bool
	downAt        time.Time
	err           string
	target        string
	viaMesh       bool
	rtt           time.Duration
}

func (e *peerPool) sample(took time.Duration) {
	if e.rtt == 0 {
		e.rtt = took
	} else {
		e.rtt = (e.rtt*7 + took*3) / 10
	}
}

type pool struct {
	mu      sync.Mutex
	targets map[string]peerTarget
	peers   map[string]*peerPool
	closed  bool
	stop    chan struct{}
	ctx     context.Context
	cancel  context.CancelFunc
	now     func() time.Time
	dial    func(ctx context.Context, addr string) (*net.TCPConn, error)
}

func (p *pool) clock() time.Time {
	if p.now != nil {
		return p.now()
	}
	return time.Now()
}

func newPool() *pool {
	p := &pool{
		targets: map[string]peerTarget{},
		peers:   map[string]*peerPool{},
		stop:    make(chan struct{}),
	}
	p.ctx, p.cancel = context.WithCancel(context.Background())
	go p.maintain()
	return p
}

func (p *pool) close() {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.closed {
		return
	}
	p.closed = true
	p.cancel()
	close(p.stop)
	for _, e := range p.peers {
		for _, x := range e.idle {
			_ = x.c.Close()
		}
		e.idle = nil
	}
}

func (p *pool) configure(c *Config, selfID string) {
	next := map[string]peerTarget{}
	if c != nil {
		for id, addr := range c.Nodes {
			if id == selfID || !addr.IsValid() {
				continue
			}
			next[id] = peerTarget{
				direct: c.Next[id],
				mesh:   netip.AddrPortFrom(addr, uint16(c.peerMeshPort(id))).String(),
			}
		}
	}
	p.mu.Lock()
	old := p.targets
	p.targets = maps.Clone(next)
	for id, e := range p.peers {
		nt, ok := next[id]
		if !ok || old[id] != nt {
			for _, x := range e.idle {
				_ = x.c.Close()
			}
			e.idle = nil
			e.gen++
			e.directRetry = time.Time{}
			e.directProbing = false
			if !ok {
				delete(p.peers, id)
			}
		}
	}
	p.mu.Unlock()
}

func (p *pool) entry(peer string) *peerPool {
	e := p.peers[peer]
	if e == nil {
		e = &peerPool{want: poolMin}
		p.peers[peer] = e
	}
	return e
}

// peerKeepAlive finds a connection between nodes gone silent while idle, a
// pooled one above all, in about 15 seconds.
var peerKeepAlive = net.KeepAliveConfig{Enable: true, Idle: 5 * time.Second, Interval: 3 * time.Second, Count: 3}

func (p *pool) dialAddr(ctx context.Context, addr string) (*net.TCPConn, error) {
	if p.dial != nil {
		return p.dial(ctx, addr)
	}
	d := &net.Dialer{
		Timeout:         peerDialTimeout,
		KeepAliveConfig: peerKeepAlive,
		Control:         bypass.Control,
	}
	var c net.Conn
	err := withFastSocket(func() error {
		var e error
		c, e = d.DialContext(ctx, "tcp", addr)
		return e
	})
	if err != nil {
		return nil, err
	}
	tc := c.(*net.TCPConn)
	_ = tc.SetNoDelay(true)
	limitRetransmit(tc)
	return tc, nil
}

// dialPeer tries the peer's direct fast endpoint first, falling back to its
// mesh address on the fast port when unreachable or when only mesh is configured.
// Once direct fails while mesh succeeds, direct enters a hold window and is
// re-probed one background dial at a time so foreground callers do not stall.
func (p *pool) dialPeer(peer string, background bool) (*net.TCPConn, string, bool, time.Duration, uint64, error) {
	p.mu.Lock()
	t, ok := p.targets[peer]
	ok = ok && !p.closed
	var e *peerPool
	var gen uint64
	if ok {
		e = p.entry(peer)
		gen = e.gen
	}
	now := p.clock()
	hasFallback := t.direct != "" && t.mesh != "" && t.mesh != t.direct
	tryDirect := t.direct != ""
	probing := false
	if ok && hasFallback && !e.directRetry.IsZero() {
		allowProbe := background || e.dialing == 0
		if now.Before(e.directRetry) || e.directProbing || !allowProbe {
			tryDirect = false
		} else {
			e.directProbing = true
			probing = true
		}
	}
	p.mu.Unlock()
	if !ok {
		return nil, "", false, 0, 0, errors.New("unknown fast peer " + peer)
	}
	finishProbe := func(recovered bool) {
		var refill bool
		p.mu.Lock()
		cur := p.peers[peer]
		if cur == e && cur.gen == gen {
			if probing {
				cur.directProbing = false
			}
			if recovered && !cur.directRetry.IsZero() {
				cur.directRetry = time.Time{}
				keep := cur.idle[:0]
				for _, x := range cur.idle {
					if x.viaMesh {
						_ = x.c.Close()
					} else {
						keep = append(keep, x)
					}
				}
				clear(cur.idle[len(keep):])
				cur.idle = keep
				refill = len(cur.idle)+cur.dialing < cur.want
			}
		}
		p.mu.Unlock()
		if refill {
			p.fill(peer)
		}
	}
	holdDirect := func() {
		p.mu.Lock()
		if cur := p.peers[peer]; cur == e && cur.gen == gen {
			cur.directRetry = p.clock().Add(peerDirectHold)
		}
		p.mu.Unlock()
	}

	if tryDirect {
		start := p.clock()
		ctx, cancel := context.WithTimeout(p.ctx, peerDialTimeout)
		c, err := p.dialAddr(ctx, t.direct)
		cancel()
		if err == nil {
			took := p.clock().Sub(start)
			finishProbe(true)
			return c, t.direct, false, took, gen, nil
		}
		finishProbe(false)
		if !hasFallback {
			return nil, t.direct, false, 0, gen, err
		}
	}
	if t.mesh == "" {
		return nil, "", false, 0, gen, errors.New("peer has no address")
	}
	start := p.clock()
	ctx, cancel := context.WithTimeout(p.ctx, peerDialTimeout)
	c, err := p.dialAddr(ctx, t.mesh)
	cancel()
	if err == nil {
		took := p.clock().Sub(start)
		if tryDirect && hasFallback {
			holdDirect()
		}
		return c, t.mesh, true, took, gen, nil
	}
	// If direct was skipped because of hold and mesh also failed, try direct
	// before declaring the peer unreachable.
	if !tryDirect && t.direct != "" {
		dStart := p.clock()
		dCtx, dCancel := context.WithTimeout(p.ctx, peerDialTimeout)
		dc, dErr := p.dialAddr(dCtx, t.direct)
		dCancel()
		if dErr == nil {
			took := p.clock().Sub(dStart)
			finishProbe(true)
			return dc, t.direct, false, took, gen, nil
		}
	}
	return nil, t.mesh, true, 0, gen, err
}

func (p *pool) get(peer string) (*net.TCPConn, error) {
	if p == nil {
		return nil, net.ErrClosed
	}
	for attempt := 0; attempt < 3; attempt++ {
		p.mu.Lock()
		if p.closed {
			p.mu.Unlock()
			return nil, net.ErrClosed
		}
		if _, ok := p.targets[peer]; !ok {
			p.mu.Unlock()
			return nil, errors.New("unknown fast peer " + peer)
		}
		now := p.clock()
		e := p.entry(peer)
		e.used = now
		var c *net.TCPConn
		for len(e.idle) > 0 && c == nil {
			x := e.idle[len(e.idle)-1]
			e.idle = e.idle[:len(e.idle)-1]
			if now.Sub(x.at) < poolMaxAge && connAlive(x.c) {
				c = x.c
				e.target, e.viaMesh = x.target, x.viaMesh
			} else {
				_ = x.c.Close()
			}
		}
		if len(e.idle) == 0 {
			e.want = min(e.want*2, poolMax)
		}
		p.mu.Unlock()
		p.fill(peer)
		if c != nil {
			return c, nil
		}
		c, target, viaMesh, took, gen, err := p.dialPeer(peer, false)
		p.mu.Lock()
		if p.closed {
			p.mu.Unlock()
			if c != nil {
				c.Close()
			}
			return nil, net.ErrClosed
		}
		cur := p.peers[peer]
		if cur != e || cur.gen != gen {
			p.mu.Unlock()
			if c != nil {
				_ = c.Close()
			}
			continue
		}

		if err != nil {
			cur.downAt, cur.err, cur.target = p.clock(), err.Error(), target
		} else if !(viaMesh && p.targets[peer].direct != "" && cur.directRetry.IsZero()) {
			cur.downAt, cur.err = time.Time{}, ""
			cur.target, cur.viaMesh = target, viaMesh
			cur.sample(took)
		}
		p.mu.Unlock()
		return c, err
	}
	return nil, errors.New("fast target changed during dial")
}

func connAlive(c *net.TCPConn) bool {
	_ = c.SetReadDeadline(time.Now())
	var b [1]byte
	_, err := c.Read(b[:])
	_ = c.SetReadDeadline(time.Time{})
	var ne net.Error
	return errors.As(err, &ne) && ne.Timeout()
}

func (p *pool) fill(peer string) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.closed {
		return
	}
	if _, ok := p.targets[peer]; !ok {
		return
	}
	e := p.entry(peer)
	if !e.downAt.IsZero() && p.clock().Sub(e.downAt) < peerDownHold {
		return
	}
	for n := e.want - len(e.idle) - e.dialing; n > 0; n-- {
		e.dialing++
		go p.add(peer, e)
	}
}

func (p *pool) add(peer string, e *peerPool) {
	c, target, viaMesh, took, gen, err := p.dialPeer(peer, true)
	p.mu.Lock()
	e.dialing--
	if p.closed || p.peers[peer] != e || e.gen != gen {
		p.mu.Unlock()
		if c != nil {
			_ = c.Close()
		}
		return
	}
	if err != nil {
		e.downAt, e.err, e.target = p.clock(), err.Error(), target
		p.mu.Unlock()
		return
	}
	if viaMesh && p.targets[peer].direct != "" && e.directRetry.IsZero() {
		refill := len(e.idle)+e.dialing < e.want
		p.mu.Unlock()
		_ = c.Close()
		if refill {
			p.fill(peer)
		}
		return
	}
	e.downAt, e.err = time.Time{}, ""
	e.target, e.viaMesh = target, viaMesh
	e.sample(took)
	e.idle = append(e.idle, pooledConn{c: c, at: p.clock(), target: target, viaMesh: viaMesh})
	p.mu.Unlock()
}

func (p *pool) maintain() {
	t := time.NewTicker(5 * time.Second)
	defer t.Stop()
	for {
		select {
		case <-p.stop:
			return
		case <-t.C:
		}
		p.tidy()
	}
}

func (p *pool) tidy() {
	var refill []string
	p.mu.Lock()
	now := p.clock()
	for id, e := range p.peers {
		keep := e.idle[:0]
		for _, x := range e.idle {
			if now.Sub(x.at) < poolMaxAge && connAlive(x.c) {
				keep = append(keep, x)
			} else {
				_ = x.c.Close()
			}
		}
		clear(e.idle[len(keep):])
		e.idle = keep
		idle := now.Sub(e.used)
		switch {
		case idle > poolIdle:
			for _, x := range e.idle {
				_ = x.c.Close()
			}
			delete(p.peers, id)
			continue
		case idle > 30*time.Second && e.want > poolMin:
			e.want = max(poolMin, e.want/2)
		}
		if len(e.idle) < e.want {
			refill = append(refill, id)
		}
	}
	p.mu.Unlock()
	for _, id := range refill {
		p.fill(id)
	}
}

// PeerPoolStatus describes one next-hop connection pool for diagnostics.
type PeerPoolStatus struct {
	Peer    string  `json:"peer"`
	Target  string  `json:"target,omitempty"`
	ViaMesh bool    `json:"viaMesh,omitempty"`
	Ready   int     `json:"ready"`
	RTTMs   float64 `json:"rttMs,omitempty"`
	Down    bool    `json:"down,omitempty"`
	Error   string  `json:"error,omitempty"`
}

func (p *pool) status() []PeerPoolStatus {
	p.mu.Lock()
	defer p.mu.Unlock()
	now := p.clock()
	ids := make([]string, 0, len(p.peers))
	for id := range p.peers {
		ids = append(ids, id)
	}
	slices.Sort(ids)
	out := make([]PeerPoolStatus, 0, len(ids))
	for _, id := range ids {
		e := p.peers[id]
		target := e.target
		if target == "" {
			if t := p.targets[id]; t.direct != "" {
				target = t.direct
			} else {
				target = t.mesh
			}
		}
		var rtt float64
		if e.rtt > 0 {
			rtt = math.Round(float64(e.rtt)/float64(time.Microsecond)/100) / 10
		}
		out = append(out, PeerPoolStatus{
			Peer:    id,
			Target:  target,
			ViaMesh: e.viaMesh,
			Ready:   len(e.idle),
			RTTMs:   rtt,
			Down:    !e.downAt.IsZero() && now.Sub(e.downAt) < peerDownHold,
			Error:   e.err,
		})
	}
	return out
}
