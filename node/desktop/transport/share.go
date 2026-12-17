package transport

import (
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/netip"
	"net/url"
	"runtime"
	"slices"
	"sync"
	"time"
)

const (
	LocalAddress = "127.0.0.1:19489"
	signature    = "OBDesk/1\n"
)

// Host accepts authenticated controller tunnels only. There is no host-wide
// listening socket and no locally accessible route around the node policy.
type Host struct {
	active chan struct{}
	opts   ServeOptions
}

func NewHost(opts ServeOptions) *Host {
	return &Host{active: make(chan struct{}, 1), opts: opts}
}

func (h *Host) Busy() bool { return len(h.active) != 0 }

func (h *Host) Connect(ctx context.Context) (net.Conn, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if h.opts.OpenSession == nil {
		return nil, errors.New("desktop unavailable")
	}
	client, server := net.Pipe()
	go serveClient(ctx, server, h.opts, h.active)
	return client, nil
}

type endpoint struct {
	net.Conn
	mu sync.Mutex
}

func (w *endpoint) send(k byte, p []byte) error {
	w.mu.Lock()
	defer w.mu.Unlock()
	w.SetWriteDeadline(time.Now().Add(5 * time.Second))
	var header [5]byte
	header[0] = k
	binary.BigEndian.PutUint32(header[1:], uint32(len(p)))
	v := net.Buffers{header[:], p}
	_, err := v.WriteTo(w.Conn)
	return err
}

func (w *endpoint) msg(v Envelope) error { return w.send(1, JSONBytes(v)) }

func (w *endpoint) read(timeout time.Duration, limit uint32) (byte, []byte, error) {
	w.SetReadDeadline(time.Now().Add(timeout))
	var header [5]byte
	if _, err := io.ReadFull(w, header[:]); err != nil {
		return 0, nil, err
	}
	n := binary.BigEndian.Uint32(header[1:])
	if n == 0 || n > limit || (header[0] != 1 && header[0] != 2) {
		return 0, nil, errors.New("invalid desktop frame")
	}
	data := make([]byte, n)
	_, err := io.ReadFull(w, data)
	return header[0], data, err
}

func PrivateAddr(host string) bool {
	ip, err := netip.ParseAddr(host)
	return err == nil && ip.Is4() && (ip.IsPrivate() || netip.MustParsePrefix("100.64.0.0/10").Contains(ip))
}

func serveClient(parent context.Context, conn net.Conn, opts ServeOptions, busy chan struct{}) {
	ctx, cancel := context.WithTimeout(parent, 4*time.Hour)
	defer cancel()
	defer conn.Close()
	defer context.AfterFunc(ctx, func() { conn.Close() })()
	w := &endpoint{Conn: conn}
	w.SetWriteDeadline(time.Now().Add(2 * time.Second))
	if _, err := io.WriteString(w, signature); err != nil {
		return
	}
	k, p, err := w.read(4*time.Second, 1024)
	var req struct {
		T, Origin, Mesh string
		LAN             []string
		Control         bool
	}
	if err != nil || k != 1 || json.Unmarshal(p, &req) != nil {
		return
	}
	if req.T == "status" {
		st := StatusReport{
			State:     "ready",
			Installed: true,
			Running:   true,
			Ready:     true,
			Version:   Version,
			Platform:  runtime.GOOS,
		}
		if opts.Status != nil {
			sctx, scancel := context.WithTimeout(ctx, 2*time.Second)
			st = opts.Status(sctx)
			scancel()
		}
		reply := st.Envelope()
		reply["busy"] = len(busy) != 0
		_ = w.msg(reply)
		return
	}
	if req.T != "open" {
		return
	}
	u, err := url.Parse(req.Origin)
	if err != nil || u.Hostname() == "" || req.Origin != u.Scheme+"://"+u.Host {
		return
	}
	local := u.Hostname() == "localhost" || u.Hostname() == "127.0.0.1" || u.Hostname() == "::1"
	if u.Scheme != "https" && !(u.Scheme == "http" && local) {
		return
	}
	select {
	case busy <- struct{}{}:
		defer func() { <-busy }()
	default:
		_ = w.msg(Envelope{"t": "error", "code": "busy"})
		return
	}
	// Monitor the owner link continuously while media is direct or relayed.
	type frame struct {
		k byte
		p []byte
	}
	frames := make(chan frame, 4)
	go func() {
		defer cancel()
		for {
			k, p, err := w.read(12*time.Second, 130<<10)
			if err != nil {
				return
			}
			if k == 1 && string(p) == `{"t":"ping"}` {
				if w.msg(Envelope{"t": "pong"}) != nil {
					return
				}
				continue
			}
			select {
			case frames <- frame{k, p}:
			case <-ctx.Done():
				return
			}
		}
	}()
	timer := time.AfterFunc(12*time.Second, cancel)
	worker, control, err := opts.OpenSession(ctx, req.Control)
	timer.Stop()
	if worker != nil && worker.Finish != nil {
		defer worker.Finish()
	}
	if err != nil || worker == nil || worker.In == nil || worker.Out == nil || ctx.Err() != nil {
		msg := Envelope{"t": "error", "code": "denied"}
		if err != nil {
			msg["message"] = err.Error()
		}
		_ = w.msg(msg)
		return
	}
	defer worker.Out.Close()
	defer worker.In.Close()
	defer cancel()
	nonce, ticket := RandomID(), RandomID()
	s := &call{
		ctx: ctx, cancel: cancel, control: req.Control && control, ws: w, origin: req.Origin,
		rx: Derive(ticket, nonce, "in"), tx: Derive(ticket, nonce, "out"), in: make(chan packet, 8),
		opts: opts,
	}
	s.route.Store("")
	hello := Envelope{"t": "hello", "nonce": nonce, "ticket": ticket, "rtc": true, "handoff": true}
	if len(req.LAN) > 0 && opts.LAN != nil {
		var routes []Envelope
		for _, cidr := range opts.LAN() {
			subnet, err := netip.ParsePrefix(cidr)
			ip := subnet.Addr()
			if err != nil || !ip.Is4() || !ip.IsPrivate() || subnet.Bits() >= 32 || ip.String() == req.Mesh || !slices.Contains(req.LAN, ip.String()) {
				continue
			}
			if info, closeLAN, err := s.direct(ip.String(), "lan", subnet); err == nil {
				defer closeLAN()
				routes = append(routes, info)
				if len(routes) >= 4 {
					break
				}
			}
		}
		if len(routes) > 0 {
			hello["lan"] = routes
		}
	}
	if PrivateAddr(req.Mesh) {
		if info, closeMesh, err := s.direct(req.Mesh, "mesh", netip.Prefix{}); err == nil {
			defer closeMesh()
			hello["mesh"], hello["pin"] = info["url"], info["pin"]
		}
	}
	if w.msg(hello) != nil {
		return
	}
	go s.session(worker)
	defer func() {
		cancel()
		if s.pc != nil {
			s.pc.Close()
		}
	}()
	for {
		select {
		case <-ctx.Done():
			return
		case f := <-frames:
			if f.k == 2 {
				s.accept(packet{"relay", f.p, func(data []byte) error { return w.send(2, data) }})
				continue
			}
			var offer struct {
				T, SDP  string
				Attempt uint64
			}
			if json.Unmarshal(f.p, &offer) != nil || offer.T != "offer" {
				return
			}
			route := s.route.Load()
			if (route != "" && route != "relay") || (s.pc != nil && (route != "relay" || time.Since(s.lastOffer) < 5*time.Second)) || s.rtc(offer.SDP, offer.Attempt) != nil {
				_ = w.msg(Envelope{"t": "skip", "attempt": offer.Attempt})
			}
		}
	}
}
