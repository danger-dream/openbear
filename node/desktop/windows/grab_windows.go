//go:build windows

package windesk

import (
	"unsafe"
)

var (
	bitBlt    = gdi.NewProc("BitBlt")
	flushGDI  = gdi.NewProc("GdiFlush")
	freeGDI   = gdi.NewProc("DeleteObject")
	getCursor = user.NewProc("GetCursorInfo")
	getIcon   = user.NewProc("GetIconInfo")
	drawIcon  = user.NewProc("DrawIconEx")
)

type bitmapHeader struct {
	size          uint32
	width, height int32
	planes, bits  uint16
	rest          [6]uint32
}

type cursorInfo struct {
	size, flags uint32
	cursor      uintptr
	x, y        int32
}

type iconInfo struct {
	icon, hotX, hotY uint32
	mask, color      uintptr
}

func drawPointer(dc uintptr, m monitor) {
	var c cursorInfo
	c.size = uint32(unsafe.Sizeof(c))
	if ok, _, _ := getCursor.Call(uintptr(unsafe.Pointer(&c))); ok == 0 || c.flags&1 == 0 || c.cursor == 0 {
		return
	}
	var i iconInfo
	if ok, _, _ := getIcon.Call(c.cursor, uintptr(unsafe.Pointer(&i))); ok == 0 {
		return
	}
	x, y := int(c.x)-m.left-int(i.hotX), int(c.y)-m.top-int(i.hotY)
	drawIcon.Call(dc, uintptr(x), uintptr(y), c.cursor, 0, 0, 0, 0, 3)
	if i.mask != 0 {
		freeGDI.Call(i.mask)
	}
	if i.color != 0 {
		freeGDI.Call(i.color)
	}
}
