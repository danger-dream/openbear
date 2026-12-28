package windesk

import "time"

type eventCadence struct {
	start              time.Time
	count, consecutive int
}

func (c *eventCadence) excess(now time.Time, fps int) bool {
	if c.start.IsZero() {
		c.start = now
		return false
	}
	c.count++
	span := now.Sub(c.start)
	if span < 350*time.Millisecond {
		return false
	}
	// Ignore a single queue flush or a scheduler hiccup. Never discard a
	// compressed delta: subsequent pictures may depend on it.
	if float64(c.count) > span.Seconds()*float64(fps)*1.12+1 {
		c.consecutive++
	} else {
		c.consecutive = 0
	}
	c.start, c.count = now, 0
	return c.consecutive >= 2
}
