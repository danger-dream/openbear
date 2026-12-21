//go:build windows

package windesk

import (
	"bytes"
	"encoding/base64"
	"image"
	"image/color"
	"image/png"
	"os"
	"path/filepath"
	"unsafe"
)

var (
	loadCursor      = user.NewProc("LoadCursorW")
	copyIcon        = user.NewProc("CopyIcon")
	createCursor    = user.NewProc("CreateCursor")
	destroyCursor   = user.NewProc("DestroyCursor")
	setSystemCursor = user.NewProc("SetSystemCursor")
	systemParams    = user.NewProc("SystemParametersInfoW")
	getDC           = user.NewProc("GetDC")
	releaseDC       = user.NewProc("ReleaseDC")
	getObject       = gdi.NewProc("GetObjectW")
	getDIBits       = gdi.NewProc("GetDIBits")
)

// standardCursors are the system pointers with a CSS cursor of the same
// meaning, by resource id; the viewer draws any other from its image.
// Covers every id in systemCursors so hiding never turns one into a blank image.
var standardCursors = map[uint32]string{
	32512: "default", 32513: "text", 32514: "wait", 32515: "crosshair", 32516: "default",
	32642: "nwse-resize", 32643: "nesw-resize", 32644: "ew-resize", 32645: "ns-resize",
	32646: "move", 32648: "not-allowed", 32649: "pointer", 32650: "progress", 32651: "help",
	32671: "pointer", 32672: "pointer",
}

// systemCursors are all the system pointers, which hiding replaces.
var systemCursors = []uint32{32512, 32513, 32514, 32515, 32516, 32642, 32643, 32644, 32645, 32646, 32648, 32649, 32650, 32651, 32671, 32672}

// maxCursorImage: browsers take cursor images up to 128 pixels a side.
const maxCursorImage = 128

type bitmapObject struct {
	kind, width, height, widthBytes int32
	planes, bitsPixel               uint16
	bits                            uintptr
}

type cursorReader struct {
	names  map[uintptr]string
	images map[uintptr]pointer
}

// newCursorReader knows the standard pointers by their handles: the system
// keeps one handle per pointer, even while hiding changes its image.
func newCursorReader() *cursorReader {
	r := &cursorReader{names: map[uintptr]string{}, images: map[uintptr]pointer{}}
	for id, name := range standardCursors {
		if h, _, _ := loadCursor.Call(0, uintptr(id)); h != 0 {
			r.names[h] = name
		}
	}
	return r
}

func (r *cursorReader) read(m monitor) (pointer, bool) {
	var c cursorInfo
	c.size = uint32(unsafe.Sizeof(c))
	if ok, _, _ := getCursor.Call(uintptr(unsafe.Pointer(&c))); ok == 0 || m.Width <= 0 || m.Height <= 0 {
		return pointer{}, false
	}
	p := pointer{X: -1, Y: -1, Visible: c.flags&1 != 0 && c.cursor != 0}
	if x, y := int(c.x)-m.left, int(c.y)-m.top; x >= 0 && y >= 0 && x < m.Width && y < m.Height {
		p.X, p.Y = unitPlace(x, m.Width), unitPlace(y, m.Height)
	}
	if !p.Visible {
		return p, true
	}
	if name, ok := r.names[c.cursor]; ok {
		p.Shape = name
		return p, true
	}
	img, ok := r.images[c.cursor]
	if !ok {
		if len(r.images) >= 64 {
			clear(r.images)
		}
		img = pointer{Shape: "default"}
		if data, hx, hy, ok := cursorImage(c.cursor); ok {
			img = pointer{Image: data, HX: hx, HY: hy}
		}
		r.images[c.cursor] = img
	}
	p.Shape, p.Image, p.HX, p.HY = img.Shape, img.Image, img.HX, img.HY
	return p, true
}

// cursorPos reports the system pointer's coordinates when visible on m.
func cursorPos(m monitor) (int32, int32, bool) {
	var c cursorInfo
	c.size = uint32(unsafe.Sizeof(c))
	if ok, _, _ := getCursor.Call(uintptr(unsafe.Pointer(&c))); ok == 0 || c.flags&1 == 0 || c.cursor == 0 {
		return 0, 0, false
	}
	x, y := int(c.x)-m.left, int(c.y)-m.top
	if x < 0 || y < 0 || x >= m.Width || y >= m.Height {
		return 0, 0, false
	}
	return c.x, c.y, true
}

// cursorImage is a pointer's image as a PNG data URL and its hot spot.
// A monochrome pointer's inverting pixels, which an image cannot show,
// come out black.
func cursorImage(h uintptr) (string, int, int, bool) {
	var ii iconInfo
	if ok, _, _ := getIcon.Call(h, uintptr(unsafe.Pointer(&ii))); ok == 0 {
		return "", 0, 0, false
	}
	defer func() {
		if ii.mask != 0 {
			freeGDI.Call(ii.mask)
		}
		if ii.color != 0 {
			freeGDI.Call(ii.color)
		}
	}()
	mono := ii.color == 0
	src := ii.color
	if mono {
		src = ii.mask
	}
	var bm bitmapObject
	if n, _, _ := getObject.Call(src, unsafe.Sizeof(bm), uintptr(unsafe.Pointer(&bm))); n == 0 {
		return "", 0, 0, false
	}
	w, ht := int(bm.width), int(bm.height)
	if mono {
		ht /= 2
	}
	if w <= 0 || ht <= 0 || w > maxCursorImage || ht > maxCursorImage {
		return "", 0, 0, false
	}
	dc, _, _ := getDC.Call(0)
	if dc == 0 {
		return "", 0, 0, false
	}
	defer releaseDC.Call(0, dc)
	read := func(b uintptr, rows int) []byte {
		hdr := bitmapHeader{size: 40, width: int32(w), height: -int32(rows), planes: 1, bits: 32}
		buf := make([]byte, w*rows*4)
		if n, _, _ := getDIBits.Call(dc, b, 0, uintptr(rows), uintptr(unsafe.Pointer(&buf[0])), uintptr(unsafe.Pointer(&hdr)), 0); int(n) != rows {
			return nil
		}
		return buf
	}
	img := image.NewNRGBA(image.Rect(0, 0, w, ht))
	if mono {
		m := read(ii.mask, ht*2)
		if m == nil {
			return "", 0, 0, false
		}
		for y := range ht {
			for x := range w {
				and, xor := m[(y*w+x)*4] != 0, m[((y+ht)*w+x)*4] != 0
				switch {
				case and && !xor:
				case !and && xor:
					img.SetNRGBA(x, y, color.NRGBA{255, 255, 255, 255})
				default:
					img.SetNRGBA(x, y, color.NRGBA{0, 0, 0, 255})
				}
			}
		}
	} else {
		c := read(ii.color, ht)
		if c == nil {
			return "", 0, 0, false
		}
		alpha := false
		for i := 3; i < len(c); i += 4 {
			alpha = alpha || c[i] != 0
		}
		var m []byte
		if !alpha && ii.mask != 0 {
			m = read(ii.mask, ht)
		}
		for i := 0; i < w*ht; i++ {
			a := c[i*4+3]
			if !alpha {
				a = 255
				if m != nil && m[i*4] != 0 {
					a = 0
				}
			}
			img.Pix[i*4], img.Pix[i*4+1], img.Pix[i*4+2], img.Pix[i*4+3] = c[i*4+2], c[i*4+1], c[i*4], a
		}
	}
	hasVisible := false
	for i := 3; i < len(img.Pix); i += 4 {
		if img.Pix[i] != 0 {
			hasVisible = true
			break
		}
	}
	if !hasVisible {
		return "", 0, 0, false
	}
	var out bytes.Buffer
	if png.Encode(&out, img) != nil {
		return "", 0, 0, false
	}
	return "data:image/png;base64," + base64.StdEncoding.EncodeToString(out.Bytes()), int(ii.hotX), int(ii.hotY), true
}

// cursorHider swaps every system pointer's image for a transparent one and
// back. A marker file says they are hidden, so that a worker that ended
// without showing them again has the next one restore them.
type cursorHider struct {
	saved  map[uint32]uintptr
	marker string
}

func cursorMarkerPath() string {
	return filepath.Join(os.Getenv("ProgramData"), "OpenBear", "desktop-pointer-hidden")
}

func cursorHiddenMarkerExists() bool {
	_, err := os.Stat(cursorMarkerPath())
	return err == nil
}

// restoreSystemCursors reloads the system cursor scheme and clears the hidden marker.
func restoreSystemCursors() {
	if ok, _, _ := systemParams.Call(0x57, 0, 0, 0); ok != 0 { // SPI_SETCURSORS
		_ = os.Remove(cursorMarkerPath())
	}
}

func newCursorHider() *cursorHider {
	h := &cursorHider{marker: cursorMarkerPath()}
	if cursorHiddenMarkerExists() {
		// The originals went with that worker: the default set comes back.
		restoreSystemCursors()
	}
	return h
}

func (h *cursorHider) set(hide bool) {
	if hide == (h.saved != nil) {
		return
	}
	if !hide {
		restored := true
		for id, c := range h.saved {
			if ok, _, _ := setSystemCursor.Call(c, uintptr(id)); ok == 0 {
				destroyCursor.Call(c)
				restored = false
			}
		}
		h.saved = nil
		if restored {
			_ = os.Remove(h.marker)
		} else {
			restoreSystemCursors()
		}
		return
	}
	and, xor := bytes.Repeat([]byte{0xff}, 128), make([]byte, 128)
	blank, _, _ := createCursor.Call(0, 0, 0, 32, 32, uintptr(unsafe.Pointer(&and[0])), uintptr(unsafe.Pointer(&xor[0])))
	if blank == 0 {
		return
	}
	defer destroyCursor.Call(blank)
	// Never overwrite a pending recovery or hide without a recovery marker.
	if os.MkdirAll(filepath.Dir(h.marker), 0o755) != nil {
		return
	}
	marker, err := os.OpenFile(h.marker, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
	if err != nil || marker.Close() != nil {
		return
	}
	h.saved = map[uint32]uintptr{}
	for _, id := range systemCursors {
		cur, _, _ := loadCursor.Call(0, uintptr(id))
		if cur == 0 {
			continue
		}
		orig, _, _ := copyIcon.Call(cur)
		b, _, _ := copyIcon.Call(blank)
		if orig != 0 && b != 0 {
			// SetSystemCursor takes b and destroys it.
			if ok, _, _ := setSystemCursor.Call(b, uintptr(id)); ok != 0 {
				h.saved[id] = orig
				continue
			}
		}
		if orig != 0 {
			destroyCursor.Call(orig)
		}
		if b != 0 {
			destroyCursor.Call(b)
		}
	}
}
