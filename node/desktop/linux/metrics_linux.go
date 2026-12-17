package linuxdesk

import (
	"fmt"

	"github.com/jezek/xgb"
	"github.com/jezek/xgb/shape"
	"github.com/jezek/xgb/xproto"
)

type statsCard struct {
	win    xproto.Window
	gc     xproto.Gcontext
	mon    x11Monitor
	mask   xproto.Pixmap
	maskGC xproto.Gcontext
}

// All resources belong to the per-session X client. Closing it also removes
// the overlay and the local stop shortcut on a broken connection.
func (s *x11Session) newCard() (*statsCard, error) {
	c := s.conn
	if err := shape.Init(c); err != nil {
		return nil, err
	}
	win, err := xproto.NewWindowId(c)
	if err != nil {
		return nil, err
	}
	const bg = 0x10111d
	if err = xproto.CreateWindowChecked(c, s.screen.RootDepth, win, s.root, 0, 0, 101, 119, 0, xproto.WindowClassInputOutput, s.screen.RootVisual, xproto.CwBackPixel|xproto.CwOverrideRedirect, []uint32{bg, 1}).Check(); err != nil {
		return nil, err
	}
	if err = shape.RectanglesChecked(c, shape.SoSet, shape.SkInput, xproto.ClipOrderingUnsorted, win, 0, 0, nil).Check(); err != nil {
		return nil, err
	}
	shape.Rectangles(c, shape.SoSet, shape.SkBounding, xproto.ClipOrderingUnsorted, win, 0, 0, []xproto.Rectangle{{X: 4, Width: 93, Height: 119}, {X: 2, Y: 1, Width: 97, Height: 117}, {X: 1, Y: 2, Width: 99, Height: 115}, {Y: 4, Width: 101, Height: 111}})
	alpha := make([]byte, 4)
	xgb.Put32(alpha, 0xbfffffff)
	xproto.ChangeProperty(c, xproto.PropModeReplace, win, s.internAtom("_NET_WM_WINDOW_OPACITY"), xproto.AtomCardinal, 32, 1, alpha)
	font, err := xproto.NewFontId(c)
	if err != nil {
		return nil, err
	}
	if err = xproto.OpenFontChecked(c, font, 4, "7x13").Check(); err != nil {
		if err = xproto.OpenFontChecked(c, font, 5, "fixed").Check(); err != nil {
			return nil, err
		}
	}
	gc, err := xproto.NewGcontextId(c)
	if err != nil {
		return nil, err
	}
	if err = xproto.CreateGCChecked(c, gc, xproto.Drawable(win), xproto.GcForeground|xproto.GcBackground|xproto.GcFont, []uint32{0xffffff, bg, uint32(font)}).Check(); err != nil {
		return nil, err
	}
	xproto.GrabKey(c, false, s.root, xproto.ModMaskShift|xproto.ModMaskControl|xproto.ModMask1, xproto.Keycode(domKeyToX11["Escape"]), xproto.GrabModeAsync, xproto.GrabModeAsync)
	card := &statsCard{win: win, gc: gc}
	compositor := s.internAtom(fmt.Sprintf("_NET_WM_CM_S%d", c.DefaultScreen))
	owner, _ := xproto.GetSelectionOwner(c, compositor).Reply()
	if owner == nil || owner.Owner == 0 {
		mask, err := xproto.NewPixmapId(c)
		if err != nil {
			return nil, err
		}
		if err = xproto.CreatePixmapChecked(c, 1, mask, xproto.Drawable(win), 101, 119).Check(); err != nil {
			return nil, err
		}
		gc, err := xproto.NewGcontextId(c)
		if err != nil {
			return nil, err
		}
		if err = xproto.CreateGCChecked(c, gc, xproto.Drawable(mask), xproto.GcForeground|xproto.GcFont, []uint32{1, uint32(font)}).Check(); err != nil {
			return nil, err
		}
		card.mask, card.maskGC = mask, gc
	}
	return card, nil
}

func (card *statsCard) draw(c *xgb.Conn, mon x11Monitor, lines [5]string, w, h int) {
	if card.mon != mon {
		x := mon.X + max(0, mon.Width-115)
		y := mon.Y + max(0, mon.Height-183)
		xproto.ConfigureWindow(c, card.win, xproto.ConfigWindowX|xproto.ConfigWindowY, []uint32{uint32(x), uint32(y)})
		xproto.MapWindow(c, card.win)
		card.mon = mon
	}
	xproto.ConfigureWindow(c, card.win, xproto.ConfigWindowStackMode, []uint32{xproto.StackModeAbove})
	// Core X11 fonts are also present on minimal desktops without fontconfig.
	switch lines[1] {
	case "局域网直连":
		lines[1] = "LAN"
	case "组网直连":
		lines[1] = "Mesh"
	case "主控中继":
		lines[1] = "Relay"
	}
	// Uncomposited X11 ignores the opacity property. A one-bit screen
	// leaves the desktop visible between pixels while keeping glyphs intact.
	if card.mask != 0 {
		dst := xproto.Drawable(card.mask)
		xproto.ChangeGC(c, card.maskGC, xproto.GcForeground, []uint32{0})
		xproto.PolyFillRectangle(c, dst, card.maskGC, []xproto.Rectangle{{Width: 101, Height: 119}})
		xproto.ChangeGC(c, card.maskGC, xproto.GcForeground, []uint32{1})
		xproto.PolyFillRectangle(c, dst, card.maskGC, []xproto.Rectangle{{X: 4, Width: 93, Height: 119}, {X: 2, Y: 1, Width: 97, Height: 117}, {X: 1, Y: 2, Width: 99, Height: 115}, {Y: 4, Width: 101, Height: 111}})
		points := make([]xproto.Point, 0, 3000)
		for y := int16(0); y < 119; y++ {
			for x := (y * 3) % 7; x < 101; x += 7 {
				points = append(points, xproto.Point{X: x, Y: y})
			}
		}
		xproto.ChangeGC(c, card.maskGC, xproto.GcForeground, []uint32{0})
		xproto.PolyPoint(c, 0, dst, card.maskGC, points)
		xproto.ChangeGC(c, card.maskGC, xproto.GcForeground, []uint32{1})
		for i, line := range append(lines[:], fmt.Sprintf("%dx%d", w, h)) {
			text := append([]byte{byte(len(line)), 0}, line...)
			for _, dx := range []int16{-1, 0, 1} {
				xproto.PolyText8(c, dst, card.maskGC, 9+dx, int16(20+17*i), text)
			}
		}
		shape.Mask(c, shape.SoSet, shape.SkBounding, card.win, 0, 0, card.mask)
	}
	for i, line := range append(lines[:], fmt.Sprintf("%dx%d", w, h)) {
		text := fmt.Sprintf("%-12.12s", line)
		xproto.ImageText8(c, byte(len(text)), xproto.Drawable(card.win), card.gc, 9, int16(20+i*17), text)
	}
}
