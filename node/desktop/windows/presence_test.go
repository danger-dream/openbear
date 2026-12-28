package windesk

import "testing"

func TestDesktopPresence(t *testing.T) {
	active := desktopSeat{active: true, console: true, valid: true, unlocked: true}
	locked := desktopSeat{active: true, console: true, valid: true}
	remote := desktopSeat{active: true, valid: true, unlocked: true}
	detached := desktopSeat{detached: true}
	for _, c := range []struct {
		seats         []desktopSeat
		kind, surface string
		ready         bool
	}{
		{nil, "signin", "console", false},
		{[]desktopSeat{{console: true}, detached}, "disconnected", "", false},
		{[]desktopSeat{remote, {console: true}}, "desktop", "remote", true},
		{[]desktopSeat{active, detached}, "desktop", "console", true},
		{[]desktopSeat{locked, detached}, "locked", "console", false},
		{[]desktopSeat{active, remote}, "ambiguous", "", false},
		{[]desktopSeat{{active: true}}, "unknown", "remote", false},
	} {
		s := desktopPresence(c.seats)
		if s.Kind != c.kind || s.Surface != c.surface || s.Ready != c.ready || s.Message == "" {
			t.Errorf("%+v -> %+v", c, s)
		}
	}
}
