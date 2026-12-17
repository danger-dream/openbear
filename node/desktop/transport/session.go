package transport

import (
	"bufio"
	"bytes"
	"encoding/binary"
	"encoding/json"
	"io"
	"runtime"
	"strconv"
	"sync/atomic"
	"time"
)

func KeyFrame(p []byte) bool {
	for {
		n := bytes.Index(p, []byte{0, 0, 1})
		if n < 0 || n+3 >= len(p) {
			return false
		}
		p = p[n+3:]
		if p[0]&31 == 1 {
			return false
		}
		if p[0]&31 == 5 {
			return true
		}
	}
}

func extractTimingID(p []byte) uint64 {
	head := p
	if len(head) > 512 {
		head = head[:512]
	}
	idx := bytes.Index(head, []byte(timingSEIUUID+`{"id":`))
	if idx < 0 {
		return 0
	}
	rest := head[idx+len(timingSEIUUID)+6:]
	end := bytes.IndexByte(rest, ',')
	if end <= 0 {
		return 0
	}
	id, err := strconv.ParseUint(string(rest[:end]), 10, 64)
	if err != nil {
		return 0
	}
	return id
}

type MediaQueue struct {
	Packets chan []byte
	Dropped atomic.Uint64
	lost    bool
	Request chan struct{}
}

func (q *MediaQueue) Offer(p []byte) {
	if p[0] == 1 {
		if q.lost && !KeyFrame(p) {
			q.Dropped.Add(1)
			return
		}
		if q.lost {
			q.lost = false
		}
	}
	select {
	case q.Packets <- p:
	default:
		q.Dropped.Add(1)
		if p[0] == 1 {
			q.lost = true
			select {
			case q.Request <- struct{}{}:
			default:
			}
		}
	}
}

func (s *call) session(ws *WorkerSession) {
	defer s.cancel()
	var first packet
	select {
	case <-s.ctx.Done():
		return
	case <-time.After(2 * time.Minute):
		return
	case first = <-s.in:
	}
	raw, e := s.rx.Open(first.body)
	if e != nil || string(raw) != "start" {
		return
	}
	via, writer := first.via, first.write
	s.route.Store(via)
	if s.opts.OnStateChange != nil {
		s.opts.OnStateChange("connected", via)
		defer s.opts.OnStateChange("ready", "待机")
	}
	var sent, frames, totalFrames, keys atomic.Uint64
	var lastTxUs atomic.Int64
	events := make(chan []byte, 32)
	send := func(p []byte) error {
		t0 := time.Now()
		err := writer(s.tx.Seal(p))
		txUs := time.Since(t0).Microseconds()
		if err != nil {
			return err
		}
		if p[0] == 1 {
			lastTxUs.Store(txUs)
			if KeyFrame(p) {
				keys.Add(1)
			}
			frames.Add(1)
			fnum := totalFrames.Add(1)
			if id := extractTimingID(p); id > 0 && (id <= 30 || fnum%5 == 0) {
				ev := append([]byte{3}, JSONBytes(Envelope{"t": "timing", "id": id, "txUs": txUs})...)
				select {
				case events <- ev:
				default:
				}
			}
		}
		sent.Add(uint64(len(p)))
		return nil
	}
	status := func(v any) error { return send(append([]byte{3}, JSONBytes(v)...)) }
	policy := Envelope{"t": "policy", "platform": runtime.GOOS, "control": s.control}
	if s.opts.Capabilities != nil {
		for k, v := range s.opts.Capabilities() {
			policy[k] = v
		}
	}
	if status(policy) != nil {
		return
	}
	in, out := ws.In, ws.Out
	// Bounded queue (6 frames) tolerates short WAN/QUIC jitter without building stale backlog.
	q := MediaQueue{Packets: make(chan []byte, 6), Request: make(chan struct{}, 1)}
	audio := make(chan []byte, 4)
	var audioDropped atomic.Uint64
	done := make(chan struct{})
	var finishing atomic.Bool
	stopped := make(chan struct{}, 1)
	switches := make(chan handoff)
	go func() {
		defer close(done)
		var codec IMA
		b := bufio.NewReaderSize(out, 65536)
		for {
			var hdr [5]byte
			if _, err := io.ReadFull(b, hdr[:]); err != nil {
				return
			}
			n := binary.BigEndian.Uint32(hdr[1:])
			if n == 0 || n > MaxPacketSize || hdr[0] < 1 || hdr[0] > 3 {
				return
			}
			p := make([]byte, n+1)
			p[0] = hdr[0]
			if _, err := io.ReadFull(b, p[1:]); err != nil {
				return
			}
			if p[0] == 2 {
				block := codec.Encode(p[1:])
				if block == nil {
					continue
				}
				select {
				case audio <- block:
				default:
					select {
					case <-audio:
						audioDropped.Add(1)
					default:
					}
					audio <- block
				}
				continue
			}
			if p[0] == 1 {
				q.Offer(p)
				continue
			}
			select {
			case events <- p:
			case <-s.ctx.Done():
				return
			}
		}
	}()
	go func() {
		defer s.cancel()
		handle := func(p []byte) bool {
			var m struct{ T string }
			if json.Unmarshal(p[1:], &m) != nil {
				return false
			}
			if m.T == "stop" {
				finishing.Store(true)
				if send(p) == nil {
					select {
					case <-stopped:
					case <-s.ctx.Done():
					case <-time.After(1500 * time.Millisecond):
					}
				}

				return false
			}

			return send(p) == nil
		}
		for {
			select {
			case <-s.ctx.Done():
				return
			case change := <-switches:
				// This is the last frame on the relay. Don't let new media
				// overtake it: the viewer acknowledges on the chosen path.
				if status(Envelope{"t": "switchReady", "code": change.code}) != nil {
					return
				}
				select {
				case writer = <-change.resume:
				case <-s.ctx.Done():
					return
				}
			case p := <-events:
				if !handle(p) {
					return
				}
			case block := <-audio:
				if send(block) != nil {
					return
				}
			case p := <-q.Packets:
				if send(p) != nil {
					return
				}
			case <-done:
				for len(events) > 0 {
					if !handle(<-events) {
						return
					}
				}
				return
			}
		}
	}()
	tick := time.NewTicker(time.Second)
	defer tick.Stop()
	last := time.Now()
	lastIDR := time.Time{}
	var active, desired Config
	var budget FrameBudget
	var bad, good int
	lastChange := time.Now()
	var prevDrop uint64
	started := time.Now()
	rtt := int64(-1)
	var pongSent bool
	lines := metrics(0, via, 0, 0, rtt, false)
	write := func(p []byte) bool { _, err := in.Write(append(p, '\n')); return err == nil }
	defer func() { write([]byte(`{"t":"release"}`)) }()
	// Closing the worker on cancellation also releases held inputs, even if a write is blocked.
	askIDR := func() {
		if time.Since(lastIDR) > 350*time.Millisecond {
			lastIDR = time.Now()
			write([]byte(`{"t":"idr"}`))
		}
	}
	for {
		select {
		case <-s.ctx.Done():
			return
		case <-q.Request:
			if !finishing.Load() {
				askIDR()
			}
		case <-tick.C:
			if time.Since(last) > 10*time.Second {
				return
			}
			fps, idrs := frames.Swap(0), keys.Swap(0)
			kbps := sent.Swap(0) * 8 / 1000
			lines = metrics(time.Since(started), via, fps, kbps, rtt, true)
			if active.FPS != 0 && !finishing.Load() {
				active.Metrics = lines
				if !write(JSONBytes(Envelope{"t": "metrics", "metrics": lines})) {
					return
				}
			}
			if budget.Observe(active, fps, idrs) {
				active.FPS = budget.Ceiling
				if !write(JSONBytes(active)) {
					return
				}
				lastChange = time.Now()
				good, bad = 0, 0
			}
			d := q.Dropped.Load()
			if d > prevDrop {
				bad++
				good = 0
			} else if time.Since(lastChange) > 3*time.Second {
				bad = max(0, bad-1)
				good++
			}
			prevDrop = d
			if desired.FPS > 0 && time.Since(lastChange) > 4*time.Second && (bad >= 3 || good >= 12) {
				newCfg := active
				if bad >= 3 {
					newCfg.Kbps = max(min(700, desired.Kbps), active.Kbps*2/3)
					newCfg.FPS = max(min(15, desired.FPS), active.FPS*3/4)
				} else {
					newCfg.Kbps = min(desired.Kbps, active.Kbps*5/4)
					newCfg.FPS = min(budget.Ceiling, active.FPS+5)
				}
				bad = 0
				good = 0
				lastChange = time.Now()
				if newCfg != active {
					active = newCfg
					if !write(JSONBytes(active)) {
						return
					}
				}
			}
			p := append([]byte{3}, JSONBytes(Envelope{
				"t": "stats", "rtt": max(0, rtt), "fps": fps, "kbps": kbps,
				"dropped": d, "targetFps": active.FPS, "targetKbps": active.Kbps,
				"audioDropped": audioDropped.Load(), "txUs": lastTxUs.Load(),
			})...)
			select {
			case events <- p:
			default:
			}
		case v := <-s.in:
			if v.via != via {
				continue
			}
			p, e := s.rx.Open(v.body)
			if e != nil {
				return
			}
			last = time.Now()
			var msg struct {
				T, Text, Code, Action string
				Queue, SessionID      int
				Time, Rtt             int64
			}
			if len(p) > 130<<10 || json.Unmarshal(p, &msg) != nil || len(msg.Text) > 65536 || len(msg.Code) > 48 {
				continue
			}
			if finishing.Load() {
				if msg.T == "stopped" {
					select {
					case stopped <- struct{}{}:
					default:
					}
				}
				continue
			}
			switch msg.T {
			case "switch":
				if via != "relay" || len(msg.Code) != 32 || !directRoute(msg.Action) {
					continue
				}
				next, ok := s.handoff(switches, msg.Action, msg.Code)
				if !ok {
					return
				}
				last = time.Now()
				if next != via {
					via = next
					pongSent, rtt, bad, good = false, -1, 0, 0
					lines = metrics(time.Since(started), via, 0, 0, rtt, false)
					if s.opts.OnStateChange != nil {
						s.opts.OnStateChange("connected", via)
					}
					askIDR()
				}
				continue
			case "ping":
				// The first ping is sent before the viewer has a round-trip sample.
				if pongSent {
					rtt = min(max(0, msg.Rtt), 30000)
				}
				pongSent = true
				select {
				case events <- append([]byte{3}, JSONBytes(Envelope{"t": "pong", "time": msg.Time})...):
				default:
				}
				continue
			case "feedback":
				if msg.Queue > 3 {
					bad += 2
					good = 0
				}
				continue
			case "config":
				var c Config
				if json.Unmarshal(p, &c) != nil {
					continue
				}
				c.Limit(s.control)
				c.Metrics = lines
				if active.Control && !c.Control {
					write([]byte(`{"t":"release"}`))
				}
				if c.FPS != desired.FPS || c.Kbps != desired.Kbps || c.Monitor != desired.Monitor || c.Height != desired.Height {
					budget = FrameBudget{Ceiling: c.FPS}
				}
				desired = c
				c.FPS = min(c.FPS, budget.Ceiling)
				active = c
				lastChange = time.Now()
				prevDrop = q.Dropped.Load()
				bad = 0
				good = 0
				p = JSONBytes(c)
			case "release":
				p = []byte(`{"t":"release"}`)
			case "idr":
				askIDR()
				continue
			case "sas":
				if !active.Control || !s.control {
					continue
				}
				if s.opts.OnSAS != nil {
					if err := s.opts.OnSAS(s.ctx); err != nil {
						select {
						case events <- append([]byte{3}, JSONBytes(Envelope{"t": "error", "message": err.Error()})...):
						default:
						}
					}
					continue
				}
				p = []byte(`{"t":"sas"}`)
			case "sessionAction":
				if !active.Control || !s.control {
					continue
				}
				if msg.Action != "attach" && msg.Action != "console" && msg.Action != "default" {
					continue
				}
				if s.opts.OnSessionAction != nil {
					if err := s.opts.OnSessionAction(s.ctx, msg.Action, msg.SessionID); err != nil {
						select {
						case events <- append([]byte{3}, JSONBytes(Envelope{"t": "error", "message": err.Error()})...):
						default:
						}
					}
					continue
				}
				p = JSONBytes(Envelope{"t": "sessionAction", "action": msg.Action, "sessionId": msg.SessionID})
			case "move", "button", "wheel", "key", "text", "clipGet", "clipSet":
				if !active.Control || !s.control {
					continue
				}
				var obj map[string]any
				if json.Unmarshal(p, &obj) != nil || obj["t"] != msg.T {
					continue
				}
				p = JSONBytes(obj)
			default:
				continue
			}
			if !write(p) {
				return
			}
		}
	}
}
