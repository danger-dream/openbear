//go:build linux

package linuxdesk

import (
	"github.com/jezek/xgb/xfixes"
)

// cursorWatch reads the X pointer through XFixes, its image only when the
// cursor changed.
type cursorWatch struct {
	x      *x11Session
	serial uint32
	have   bool
	shape  pointer
}

// newCursorWatch is nil where the server lacks XFixes 2, which names cursors.
func newCursorWatch(x *x11Session) *cursorWatch {
	if xfixes.Init(x.conn) != nil {
		return nil
	}
	if r, err := xfixes.QueryVersion(x.conn, 4, 0).Reply(); err != nil || r.MajorVersion < 2 {
		return nil
	}
	return &cursorWatch{x: x}
}

func (w *cursorWatch) read(mon x11Monitor) (pointer, bool) {
	r, err := xfixes.GetCursorImageAndName(w.x.conn).Reply()
	if err != nil || mon.Width <= 0 || mon.Height <= 0 {
		return pointer{}, false
	}
	if !w.have || r.CursorSerial != w.serial {
		w.serial, w.have = r.CursorSerial, true
		w.shape = cursorShape(r.Name, r.CursorImage, int(r.Width), int(r.Height), int(r.Xhot), int(r.Yhot))
	}
	p := w.shape
	p.X, p.Y = -1, -1
	if x, y := int(r.X)-mon.X, int(r.Y)-mon.Y; x >= 0 && y >= 0 && x < mon.Width && y < mon.Height {
		p.X, p.Y = unitPlace(x, mon.Width), unitPlace(y, mon.Height)
	}
	return p, true
}
