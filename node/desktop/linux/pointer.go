package linuxdesk

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"image"
	"image/png"
	"math"
	"strings"
	"time"
)

// The viewer draws the pointer itself, where its own mouse is, so that it
// follows the hand; the worker tells it the pointer's shape, and where the
// pointer is for when the viewer only watches or the desktop moves it.
const cursorEvery = 33 * time.Millisecond

// maxCursorImage: browsers take cursor images up to 128 pixels a side.
const maxCursorImage = 128

// pointer is the pointer as the viewer draws it: a CSS cursor for the shapes
// cursor themes name, else its image (a PNG data URL and its hot spot), and
// its place on the shared monitor, X and Y from 0 to 1 and negative off it.
// Drawn: the video shows it, so a viewer only watching draws none of its own.
type pointer struct {
	Shape   string
	Image   string
	HX, HY  int
	X, Y    float64
	Visible bool
	Drawn   bool
}

func (p pointer) sameShape(q pointer) bool {
	return p.Visible == q.Visible && p.Shape == q.Shape && p.Image == q.Image && p.HX == q.HX && p.HY == q.HY
}

type cursorMessage struct {
	T       string   `json:"t"`
	Visible bool     `json:"visible"`
	Drawn   bool     `json:"drawn"`
	Shape   string   `json:"shape,omitempty"`
	Image   string   `json:"image,omitempty"`
	HX      *int     `json:"hx,omitempty"`
	HY      *int     `json:"hy,omitempty"`
	X       *float64 `json:"x,omitempty"`
	Y       *float64 `json:"y,omitempty"`
}

// cursorPacket tells the viewer p, its shape only when it is not last's or
// nothing was sent yet: an image goes once, not with every move.
func cursorPacket(ctx context.Context, p, last pointer, first bool) packet {
	m := cursorMessage{T: "cursor", Visible: p.Visible, Drawn: p.Drawn}
	if first || !p.sameShape(last) {
		m.Shape, m.Image = p.Shape, p.Image
		if p.Image != "" {
			m.HX, m.HY = &p.HX, &p.HY
		}
	}
	if p.X >= 0 && p.Y >= 0 {
		m.X, m.Y = &p.X, &p.Y
	}
	b, _ := json.Marshal(m)
	return packet{jsonKind, b, ctx}
}

func unitPlace(v, size int) float64 {
	return math.Round(float64(v)/float64(size)*10000) / 10000
}

// themeCursors are the CSS cursors for the names X cursor themes give their
// pointers, the X core font's and the freedesktop ones alike.
var themeCursors = map[string]string{
	"left_ptr": "default", "default": "default", "arrow": "default", "top_left_arrow": "default",
	"xterm": "text", "text": "text", "ibeam": "text",
	"hand1": "pointer", "hand2": "pointer", "pointer": "pointer", "pointing_hand": "pointer",
	"watch": "wait", "wait": "wait",
	"left_ptr_watch": "progress", "progress": "progress",
	"crosshair": "crosshair", "cross": "crosshair", "tcross": "crosshair",
	"fleur": "move", "move": "move", "all-scroll": "move", "size_all": "move",
	"sb_h_double_arrow": "ew-resize", "h_double_arrow": "ew-resize", "ew-resize": "ew-resize", "size_hor": "ew-resize",
	"left_side": "ew-resize", "right_side": "ew-resize", "e-resize": "ew-resize", "w-resize": "ew-resize",
	"sb_v_double_arrow": "ns-resize", "v_double_arrow": "ns-resize", "ns-resize": "ns-resize", "size_ver": "ns-resize",
	"top_side": "ns-resize", "bottom_side": "ns-resize", "n-resize": "ns-resize", "s-resize": "ns-resize",
	"bd_double_arrow": "nwse-resize", "nwse-resize": "nwse-resize", "size_fdiag": "nwse-resize",
	"top_left_corner": "nwse-resize", "bottom_right_corner": "nwse-resize", "nw-resize": "nwse-resize", "se-resize": "nwse-resize",
	"fd_double_arrow": "nesw-resize", "nesw-resize": "nesw-resize", "size_bdiag": "nesw-resize",
	"top_right_corner": "nesw-resize", "bottom_left_corner": "nesw-resize", "ne-resize": "nesw-resize", "sw-resize": "nesw-resize",
	"col-resize": "col-resize", "split_h": "col-resize", "row-resize": "row-resize", "split_v": "row-resize",
	"not-allowed": "not-allowed", "crossed_circle": "not-allowed", "forbidden": "not-allowed", "no-drop": "not-allowed",
	"question_arrow": "help", "help": "help", "whats_this": "help",
	"grab": "grab", "openhand": "grab", "grabbing": "grabbing", "closedhand": "grabbing", "dnd-move": "grabbing",
	"zoom-in": "zoom-in", "zoom-out": "zoom-out",
}

// cursorShape is how the viewer draws an X pointer named name, of w by h
// premultiplied ARGB pixels: by its CSS cursor, else its image; none when
// every pixel is clear, as when a program hides the pointer.
func cursorShape(name string, argb []uint32, w, h, hx, hy int) pointer {
	blank := true
	for _, px := range argb {
		blank = blank && px>>24 == 0
	}
	if blank && len(argb) > 0 {
		return pointer{}
	}
	if shape, ok := themeCursors[strings.ToLower(name)]; ok {
		return pointer{Shape: shape, Visible: true}
	}
	if w <= 0 || h <= 0 || w > maxCursorImage || h > maxCursorImage || len(argb) < w*h {
		return pointer{Shape: "default", Visible: true}
	}
	img := image.NewNRGBA(image.Rect(0, 0, w, h))
	for i, px := range argb[:w*h] {
		a := uint32(px >> 24)
		if a == 0 {
			continue
		}
		unmul := func(c uint32) uint8 { return uint8(min(255, c*255/a)) }
		img.Pix[i*4], img.Pix[i*4+1], img.Pix[i*4+2], img.Pix[i*4+3] = unmul(px>>16&0xff), unmul(px>>8&0xff), unmul(px&0xff), uint8(a)
	}
	var out bytes.Buffer
	if png.Encode(&out, img) != nil {
		return pointer{Shape: "default", Visible: true}
	}
	return pointer{Image: "data:image/png;base64," + base64.StdEncoding.EncodeToString(out.Bytes()), HX: hx, HY: hy, Visible: true}
}
