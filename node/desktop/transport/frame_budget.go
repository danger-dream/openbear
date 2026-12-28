package transport

type FrameBudget struct {
	Ceiling int
	streak  int
}

func (b *FrameBudget) Observe(active Config, delivered, keys uint64) bool {
	if active.FPS <= 15 || delivered < 8 || keys*5 < delivered*4 || delivered*4 >= uint64(active.FPS)*3 {
		b.streak = 0
		return false
	}
	b.streak++
	if b.streak < 2 {
		return false
	}
	b.streak = 0
	b.Ceiling = max(15, active.FPS*3/4)
	return true
}

// A lone drop resets recovery but is not a congestion streak. Idle time is
// not evidence of spare bandwidth either.
func observeNetwork(bad, good int, lost, delivered uint64) (int, int) {
	if lost > 1 || (lost == 1 && delivered < 8) {
		return bad + 1, 0
	}
	if lost == 1 || delivered == 0 {
		return max(0, bad-1), 0
	}
	return max(0, bad-1), good + 1
}

func adaptNetwork(active, desired Config, ceiling int, congested, held bool) Config {
	if congested {
		// Keep the capture stream live on the first reductions. Cut FPS only
		// under sustained pressure, never in the middle of a drag or chord.
		if !held && active.Kbps <= max(700, desired.Kbps/2) {
			active.FPS = max(min(15, desired.FPS), active.FPS*3/4)
		}
		active.Kbps = max(min(700, desired.Kbps), active.Kbps*2/3)
	} else {
		active.Kbps = min(desired.Kbps, active.Kbps*5/4)
		if !held && active.Kbps >= desired.Kbps/2 {
			active.FPS = min(ceiling, active.FPS+8)
		}
	}
	return active
}
