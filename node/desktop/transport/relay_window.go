package transport

import "sync/atomic"

// Tunnel acknowledgements stop at the controller. Only the viewer can say
// which video bytes have crossed the last hop. Count plaintext packet bytes
// on both ends, before decoding and independently of the audio/control stream.
type relayWindow struct {
	sent, received atomic.Uint64
	limit          atomic.Uint64 // zero until the viewer opts in
	wake           chan struct{}
	baseRTT        int64
	previous       uint64
}

func (w *relayWindow) notify() {
	select {
	case w.wake <- struct{}{}:
	default:
	}
}

// One minimum observed round trip plus a small burst. Using the current RTT
// here instead would let a growing queue increase its own allowance.
func (w *relayWindow) resize(kbps int, rtt int64) {
	if rtt > 0 && (w.baseRTT == 0 || rtt < w.baseRTT) {
		w.baseRTT = rtt
	}
	ms := w.baseRTT
	if ms == 0 {
		ms = 100
	}
	budget := uint64(max(24<<10, min(256<<10, max(1, kbps)*int(min(ms, 320)+80)/8)))
	if w.limit.Swap(budget) != budget {
		w.notify()
	}
}

func (w *relayWindow) acknowledge(n uint64, kbps int, rtt int64) {
	if n > w.sent.Load() || n < w.received.Load() {
		return
	}
	if w.limit.Load() == 0 {
		w.resize(kbps, rtt)
	}
	if w.received.Swap(n) != n {
		w.notify()
	}
}

// Sample once per stats tick. Low delivery alone may just mean an idle
// screen. Only fast-track a cut after a whole queue of frames was lost.
func (w *relayWindow) target(kbps int, lost uint64, queue int) int {
	n := w.received.Load()
	delivered := int((n - w.previous) * 8 / 1000)
	w.previous = n
	if lost < uint64(queue) || delivered == 0 || delivered >= kbps*3/4 {
		return kbps
	}
	return min(kbps, max(700, delivered*9/10))
}

// Always allow one whole frame, even a keyframe larger than the window.
func (w *relayWindow) full() bool {
	limit := w.limit.Load()
	return limit != 0 && w.sent.Load()-w.received.Load() >= limit
}
