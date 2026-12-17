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
