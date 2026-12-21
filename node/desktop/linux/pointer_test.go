package linuxdesk

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"image/color"
	"image/png"
	"strings"
	"testing"
)

func TestCursorShape(t *testing.T) {
	px := []uint32{0xff000000, 0x80404040}
	if p := cursorShape("xterm", px, 2, 1, 0, 0); p != (pointer{Shape: "text", Visible: true}) {
		t.Fatalf("a themed name: %+v", p)
	}
	if p := cursorShape("left_ptr", []uint32{0, 0}, 2, 1, 0, 0); p.Visible {
		t.Fatal("a clear cursor is a hidden one")
	}
	if p := cursorShape("", px, 300, 1, 0, 0); p.Shape != "default" || p.Image != "" {
		t.Fatalf("one too large for the browser: %+v", p)
	}
	p := cursorShape("my-app-brush", px, 2, 1, 1, 0)
	if p.Shape != "" || p.HX != 1 || !p.Visible || !strings.HasPrefix(p.Image, "data:image/png;base64,") {
		t.Fatalf("an unknown one: %+v", p)
	}
	raw, _ := base64.StdEncoding.DecodeString(strings.TrimPrefix(p.Image, "data:image/png;base64,"))
	img, err := png.Decode(bytes.NewReader(raw))
	if err != nil {
		t.Fatal(err)
	}
	// Premultiplied 0x40 at alpha 0x80 is about 0x80 straight.
	if c := color.NRGBAModel.Convert(img.At(1, 0)).(color.NRGBA); c.R < 0x7f || c.R > 0x80 || c.A != 0x80 {
		t.Fatalf("not unpremultiplied: %+v", c)
	}
}

func TestLinuxCursorPacket(t *testing.T) {
	ctx := context.Background()
	text := pointer{Shape: "text", X: 0.25, Y: 0.5, Visible: true, Drawn: true}
	b := cursorPacket(ctx, text, pointer{}, true).data
	var o map[string]any
	if !bytes.HasPrefix(b, []byte(`{"t":"cursor"`)) || json.Unmarshal(b, &o) != nil || o["shape"] != "text" || o["drawn"] != true || o["x"] != 0.25 {
		t.Fatalf("%s", b)
	}
	moved := text
	moved.X = -1
	var again map[string]any
	json.Unmarshal(cursorPacket(ctx, moved, text, false).data, &again)
	if _, ok := again["shape"]; ok {
		t.Fatal("the shape went again")
	}
}
