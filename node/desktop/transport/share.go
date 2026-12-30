package transport

import (
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"io"
	"log"
	"net"
	"net/netip"
	"net/url"
	"runtime"
	"slices"
	"sync"
	"time"

	"github.com/pion/webrtc/v4"
)

const (
	LocalAddress = "127.0.0.1:19489"
	signature    = "OBDesk/1\n"
	// stallLimit is how long a stalled viewer or controller link holds a
	// session. The viewer reconnects on a fresh connection after 5 s
	// without data and its new session takes this one over, so this only
	// ends sessions nobody comes back to.
	stallLimit = 20 * time.Second
)

var ErrAgentStarting = errors.New("桌面会话助手尚未就绪")

var errReplaced = errors.New("taken over by a newer session")

// Host accepts authenticated controller tunnels only. There is no host-wide
// listening socket and no locally accessible route around the node policy.
type Host struct {
	active *slot
	opts   ServeOptions
}

func NewHost(opts ServeOptions) *Host {
	return &Host{active: &slot{}, opts: opts}
}

func (h *Host) Busy() bool { return h.active.busy() }

// slot is the one session a host serves. Only the owner's controller opens
// sessions, so a newer one is the owner coming back, often over a fresh
// connection while the old one still waits out a stall: it takes over.
type slot struct {
	input    inputGate
	mu       sync.Mutex
	released chan struct{}
	replace  func()
}

// endReason is why a session ended: the first cause said.
type endReason struct {
	mu     sync.Mutex
	reason string
}

func (e *endReason) set(reason string) {
	if e == nil {
		return
	}
	e.mu.Lock()
	defer e.mu.Unlock()
	if e.reason == "" {
		e.reason = reason
	}
}

func (e *endReason) get() string {
	e.mu.Lock()
	defer e.mu.Unlock()
	if e.reason == "" {
		return "closed by the controller"
	}
	return e.reason
}

func (s *slot) busy() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.released != nil
}

// take makes the caller the holder once the previous one, told to go by
// replace, has let go; release lets go.
func (s *slot) take(ctx context.Context, replace func()) (release func(), ok bool) {
	released := make(chan struct{})
	s.mu.Lock()
	prev, prevReplace := s.released, s.replace
	s.released, s.replace = released, replace
	s.mu.Unlock()
	release = func() {
		s.mu.Lock()
		if s.released == released {
			s.released, s.replace = nil, nil
		}
		s.mu.Unlock()
		close(released)
	}
	if prev != nil {
		prevReplace()
		select {
		case <-prev:
		case <-ctx.Done():
			release()
			return nil, false
		}
	}
	return release, true
}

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
	w.SetWriteDeadline(time.Now().Add(stallLimit))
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

func serveClient(parent context.Context, conn net.Conn, opts ServeOptions, active *slot) {
	ctx, cancel := context.WithTimeout(parent, 4*time.Hour)
	defer cancel()
	var s *call
	started := time.Now()
	end := &endReason{}
	defer func() {
		if s != nil {
			via, _ := s.route.Load().(string)
			if via == "" {
				via = "unstarted"
			}
			log.Printf("desktop: session over %s ended after %s: %s", via, time.Since(started).Round(time.Second), end.get())
		}
	}()
	defer conn.Close()
	defer context.AfterFunc(ctx, func() { conn.Close() })()
	w := &endpoint{Conn: conn}
	w.SetWriteDeadline(time.Now().Add(2 * time.Second))
	if _, err := io.WriteString(w, signature); err != nil {
		return
	}
	k, p, err := w.read(4*time.Second, 4096)
	var req struct {
		T, Origin, Mesh string
		LAN             []string
		STUN            []string
		TURN            []turnServer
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
		reply["busy"] = active.busy()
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
	replaced := make(chan struct{})
	var once sync.Once
	release, ok := active.take(ctx, func() {
		once.Do(func() {
			end.set(errReplaced.Error())
			close(replaced)
			// The session says so to its viewer first, which then does not
			// come back for it.
			time.AfterFunc(2*time.Second, cancel)
		})
	})
	if !ok {
		return
	}
	defer release()
	// Monitor the owner link continuously while media is direct or relayed.
	type frame struct {
		k byte
		p []byte
	}
	frames := make(chan frame, 4)
	go func() {
		defer cancel()
		for {
			k, p, err := w.read(stallLimit, 130<<10)
			if err != nil {
				end.set("controller link: " + err.Error())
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
	// Once opened, keep the worker alive through the bounded final notification.
	workerCtx, closeWorker := context.WithCancel(context.WithoutCancel(ctx))
	defer closeWorker()
	detach := context.AfterFunc(ctx, closeWorker)
	timer := time.AfterFunc(12*time.Second, cancel)
	worker, control, err := opts.OpenSession(workerCtx, req.Control)
	timer.Stop()
	detach()
	if worker != nil && worker.Finish != nil {
		defer worker.Finish()
	}
	if err != nil || worker == nil || worker.In == nil || worker.Out == nil || ctx.Err() != nil {
		end.set("capture worker did not start")
		msg := Envelope{"t": "error", "code": "denied"}
		if errors.Is(err, ErrAgentStarting) {
			msg["code"] = "recovering"
		}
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
	s = &call{
		ctx: ctx, cancel: cancel, control: req.Control && control, ws: w, origin: req.Origin,
		rx: Derive(ticket, nonce, "in"), tx: Derive(ticket, nonce, "out"), in: make(chan packet, 8),
		mediaTx: Derive(ticket, nonce, "media"), disconnectAck: make(chan struct{}, 1),
		slot: active, opts: opts, end: end, replaced: replaced, stun: cleanSTUN(req.STUN), turn: req.TURN,
	}
	s.route.Store("")
	hello := Envelope{"t": "hello", "nonce": nonce, "ticket": ticket, "rtc": true, "handoff": true, "split": true, "trickle": true, "goodbye": true}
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
	finished := make(chan struct{})
	go func() { defer close(finished); s.session(worker) }()
	defer func() {
		cancel()
		// A worker that has hung on input or gone away must not hold the slot.
		select {
		case <-finished:
		case <-time.After(400 * time.Millisecond):
		}
		if parent.Err() == nil && s.connected.Load() && !s.intentional.Load() {
			select {
			case <-finished:
				ack := make(chan struct{})
				go func() {
					defer close(ack)
					if _, err := io.WriteString(worker.In, "{\"t\":\"disconnect\"}\n"); err == nil {
						select {
						case <-s.disconnectAck:
						case <-time.After(350 * time.Millisecond):
						}
					}
				}()
				select {
				case <-ack:
				case <-time.After(400 * time.Millisecond):
				}
			default:
			}
		}
		if s.pc != nil {
			s.pc.Close()
		}
	}()
	var trickleID uint64
	var candidates int
	for {
		select {
		case <-ctx.Done():
			return
		case f := <-frames:
			if f.k == 2 {
				s.accept(packet{via: "relay", body: f.p, write: func(data []byte) error { return w.send(2, data) }})
				continue
			}
			var offer struct {
				T, SDP, Candidate string
				Attempt           uint64
				Split, Trickle    bool
			}
			if json.Unmarshal(f.p, &offer) != nil {
				return
			}
			if offer.T == "goodbye" {
				s.intentional.Store(true)
				_ = w.msg(Envelope{"t": "goodbye"})
				return
			}
			if offer.T == "candidate" {
				if s.pc != nil && trickleID != 0 && offer.Attempt == trickleID && candidates < 64 && len(offer.Candidate) <= 1024 {
					candidates++
					_ = s.pc.AddICECandidate(webrtc.ICECandidateInit{Candidate: offer.Candidate})
				}
				continue
			}
			if offer.T != "offer" {
				end.set("unexpected controller message")
				return
			}
			route := s.route.Load()
			if (route != "" && route != "relay") || (s.pc != nil && (route != "relay" || time.Since(s.lastOffer) < 5*time.Second)) || s.rtc(offer.SDP, offer.Attempt, offer.Trickle, offer.Split) != nil {
				_ = w.msg(Envelope{"t": "skip", "attempt": offer.Attempt})
				continue
			}
			candidates, trickleID = 0, 0
			if offer.Trickle {
				trickleID = offer.Attempt
			}
		}
	}
}
