package transport

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"sync"
	"time"
)

// Only actual input competes for the desktop. Media, clipboard, configuration
// and teardown never wait on a one-shot worker. The slot survives a handoff.
type inputGate struct {
	mu         sync.Mutex
	toolDone   chan struct{}
	stopTool   context.CancelFunc
	pointer    bool
	viewerDone chan struct{}
	quietUntil time.Time
	generation uint64
}

var ErrInputChanged = errors.New("desktop_session_changed")

// WaitInput is called by the one-shot RPC, never by the viewer. Give the
// viewer the next turn as soon as it has queued input, even between taps.
func (h *Host) WaitInput(ctx context.Context, pointer bool, interrupt context.CancelFunc) (func(), error) {
	g := &h.active.input
	g.mu.Lock()
	generation := g.generation
	for {
		if ctx.Err() != nil {
			g.mu.Unlock()
			return nil, ctx.Err()
		}
		if generation != g.generation {
			g.mu.Unlock()
			return nil, ErrInputChanged
		}
		busy := g.viewerDone
		if busy == nil {
			busy = g.toolDone
		}
		delay := time.Until(g.quietUntil)
		if busy == nil && delay <= 0 {
			g.toolDone = make(chan struct{})
			g.stopTool, g.pointer = interrupt, pointer
			g.mu.Unlock()
			return sync.OnceFunc(func() {
				g.mu.Lock()
				close(g.toolDone)
				g.toolDone, g.stopTool = nil, nil
				g.mu.Unlock()
			}), nil
		}
		g.mu.Unlock()
		if busy != nil {
			select {
			case <-busy:
			case <-ctx.Done():
				return nil, ctx.Err()
			}
		} else {
			select {
			case <-time.After(delay):
			case <-ctx.Done():
				return nil, ctx.Err()
			}
		}
		g.mu.Lock()
	}
}

func (g *inputGate) invalidate() {
	g.mu.Lock()
	g.generation++
	stop := g.stopTool
	g.mu.Unlock()
	if stop != nil {
		stop()
	}
}

// Windows may switch desktops without a viewer config packet. Do not
// deliver a buffered chord to a replacement session or another monitor.
type inputTarget struct {
	desktop          string
	session, monitor int
	displayed        bool
}

func (t *inputTarget) changed(p []byte) bool {
	if !bytes.Contains(p, []byte(`"display`)) && !bytes.Contains(p, []byte(`"sessions"`)) {
		return false
	}
	var m struct {
		T, Desktop         string
		CurrentID, Monitor int
	}
	if json.Unmarshal(p, &m) != nil {
		return false
	}
	switch m.T {
	case "displayProgress":
		return true
	case "display":
		changed := t.displayed && t.monitor != m.Monitor
		t.displayed, t.monitor = true, m.Monitor
		return changed
	case "sessions":
		changed := t.session != 0 && (t.session != m.CurrentID || t.desktop != m.Desktop)
		t.session, t.desktop = m.CurrentID, m.Desktop
		return changed
	}
	return false
}

// The session loop is the sole owner of the queue and sole writer to the
// worker. Keep entire chords and pointer sequences ordered, not just downs.
type viewerInput struct {
	heldInputs
	gate       *inputGate
	claim      chan struct{}
	ready      <-chan struct{}
	expires    <-chan time.Time
	deadline   time.Time
	interrupt  *time.Timer
	pending    [][]byte
	size       int
	blocked    bool
	generation uint64
}

func (v *viewerInput) clearQueue() {
	if v.interrupt != nil {
		v.interrupt.Stop()
		v.interrupt = nil
	}
	v.pending, v.ready, v.expires, v.size = nil, nil, nil, 0
}

func (v *viewerInput) release() {
	v.clearQueue()
	v.heldInputs.clear()
	v.blocked = false
}

func (v *viewerInput) reset() {
	v.release()
	if v.gate != nil {
		v.gate.invalidate()
	}
}

// Called after the matching up/release has gone to the worker. A delayed
// teardown of a replaced session cannot clear a newer viewer's reservation.
func (v *viewerInput) yield() {
	if v.claim == nil || v.active() || v.ready != nil {
		return
	}
	g := v.gate
	g.mu.Lock()
	if g.viewerDone == v.claim {
		g.viewerDone = nil
		g.quietUntil = time.Now().Add(35 * time.Millisecond)
	}
	close(v.claim)
	v.claim = nil
	g.mu.Unlock()
}

func (v *viewerInput) send(kind, code string, msg Envelope, p []byte, write func([]byte) bool, notify func()) bool {
	v.observe(kind, code, msg)
	if v.blocked {
		v.blocked = v.active()
		return true
	}
	if g := v.gate; g != nil && v.claim == nil {
		g.mu.Lock()
		// A passive pointer move need not perpetually postpone the next key.
		if kind != "move" || (g.toolDone != nil && g.pointer) {
			v.generation = g.generation
			v.claim = make(chan struct{})
			g.viewerDone = v.claim
			if v.ready = g.toolDone; v.ready != nil {
				// Short actions finish naturally. If typing is still in progress,
				// yield to the person, allowing the worker to clean up first.
				if g.stopTool != nil {
					v.interrupt = time.AfterFunc(200*time.Millisecond, g.stopTool)
				}
				const maxWait = 800 * time.Millisecond
				v.deadline = time.Now().Add(maxWait)
				v.expires = time.After(maxWait)
			}
		}
		g.mu.Unlock()
	}
	if v.ready == nil {
		return write(p)
	}
	if len(v.pending) >= 512 || v.size+len(p) > 1<<20 {
		v.expire(notify)
		return true
	}
	v.pending = append(v.pending, p)
	v.size += len(p)
	return true
}

func (v *viewerInput) expire(notify func()) {
	v.clearQueue()
	// Never turn the suffix of an expired chord into unmodified keystrokes.
	v.blocked = v.active()
	notify()
}

func (v *viewerInput) flush(ctx context.Context, write func([]byte) bool, notify func()) bool {
	v.gate.mu.Lock()
	stale := v.generation != v.gate.generation
	v.gate.mu.Unlock()
	if stale || time.Now().After(v.deadline) {
		v.expire(notify)
		return true
	}
	pending := v.pending
	v.clearQueue()
	for _, p := range pending {
		if ctx.Err() != nil || !write(p) {
			return false
		}
	}
	return true
}
