package transport

import (
	"bufio"
	"bytes"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"io"
	"runtime"
	"strconv"
	"sync"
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

// Kind 6 is negotiated by the viewer. Tag at the worker boundary, before
// control and media get separate queues (and possibly separate transports).
const taggedVideo = 6

func videoPayload(p []byte) []byte {
	if p[0] == taggedVideo {
		return p[5:] // kind + big-endian display id
	}
	return p[1:]
}

type displayStream struct {
	id      uint32
	monitor int
}

// Only a new target starts a generation. Audio or encoder updates also
// produce display messages, but don't necessarily produce a keyframe.
func (d *displayStream) observe(p []byte, tagged bool) ([]byte, bool) {
	var event Envelope
	if !bytes.Contains(p[1:], []byte(`"display`)) || json.Unmarshal(p[1:], &event) != nil {
		return p, false
	}
	if event["t"] == "displayProgress" {
		d.monitor = -1 // the replacement may reuse the same index
	}
	if event["t"] != "display" {
		return p, false
	}
	monitor, _ := event["monitor"].(float64)
	list, _ := event["monitors"].([]any)
	if tagged {
		if d.id == 0 || d.monitor != int(monitor) {
			d.id++
			d.monitor = int(monitor)
		}
		event["displayId"] = d.id
		p = append([]byte{3}, JSONBytes(event)...)
	}
	return p, monitor == 0 && len(list) == 1
}

type MediaQueue struct {
	mu         sync.Mutex
	paused     atomic.Bool
	latest     atomic.Bool
	waitingKey bool
	Packets    chan []byte
	Dropped    atomic.Uint64
	lost       bool
	Request    chan struct{}
}

func (q *MediaQueue) pause(paused bool) bool {
	q.mu.Lock()
	defer q.mu.Unlock()
	if q.paused.Swap(paused) == paused {
		return false
	}
	q.lost = false
	q.waitingKey = true
	for {
		select {
		case <-q.Packets:
		case <-q.Request:
		default:
			return true
		}
	}
}

func (q *MediaQueue) needsKey() bool {
	q.mu.Lock()
	defer q.mu.Unlock()
	return !q.paused.Load() && (q.lost || q.waitingKey) && len(q.Packets) < cap(q.Packets)
}

func (q *MediaQueue) Offer(p []byte) {
	q.mu.Lock()
	defer q.mu.Unlock()
	if q.paused.Load() {
		return
	}
	if q.waitingKey || q.lost {
		if !KeyFrame(videoPayload(p)) {
			if q.lost {
				q.Dropped.Add(1)
			}
			return
		}
		q.waitingKey, q.lost = false, false
	}
	// While the last hop is saturated, never queue another chain behind a
	// newer keyframe. Only discard packets that have not yet been sealed.
	if q.latest.Load() && (len(q.Packets) == cap(q.Packets) || len(q.Packets) > 0 && KeyFrame(videoPayload(p))) {
		for len(q.Packets) > 0 {
			select {
			case <-q.Packets:
				q.Dropped.Add(1)
			default:
			}
		}
		if !KeyFrame(videoPayload(p)) {
			q.Dropped.Add(1)
			q.lost = true
			select {
			case q.Request <- struct{}{}:
			default:
			}
			return
		}
	}
	select {
	case q.Packets <- p:
	default:
		q.Dropped.Add(1)
		q.lost = true
		select {
		case q.Request <- struct{}{}:
		default:
		}
	}
}

// mergeCursor is the pointer message next, keeping the shape old said when
// next, which says only where the pointer is now, replaces it unsent.
func mergeCursor(old, next []byte) []byte {
	var o, n map[string]json.RawMessage
	if json.Unmarshal(old[1:], &o) != nil || json.Unmarshal(next[1:], &n) != nil {
		return next
	}
	if _, ok := n["shape"]; ok {
		return next
	}
	if _, ok := n["image"]; ok {
		return next
	}
	for _, k := range []string{"shape", "image", "hx", "hy"} {
		if v, ok := o[k]; ok {
			n[k] = v
		}
	}
	b, err := json.Marshal(n)
	if err != nil {
		return next
	}
	return append([]byte{next[0]}, b...)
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
	s.connected.Store(true)
	if s.opts.OnStateChange != nil {
		s.opts.OnStateChange("connected", via)
		defer s.opts.OnStateChange("ready", "待机")
	}
	var sent, frames, totalFrames, keys atomic.Uint64
	var lastTxUs atomic.Int64
	events := make(chan []byte, 32)
	sendPacket := func(write sendFunc, tx *Box, p []byte) error {
		t0 := time.Now()
		err := write(tx.Seal(p))
		txUs := time.Since(t0).Microseconds()
		if err != nil {
			s.stop(fmt.Sprintf("sending to the viewer over %s: %v", s.route.Load(), err))
			return err
		}
		if p[0] == 1 || p[0] == taggedVideo {
			lastTxUs.Store(txUs)
			if KeyFrame(videoPayload(p)) {
				keys.Add(1)
			}
			frames.Add(1)
			fnum := totalFrames.Add(1)
			if id := extractTimingID(videoPayload(p)); id > 0 && (id <= 30 || fnum%5 == 0) {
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
	send := func(p []byte) error { return sendPacket(writer, s.tx, p) }
	status := func(v any) error { return send(append([]byte{3}, JSONBytes(v)...)) }
	policy := Envelope{"t": "policy", "platform": runtime.GOOS, "control": s.control, "displayIds": true, "clipIds": true}
	if s.opts.Capabilities != nil {
		for k, v := range s.opts.Capabilities() {
			policy[k] = v
		}
	}
	if via == "relay" {
		policy["relayAck"] = true
	}
	policySent := time.Now()
	if status(policy) != nil {
		return
	}
	in, out := ws.In, ws.Out
	// Bounded queue (6 frames) tolerates short WAN/QUIC jitter without building stale backlog.
	window := relayWindow{wake: make(chan struct{}, 1)}
	q := MediaQueue{Packets: make(chan []byte, 6), Request: make(chan struct{}, 1)}
	audio := make(chan []byte, 4)
	var audioDropped atomic.Uint64
	done := make(chan struct{})
	var finishing, displayIDs atomic.Bool
	onlyPrimary := make(chan struct{}, 1)
	stopped := make(chan struct{}, 1)
	switches := make(chan handoff)
	// cursor holds the latest pointer message only: one replaces the last,
	// so a stalled viewer link never holds media behind them.
	cursor := make(chan []byte, 1)
	go func() {
		defer close(done)
		var codec IMA
		var display displayStream
		var target inputTarget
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
			prefix := 1
			if hdr[0] == 1 && display.id != 0 {
				prefix = 5
			}
			p := make([]byte, int(n)+prefix)
			p[0] = hdr[0]
			if prefix == 5 {
				p[0] = taggedVideo
				binary.BigEndian.PutUint32(p[1:5], display.id)
			}
			if _, err := io.ReadFull(b, p[prefix:]); err != nil {
				return
			}
			if p[0] == 3 && bytes.Contains(p[1:], []byte("disconnectAck")) {
				var msg struct{ T string }
				if json.Unmarshal(p[1:], &msg) == nil && msg.T == "disconnectAck" {
					select {
					case s.disconnectAck <- struct{}{}:
					default:
					}
					continue
				}
			}
			if s.ctx.Err() != nil {
				continue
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
			if hdr[0] == 1 {
				q.Offer(p)
				continue
			}
			if bytes.HasPrefix(p[1:], []byte(`{"t":"cursor"`)) {
				select {
				case old := <-cursor:
					p = mergeCursor(old, p)
				default:
				}
				cursor <- p
				continue
			}
			if s.slot != nil && target.changed(p[1:]) {
				s.slot.input.invalidate()
			}
			p, single := display.observe(p, displayIDs.Load())
			if single {
				select {
				case onlyPrimary <- struct{}{}:
				default:
				}
			}
			select {
			case events <- p:
			case <-s.ctx.Done():
				continue
			}
		}
	}()
	go func() {
		defer s.cancel()
		video, sound := q.Packets, audio
		relay := first.via == "relay"
		// Before a switch the relay writer alone owns both queues. After the
		// switch barrier only the dedicated writer consumes them.
		split := func(media sendFunc) {
			if media == nil {
				return
			}
			video, sound = nil, nil
			go func() {
				for {
					var p []byte
					select {
					case <-s.ctx.Done():
						return
					case p = <-audio:
					case p = <-q.Packets:
						if q.paused.Load() {
							continue
						}
					}
					if sendPacket(media, s.mediaTx, p) != nil {
						return
					}
				}
			}()
		}
		split(first.media)
		handle := func(p []byte) bool {
			var m struct{ T string }
			if json.Unmarshal(p[1:], &m) != nil {
				return false
			}
			if m.T == "stop" {
				s.intentional.Store(true)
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
			ready := video
			if relay && window.full() {
				ready = nil
			}
			select {
			case <-window.wake:
				continue
			case <-s.ctx.Done():
				return
			case <-s.replaced:
				s.intentional.Store(true)
				status(Envelope{"t": "error", "code": "replaced", "message": "已在别的窗口打开了这台设备的远程桌面，这里的连接已断开。"})
				return
			case change := <-switches:
				// This is the last frame on the relay. Don't let new media
				// overtake it: the viewer acknowledges on the chosen path.
				if status(Envelope{"t": "switchReady", "code": change.code}) != nil {
					return
				}
				select {
				case next := <-change.resume:
					relay = next.via == "relay"
					if !relay {
						q.latest.Store(false)
					}
					writer = next.write
					split(next.media)
				case <-s.ctx.Done():
					return
				}
			case p := <-events:
				if !handle(p) {
					return
				}
			case block := <-sound:
				if send(block) != nil {
					return
				}
			case p := <-cursor:
				if send(p) != nil {
					return
				}
			case p := <-ready:
				if q.paused.Load() {
					continue
				}
				if relay {
					window.sent.Add(uint64(len(p)))
				}
				if send(p) != nil {
					return
				}
			case <-done:
				s.intentional.Store(true)
				s.end.set("capture worker ended")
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
	var held viewerInput
	if s.slot != nil {
		held.gate = &s.slot.input
	}
	defer func() { held.reset(); held.yield() }()
	notifyLate := func() {
		select {
		case events <- append([]byte{3}, JSONBytes(Envelope{"t": "error", "message": "桌面已切换或等待输入超时，已取消过期操作，请确认当前窗口。"})...):
		default:
		}
	}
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
	var retryIDR <-chan time.Time
	askIDR := func() {
		if q.paused.Load() || finishing.Load() {
			return
		}
		if wait := 350*time.Millisecond - time.Since(lastIDR); wait > 0 {
			// Don't wait for the next stats tick if the last ACK has
			// already arrived and there's no decodable frame left.
			if retryIDR == nil {
				retryIDR = time.After(wait)
			}
			return
		}
		retryIDR = nil
		lastIDR = time.Now()
		write([]byte(`{"t":"idr"}`))
	}
	recoverVideo := func() {
		if (via != "relay" || !window.full()) && q.needsKey() {
			askIDR()
		}
	}
	for {
		held.yield()
		// Process already buffered releases and control changes first.
		ready := held.ready
		if len(s.in) > 0 {
			ready = nil
		}
		select {
		case <-s.ctx.Done():
			return
		case <-ready:
			select {
			case <-s.replaced:
				held.reset()
				continue
			default:
			}
			if finishing.Load() {
				held.reset()
				continue
			}
			if !held.flush(s.ctx, write, notifyLate) {
				return
			}
		case <-held.expires:
			held.expire(notifyLate)
		case <-held.timeout:
			held.reset()
			if !write([]byte(`{"t":"release"}`)) {
				return
			}
		case <-onlyPrimary:
			// The worker moved to the only remaining screen. Congestion and
			// recovery must not replay an unplugged monitor from either copy.
			if active.Monitor != 0 && held.ready != nil {
				held.reset()
			}
			active.Monitor, desired.Monitor = 0, 0
		case <-retryIDR:
			retryIDR = nil
			recoverVideo()
		case <-q.Request:
			if via != "relay" || !window.full() {
				askIDR()
			}
		case <-tick.C:
			if time.Since(last) > stallLimit {
				s.stop(fmt.Sprintf("nothing from the viewer for %s", stallLimit))
				return
			}
			// A replacement keyframe may itself have overflowed the queue while
			// requests were throttled. Retry even if the desktop is now idle.
			recoverVideo()
			fps, idrs := frames.Swap(0), keys.Swap(0)
			kbps := sent.Swap(0) * 8 / 1000
			lines = metrics(time.Since(started), via, fps, kbps, rtt, true)
			if active.FPS != 0 && !finishing.Load() {
				active.Metrics = lines
				if !write(JSONBytes(Envelope{"t": "metrics", "metrics": lines})) {
					return
				}
			}
			if !q.paused.Load() && !held.active() && budget.Observe(active, fps, idrs) {
				active.FPS = budget.Ceiling
				if !write(JSONBytes(active)) {
					return
				}
				lastChange = time.Now()
				good, bad = 0, 0
			}
			d := q.Dropped.Load()
			if !q.paused.Load() && desired.FPS > 0 && !finishing.Load() {
				bad, good = observeNetwork(bad, good, d-prevDrop, fps)
				next := active
				if via == "relay" && window.limit.Load() != 0 {
					next.Kbps = window.target(active.Kbps, d-prevDrop, cap(q.Packets))
				}
				if next == active && time.Since(lastChange) >= 3*time.Second && (bad >= 3 || good >= 4) {
					next = adaptNetwork(active, desired, budget.Ceiling, bad >= 3, held.active())
					bad, good = 0, 0
				}
				if next != active {
					bad, good = 0, 0
					lastChange = time.Now()
					active = next
					if !write(JSONBytes(active)) {
						return
					}
				}
			}
			prevDrop = d
			if via == "relay" && window.limit.Load() != 0 {
				window.resize(active.Kbps, rtt)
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
				s.stop("a packet from the viewer did not open")
				return
			}
			var msg struct {
				T, Text, Code, Action string
				Queue, SessionID      int
				Time, Rtt             int64
				Received              *uint64
				Paused                *bool
				DisplayIDs            bool
			}
			if len(p) > 130<<10 || json.Unmarshal(p, &msg) != nil || len(msg.Text) > 65536 || len(msg.Code) > 48 {
				continue
			}
			last = time.Now()
			held.refresh()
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
					s.stop("switching to " + msg.Action + " failed")
					return
				}
				last = time.Now()
				held.refresh()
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
			case "pause":
				if msg.Paused == nil || !q.pause(*msg.Paused) {
					continue
				}
				bad, good = 0, 0
				prevDrop = q.Dropped.Load()
				lastChange = time.Now()
				held.reset()
				if !write(JSONBytes(Envelope{"t": "pause", "paused": *msg.Paused})) {
					return
				}
				if !*msg.Paused {
					lastIDR = time.Time{}
					askIDR()
				}
				continue
			case "relayAck":
				if via == "relay" && msg.Received != nil {
					// The initial ACK precedes the first config, so its round trip
					// excludes video queued on the last hop.
					sample := rtt
					if *msg.Received == 0 && window.limit.Load() == 0 {
						sample = max(1, time.Since(policySent).Milliseconds())
					}
					window.acknowledge(*msg.Received, active.Kbps, sample)
					q.latest.Store(window.limit.Load() != 0)
					recoverVideo()
				}
				continue
			case "feedback":
				if !q.paused.Load() && msg.Queue > 3 {
					bad += 2
					good = 0
				}
				continue
			case "config":
				var c Config
				if json.Unmarshal(p, &c) != nil {
					continue
				}
				if msg.DisplayIDs {
					displayIDs.Store(true)
				}
				c.Limit(s.control)
				c.Metrics = lines
				if active.Control && (!c.Control || c.Monitor != desired.Monitor) {
					held.reset()
					write([]byte(`{"t":"release"}`))
				}
				keepRate := c.FPS == desired.FPS && c.Kbps == desired.Kbps && c.Monitor == desired.Monitor && c.Height == desired.Height
				if !keepRate {
					budget = FrameBudget{Ceiling: c.FPS}
				}
				desired = c
				if keepRate {
					c.FPS, c.Kbps = active.FPS, active.Kbps
				}
				c.FPS = min(c.FPS, budget.Ceiling)
				active = c
				if via == "relay" && window.limit.Load() != 0 {
					window.resize(c.Kbps, rtt)
				}
				lastChange = time.Now()
				prevDrop = q.Dropped.Load()
				bad, good = 0, 0
				p = JSONBytes(c)
			case "release":
				// A normal all-up discards unsent viewer events but does not
				// invalidate a tool waiting for this very release.
				held.release()
				p = []byte(`{"t":"release"}`)
			case "idr":
				askIDR()
				continue
			case "sas":
				if !active.Control || !s.control {
					continue
				}
				if held.ready != nil {
					held.reset()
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
				if held.ready != nil {
					held.reset()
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
				if msg.T != "clipGet" && msg.T != "clipSet" {
					if q.paused.Load() {
						continue
					}
					if !held.send(msg.T, msg.Code, obj, p, write, notifyLate) {
						return
					}
					continue
				}
			default:
				continue
			}
			if !write(p) {
				return
			}
		}
	}
}
