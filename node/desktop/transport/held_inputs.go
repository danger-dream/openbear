package transport

import "time"

// Viewer traffic arrives at least once per heartbeat while a key is held.
// The controller's separate keepalive must not keep a drag alive on its own.
const inputSilence = 4 * time.Second

type heldInputs struct {
	keys    map[string]bool
	buttons [3]bool
	timer   *time.Timer
	timeout <-chan time.Time
}

func (h *heldInputs) active() bool {
	return len(h.keys) != 0 || h.buttons != [3]bool{}
}

func (h *heldInputs) clear() {
	if h.timer != nil {
		h.timer.Stop()
	}
	*h = heldInputs{}
}

func (h *heldInputs) refresh() {
	if h.timer != nil {
		h.timer.Reset(inputSilence)
	}
}

func (h *heldInputs) observe(kind, code string, msg Envelope) {
	down, ok := msg["down"].(bool)
	if !ok {
		return
	}
	switch kind {
	case "button":
		n, ok := msg["button"].(float64)
		if !ok || n < 0 || n > 2 || n != float64(int(n)) {
			return
		}
		h.buttons[int(n)] = down
	case "key":
		if down {
			if h.keys == nil {
				h.keys = make(map[string]bool)
			}
			h.keys[code] = true
		} else {
			delete(h.keys, code)
		}
	default:
		return
	}
	if !h.active() {
		h.clear()
	} else if h.timer == nil {
		h.timer = time.NewTimer(inputSilence)
		h.timeout = h.timer.C
	}
}
