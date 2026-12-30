//go:build linux

package linuxdesk

import (
	"context"
	"errors"
	"fmt"
	"math"
	"os"
	"strings"
	"sync"
	"sync/atomic"
	"time"
	"unicode/utf8"

	"github.com/jezek/xgb"
	"github.com/jezek/xgb/randr"
	"github.com/jezek/xgb/shm"
	"github.com/jezek/xgb/xproto"
	"github.com/jezek/xgb/xtest"
	"golang.org/x/sys/unix"
)

// DOM KeyboardEvent.code -> X11 evdev keycode (evdev + 8).
var domKeyToX11 = func() map[string]byte {
	m := map[string]byte{}
	rows := []struct {
		first int
		names []string
	}{
		{1, []string{"Escape", "Digit1", "Digit2", "Digit3", "Digit4", "Digit5", "Digit6", "Digit7", "Digit8", "Digit9", "Digit0", "Minus", "Equal", "Backspace", "Tab"}},
		{16, []string{"KeyQ", "KeyW", "KeyE", "KeyR", "KeyT", "KeyY", "KeyU", "KeyI", "KeyO", "KeyP", "BracketLeft", "BracketRight", "Enter", "ControlLeft"}},
		{30, []string{"KeyA", "KeyS", "KeyD", "KeyF", "KeyG", "KeyH", "KeyJ", "KeyK", "KeyL", "Semicolon", "Quote", "Backquote", "ShiftLeft", "Backslash"}},
		{44, []string{"KeyZ", "KeyX", "KeyC", "KeyV", "KeyB", "KeyN", "KeyM", "Comma", "Period", "Slash", "ShiftRight", "NumpadMultiply", "AltLeft", "Space", "CapsLock"}},
		{59, []string{"F1", "F2", "F3", "F4", "F5", "F6", "F7", "F8", "F9", "F10", "NumLock", "ScrollLock"}},
		{71, []string{"Numpad7", "Numpad8", "Numpad9", "NumpadSubtract", "Numpad4", "Numpad5", "Numpad6", "NumpadAdd", "Numpad1", "Numpad2", "Numpad3", "Numpad0", "NumpadDecimal"}},
		{86, []string{"IntlBackslash", "F11", "F12"}},
		{96, []string{"NumpadEnter", "ControlRight", "NumpadDivide", "PrintScreen", "AltRight"}},
		{102, []string{"Home", "ArrowUp", "PageUp", "ArrowLeft", "ArrowRight", "End", "ArrowDown", "PageDown", "Insert", "Delete"}},
		{113, []string{"AudioVolumeMute", "AudioVolumeDown", "AudioVolumeUp"}},
		{117, []string{"NumpadEqual"}},
		{119, []string{"Pause"}},
		{125, []string{"MetaLeft", "MetaRight", "ContextMenu"}},
		{163, []string{"MediaTrackNext", "MediaPlayPause", "MediaTrackPrevious", "MediaStop"}},
		{183, []string{"F13", "F14", "F15", "F16", "F17", "F18", "F19", "F20", "F21", "F22", "F23", "F24"}},
	}
	for _, r := range rows {
		for i, name := range r.names {
			m[name] = byte(r.first + i + 8)
		}
	}
	return m
}()

type x11Monitor struct {
	output  randr.Output
	primary bool
	Name    string `json:"name"`
	Width   int    `json:"width"`
	Height  int    `json:"height"`
	X       int    `json:"-"`
	Y       int    `json:"-"`
}

func (m x11Monitor) scaledSize(capH int) (int, int) {
	h := min(m.Height, capH) &^ 1
	w := min((m.Width*h+m.Height)/(2*m.Height)*2, m.Width&^1)
	return max(2, w), max(2, h)
}

type x11Session struct {
	conn     *xgb.Conn
	screen   *xproto.ScreenInfo
	root     xproto.Window
	hasXTest bool
	hasSHM   bool
	hasRandR bool

	// Input state
	inMu        sync.Mutex
	heldKeys    map[byte]bool
	heldButtons map[byte]bool
	scrollAcc   [2]float64
	spareKeys   []byte

	// Clipboard state via X11 Selection protocol (pure Go, no Tk/xclip)
	clipMu      sync.Mutex
	clipWin     xproto.Window
	clipText    string
	atomClip    xproto.Atom
	atomUTF8    xproto.Atom
	atomString  xproto.Atom
	atomTargets xproto.Atom
	atomProp    xproto.Atom
	clipRead    atomic.Pointer[selectionRead]
	readMu      sync.Mutex
	clipLimit   int
	atomIncr    xproto.Atom
	stopEvents  chan struct{}
	stopSharing chan struct{}
}

func canReadScreen() bool {
	display := os.Getenv("DISPLAY")
	if display == "" {
		display = detectHostX11Display()
	}
	if display == "" {
		return false
	}
	conn, err := xgb.NewConnDisplay(display)
	if err != nil {
		return false
	}
	defer conn.Close()
	setup := xproto.Setup(conn)
	if conn.DefaultScreen < 0 || conn.DefaultScreen >= len(setup.Roots) {
		return false
	}
	screen := setup.DefaultScreen(conn)
	if screen.WidthInPixels < 2 || screen.HeightInPixels < 2 {
		return false
	}
	geometry, err := xproto.GetGeometry(conn, xproto.Drawable(screen.Root)).Reply()
	return err == nil && geometry != nil && geometry.Width > 1 && geometry.Height > 1
}

func openX11(display string) (*x11Session, error) {
	return openX11WithLimit(display, maxText)
}

func openX11WithLimit(display string, clipboardLimit int) (*x11Session, error) {
	var conn *xgb.Conn
	var err error
	if display != "" {
		conn, err = xgb.NewConnDisplay(display)
	} else {
		conn, err = xgb.NewConn()
	}
	if err != nil {
		return nil, fmt.Errorf("无法连接 X11 显示服务 (%s): %w", display, err)
	}
	setup := xproto.Setup(conn)
	screen := setup.DefaultScreen(conn)
	s := &x11Session{
		conn:        conn,
		screen:      screen,
		root:        screen.Root,
		heldKeys:    map[byte]bool{},
		heldButtons: map[byte]bool{},
		clipLimit:   clipboardLimit,
		stopEvents:  make(chan struct{}),
		stopSharing: make(chan struct{}, 1),
	}

	if err := xtest.Init(conn); err == nil {
		if _, err := xtest.GetVersion(conn, 2, 2).Reply(); err == nil {
			s.hasXTest = true
		}
	}
	if err := shm.Init(conn); err == nil {
		if _, err := shm.QueryVersion(conn).Reply(); err == nil {
			s.hasSHM = true
		}
	}
	if err := randr.Init(conn); err == nil {
		if _, err := randr.QueryVersion(conn, 1, 5).Reply(); err == nil {
			s.hasRandR = true
		}
	}

	if s.hasXTest {
		s.discoverSpareKeycodes()
	}
	s.initClipboard()
	return s, nil
}

// OpenUserX11 is only for the short-lived, unprivileged desktop user worker.
// In particular it never probes other displays, containers or authority files.
func OpenUserX11(display string, clipboardLimit int) (*x11Session, error) {
	if display == "" || os.Geteuid() == 0 {
		return nil, errors.New("desktop_permission_denied")
	}
	return openX11WithLimit(display, clipboardLimit)
}

func (s *x11Session) userScreen() x11Monitor {
	monitors := s.Monitors()
	for _, m := range monitors {
		if m.primary {
			return m
		}
	}
	return monitors[0]
}

func (s *x11Session) Still() ([]byte, int, int, error) {
	mon := s.userScreen()
	if mon.Width*mon.Height > 32<<20 || s.screen.RootDepth != 24 && s.screen.RootDepth != 32 {
		return nil, 0, 0, errors.New("desktop_invalid_display")
	}
	// One frame only; no shared memory to keep alive after the session closes.
	r, err := xproto.GetImage(s.conn, xproto.ImageFormatZPixmap, xproto.Drawable(s.root),
		int16(mon.X), int16(mon.Y), uint16(mon.Width), uint16(mon.Height), 0xffffffff).Reply()
	if err != nil || r == nil {
		return nil, 0, 0, errors.New("desktop_capture_denied")
	}
	return r.Data, mon.Width, mon.Height, nil
}

func HasUserKey(code string) bool { return domKeyToX11[code] != 0 }

func (s *x11Session) tapChord(chord string) error {
	return postChord(chord, func(kind, detail byte) error {
		return xtest.FakeInputChecked(s.conn, kind, detail, 0, s.root, 0, 0, 0).Check()
	})
}

func postChord(chord string, post func(byte, byte) error) (err error) {
	codes := strings.Split(chord, "+")
	for _, code := range codes {
		if !HasUserKey(code) {
			return errors.New("desktop_input_denied")
		}
	}
	for i, code := range codes {
		detail := domKeyToX11[code]
		if post(xproto.KeyPress, detail) != nil {
			if i > 0 {
				return ErrInputIncomplete
			}
			return errors.New("desktop_input_denied")
		}
		defer func() {
			if post(xproto.KeyRelease, detail) != nil {
				err = ErrInputIncomplete
			}
		}()
	}
	return nil
}

// Unlike the continuous stream, a single request must report XTEST errors.
func (s *x11Session) Tap(code string, x, y float64) error {
	if !s.hasXTest {
		return errors.New("desktop_xtest_unavailable")
	}
	if code != "" {
		return s.tapChord(code)
	}
	mon := s.userScreen()
	px := int16(mon.X + int(math.Round(x*float64(mon.Width-1))))
	py := int16(mon.Y + int(math.Round(y*float64(mon.Height-1))))
	if xtest.FakeInputChecked(s.conn, xproto.MotionNotify, 0, 0, s.root, px, py, 0).Check() != nil ||
		xtest.FakeInputChecked(s.conn, xproto.ButtonPress, 1, 0, s.root, 0, 0, 0).Check() != nil {
		return errors.New("desktop_input_denied")
	}
	if xtest.FakeInputChecked(s.conn, xproto.ButtonRelease, 1, 0, s.root, 0, 0, 0).Check() != nil {
		return errors.New("desktop_input_incomplete")
	}
	return nil
}

func (s *x11Session) internAtom(name string) xproto.Atom {
	r, err := xproto.InternAtom(s.conn, false, uint16(len(name)), name).Reply()
	if err != nil || r == nil {
		return 0
	}
	return r.Atom
}

func (s *x11Session) initClipboard() {
	s.atomClip = s.internAtom("CLIPBOARD")
	s.atomUTF8 = s.internAtom("UTF8_STRING")
	s.atomString = s.internAtom("STRING")
	s.atomTargets = s.internAtom("TARGETS")
	s.atomProp = s.internAtom("BEARDESK_CLIP")
	s.atomIncr = s.internAtom("INCR")

	s.clipWin, _ = s.clipboardWindow()
	go s.eventLoop()
}

func (s *x11Session) clipboardWindow() (xproto.Window, error) {
	wid, err := xproto.NewWindowId(s.conn)
	if err != nil {
		return 0, err
	}
	err = xproto.CreateWindowChecked(
		s.conn, s.screen.RootDepth, wid, s.root,
		0, 0, 1, 1, 0, xproto.WindowClassInputOutput,
		s.screen.RootVisual, xproto.CwEventMask, []uint32{xproto.EventMaskPropertyChange},
	).Check()
	if err != nil {
		return 0, err
	}
	return wid, nil
}

// A late SelectionNotify or INCR chunk belongs to its requestor window,
// never to the next clipboard read after a timeout.
type selectionRead struct {
	win    xproto.Window
	result chan string
	parts  []byte // only used by the X event loop
}

func (s *x11Session) eventLoop() {
	for {
		ev, err := s.conn.WaitForEvent()
		if err != nil || ev == nil {
			select {
			case <-s.stopEvents:
				return
			default:
			}
			if ev == nil && err == nil {
				return
			}
			continue
		}
		switch e := ev.(type) {
		case xproto.KeyPressEvent:
			if e.Detail == xproto.Keycode(domKeyToX11["Escape"]) {
				select {
				case s.stopSharing <- struct{}{}:
				default:
				}
			}
		case xproto.SelectionRequestEvent:
			s.handleSelectionRequest(e)
		case xproto.SelectionNotifyEvent:
			if r := s.clipRead.Load(); r != nil && e.Requestor == r.win && e.Selection == s.atomClip {
				r.parts = nil
				s.receiveClipboard(r, e.Property)
			}
		case xproto.PropertyNotifyEvent:
			if r := s.clipRead.Load(); r != nil && r.parts != nil && e.Window == r.win && e.Atom == s.atomProp && e.State == xproto.PropertyNewValue {
				s.receiveClipboard(r, e.Atom)
			}
		}
	}
}

func (s *x11Session) handleSelectionRequest(e xproto.SelectionRequestEvent) {
	prop := e.Property
	if prop == 0 {
		prop = e.Target
	}
	notify := xproto.SelectionNotifyEvent{
		Time:      e.Time,
		Requestor: e.Requestor,
		Selection: e.Selection,
		Target:    e.Target,
		Property:  0,
	}
	s.clipMu.Lock()
	txt := s.clipText
	s.clipMu.Unlock()

	if e.Target == s.atomTargets {
		atoms := []byte{}
		for _, a := range []xproto.Atom{s.atomTargets, s.atomUTF8, s.atomString} {
			atoms = append(atoms, byte(a), byte(a>>8), byte(a>>16), byte(a>>24))
		}
		if xproto.ChangePropertyChecked(s.conn, xproto.PropModeReplace, e.Requestor, prop, xproto.AtomAtom, 32, uint32(len(atoms)/4), atoms).Check() == nil {
			notify.Property = prop
		}
	} else if e.Target == s.atomUTF8 || e.Target == s.atomString {
		data := []byte(txt)
		if xproto.ChangePropertyChecked(s.conn, xproto.PropModeReplace, e.Requestor, prop, e.Target, 8, uint32(len(data)), data).Check() == nil {
			notify.Property = prop
		}
	}
	_ = xproto.SendEventChecked(s.conn, false, e.Requestor, 0, string(notify.Bytes())).Check()
}

// Deleting the property acknowledges each INCR chunk. A UTF-8 character can
// straddle chunks, so validate the completed selection, not the pieces.
func (s *x11Session) receiveClipboard(read *selectionRead, property xproto.Atom) {
	if property == 0 || property != s.atomProp {
		read.finish(nil)
		return
	}
	unlimited := s.clipLimit <= 0
	longLen := uint32(0x1fffffff)
	remaining := 0
	if !unlimited {
		remaining = s.clipLimit - len(read.parts)
		if remaining < 0 {
			read.finish(nil)
			return
		}
		longLen = uint32(remaining/4 + 1)
	}
	r, err := xproto.GetProperty(s.conn, true, read.win, property, xproto.GetPropertyTypeAny, 0, longLen).Reply()
	switch {
	case err != nil || r == nil:
		read.finish(nil)
	case r.Type == s.atomIncr && r.Format == 32 && read.parts == nil:
		read.parts = []byte{}
	case !unlimited && (r.BytesAfter != 0 || len(r.Value) > remaining):
		read.finish(nil)
	case r.Format != 8 || r.Type != s.atomUTF8 && r.Type != s.atomString:
		read.finish(nil)
	case read.parts == nil:
		read.finish(r.Value)
	case len(r.Value) == 0:
		read.finish(read.parts)
	default:
		read.parts = append(read.parts, r.Value...)
	}
}

func (read *selectionRead) finish(data []byte) {
	read.parts = nil
	if !utf8.Valid(data) {
		data = nil
	}
	select {
	case read.result <- string(data):
	default:
	}
}

func (s *x11Session) SetClipboard(text string) error {
	if s.clipWin == 0 || s.atomClip == 0 {
		return errors.New("X11 剪贴板未就绪")
	}
	s.clipMu.Lock()
	s.clipText = text
	s.clipMu.Unlock()
	return xproto.SetSelectionOwnerChecked(s.conn, s.clipWin, s.atomClip, xproto.TimeCurrentTime).Check()
}

func (s *x11Session) GetClipboard(ctx context.Context) (string, error) {
	if s.clipWin == 0 || s.atomClip == 0 {
		return "", errors.New("X11 剪贴板未就绪")
	}
	s.readMu.Lock()
	defer s.readMu.Unlock()
	if ctx.Err() != nil {
		return "", ctx.Err()
	}
	// If we currently own CLIPBOARD, return directly.
	if own, err := xproto.GetSelectionOwner(s.conn, s.atomClip).Reply(); err == nil && own != nil && own.Owner == s.clipWin {
		s.clipMu.Lock()
		txt := s.clipText
		s.clipMu.Unlock()
		return txt, nil
	}
	win, err := s.clipboardWindow()
	if err != nil {
		return "", err
	}
	defer xproto.DestroyWindow(s.conn, win)
	read := &selectionRead{win: win, result: make(chan string, 1)}
	s.clipRead.Store(read)
	defer s.clipRead.Store(nil)
	if err := xproto.ConvertSelectionChecked(s.conn, win, s.atomClip, s.atomUTF8, s.atomProp, xproto.TimeCurrentTime).Check(); err != nil {
		return "", err
	}
	select {
	case txt := <-read.result:
		if txt == "" {
			return "", errors.New("无法读取剪贴板文本或内容超过传输上限")
		}
		return txt, nil
	case <-time.After(10 * time.Second):
		return "", errors.New("读取 X11 剪贴板超时或剪贴板无文本")
	case <-ctx.Done():
		return "", ctx.Err()
	}
}

func (s *x11Session) Monitors() []x11Monitor {
	var list []x11Monitor
	if s.hasRandR {
		if rep, err := randr.GetMonitors(s.conn, s.root, true).Reply(); err == nil && rep != nil {
			for i, m := range rep.Monitors {
				if m.Width < 2 || m.Height < 2 {
					continue
				}
				name := fmt.Sprintf("显示器 %d", i+1)
				if m.Name != 0 {
					if an, err := xproto.GetAtomName(s.conn, m.Name).Reply(); err == nil && an != nil && an.Name != "" {
						name = an.Name
					}
				}
				var output randr.Output
				if len(m.Outputs) == 1 {
					output = m.Outputs[0]
				}
				list = append(list, x11Monitor{
					output:  output,
					primary: m.Primary,
					Name:    name,
					Width:   int(m.Width),
					Height:  int(m.Height),
					X:       int(m.X),
					Y:       int(m.Y),
				})
			}
		}
	}
	if len(list) == 0 {
		list = append(list, x11Monitor{
			Name:   "主屏幕",
			Width:  int(s.screen.WidthInPixels),
			Height: int(s.screen.HeightInPixels),
		})
	}
	return list
}

func (s *x11Session) discoverSpareKeycodes() {
	setup := xproto.Setup(s.conn)
	lo := int(setup.MinKeycode)
	hi := int(setup.MaxKeycode)
	if hi < lo {
		return
	}
	used := map[byte]bool{}
	for _, kc := range domKeyToX11 {
		used[kc] = true
	}
	rep, err := xproto.GetKeyboardMapping(s.conn, xproto.Keycode(lo), byte(hi-lo+1)).Reply()
	if err != nil || rep == nil || rep.KeysymsPerKeycode == 0 {
		return
	}
	stride := int(rep.KeysymsPerKeycode)
	for kc := hi; kc >= lo; kc-- {
		if used[byte(kc)] {
			continue
		}
		off := (kc - lo) * stride
		empty := true
		for j := 0; j < stride && off+j < len(rep.Keysyms); j++ {
			if rep.Keysyms[off+j] != 0 {
				empty = false
				break
			}
		}
		if empty {
			s.spareKeys = append(s.spareKeys, byte(kc))
			if len(s.spareKeys) >= 8 {
				break
			}
		}
	}
}

func (s *x11Session) Move(mon x11Monitor, nx, ny float64) {
	if !s.hasXTest {
		return
	}
	x := int16(mon.X + int(math.Round(nx*float64(mon.Width-1))))
	y := int16(mon.Y + int(math.Round(ny*float64(mon.Height-1))))
	_ = xtest.FakeInputChecked(s.conn, xproto.MotionNotify, 0, 0, s.root, x, y, 0).Check()
}

func (s *x11Session) Button(btn int, down bool) {
	if !s.hasXTest || btn < 0 || btn > 2 {
		return
	}
	xbtn := byte(btn + 1) // 0->1(L), 1->2(M), 2->3(R)
	s.inMu.Lock()
	defer s.inMu.Unlock()
	if down == s.heldButtons[xbtn] {
		return
	}
	evType := byte(xproto.ButtonRelease)
	if down {
		evType = xproto.ButtonPress
		s.heldButtons[xbtn] = true
	} else {
		delete(s.heldButtons, xbtn)
	}
	_ = xtest.FakeInputChecked(s.conn, evType, xbtn, 0, s.root, 0, 0, 0).Check()
}

func (s *x11Session) Wheel(dx, dy float64) {
	if !s.hasXTest {
		return
	}
	s.inMu.Lock()
	defer s.inMu.Unlock()
	for axis, delta := range []float64{dx, dy} {
		if math.IsNaN(delta) || math.IsInf(delta, 0) {
			continue
		}
		if delta > 2400 {
			delta = 2400
		} else if delta < -2400 {
			delta = -2400
		}
		s.scrollAcc[axis] += delta
		count := int(math.Trunc(s.scrollAcc[axis] / 120))
		s.scrollAcc[axis] -= float64(count * 120)
		if count == 0 {
			continue
		}
		var btn byte
		if axis == 0 {
			if count > 0 {
				btn = 7
			} else {
				btn = 6
			}
		} else {
			if count > 0 {
				btn = 5
			} else {
				btn = 4
			}
		}
		n := count
		if n < 0 {
			n = -n
		}
		for i := 0; i < n; i++ {
			_ = xtest.FakeInputChecked(s.conn, xproto.ButtonPress, btn, 0, s.root, 0, 0, 0).Check()
			_ = xtest.FakeInputChecked(s.conn, xproto.ButtonRelease, btn, 0, s.root, 0, 0, 0).Check()
		}
	}
}

func (s *x11Session) Key(code string, down bool) {
	if !s.hasXTest {
		return
	}
	kc, ok := domKeyToX11[code]
	if !ok {
		return
	}
	s.inMu.Lock()
	defer s.inMu.Unlock()
	if down == s.heldKeys[kc] {
		return
	}
	evType := byte(xproto.KeyRelease)
	if down {
		evType = xproto.KeyPress
		s.heldKeys[kc] = true
	} else {
		delete(s.heldKeys, kc)
	}
	_ = xtest.FakeInputChecked(s.conn, evType, kc, 0, s.root, 0, 0, 0).Check()
}

func runeToKeysym(r rune) xproto.Keysym {
	switch r {
	case '\n', '\r':
		return 0xFF0D // XK_Return
	case '\t':
		return 0xFF09 // XK_Tab
	case '\b':
		return 0xFF08 // XK_BackSpace
	}
	if r >= 0x20 && r <= 0x7E {
		return xproto.Keysym(r)
	}
	return xproto.Keysym(0x01000000 | uint32(r))
}

const keyMappingDelay = 8 * time.Millisecond

var (
	ErrInputIncomplete = errors.New("desktop_input_incomplete")
	ErrTextTooLong     = errors.New("desktop_text_too_long")
)

func (s *x11Session) TypeText(text string) error {
	return s.TypeTextContext(context.Background(), text)
}

func (s *x11Session) TypeTextContext(ctx context.Context, text string) error {
	if !s.hasXTest {
		return errors.New("XTEST 扩展不可用")
	}
	if len(s.spareKeys) == 0 {
		return errors.New("X11 键盘映射无可用空键位")
	}
	s.inMu.Lock()
	defer s.inMu.Unlock()
	kc := s.spareKeys[0]
	setKey := func(ks xproto.Keysym) error {
		return xproto.ChangeKeyboardMappingChecked(s.conn, 1, xproto.Keycode(kc), 2, []xproto.Keysym{ks, ks}).Check()
	}
	post := func(event byte) error {
		return xtest.FakeInputChecked(s.conn, event, kc, 0, s.root, 0, 0, 0).Check()
	}
	return typeMappedText(ctx, text, setKey, post)
}

func typeMappedText(ctx context.Context, text string, setKey func(xproto.Keysym) error, post func(byte) error) (err error) {
	text = strings.ReplaceAll(text, "\r\n", "\n")
	if deadline, ok := ctx.Deadline(); ok && time.Duration(utf8.RuneCountInString(text))*keyMappingDelay >= time.Until(deadline) {
		return ErrTextTooLong
	}
	mapped, started := false, false
	defer func() {
		if mapped && setKey(0) != nil || started && err != nil {
			err = ErrInputIncomplete
		}
	}()
	for _, r := range text {
		if err := ctx.Err(); err != nil {
			return err
		}
		if err := setKey(runeToKeysym(r)); err != nil {
			return err
		}
		mapped = true
		if err := post(xproto.KeyPress); err != nil {
			return err
		}
		started = true
		if err := post(xproto.KeyRelease); err != nil {
			return err
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(keyMappingDelay):
		}
	}
	return nil
}

func (s *x11Session) ReleaseAll() {
	if !s.hasXTest {
		return
	}
	s.inMu.Lock()
	defer s.inMu.Unlock()
	for kc := range s.heldKeys {
		_ = xtest.FakeInputChecked(s.conn, xproto.KeyRelease, kc, 0, s.root, 0, 0, 0).Check()
		delete(s.heldKeys, kc)
	}
	for btn := range s.heldButtons {
		_ = xtest.FakeInputChecked(s.conn, xproto.ButtonRelease, btn, 0, s.root, 0, 0, 0).Check()
		delete(s.heldButtons, btn)
	}
}

func (s *x11Session) Close() {
	s.ReleaseAll()
	close(s.stopEvents)
	s.conn.Close()
}

// shmGrabber captures an X11 monitor into SysV shared memory (zero-copy over local X socket),
// falling back to xproto.GetImage if MIT-SHM is unavailable.
type shmGrabber struct {
	x      *x11Session
	mon    x11Monitor
	shmID  int
	seg    shm.Seg
	buf    []byte
	useSHM bool
}

func newSHMGrabber(x *x11Session, mon x11Monitor) (*shmGrabber, error) {
	size := mon.Width * mon.Height * 4
	g := &shmGrabber{x: x, mon: mon}
	if x.hasSHM {
		id, err := unix.SysvShmGet(unix.IPC_PRIVATE, size, unix.IPC_CREAT|0600)
		if err == nil {
			data, err := unix.SysvShmAttach(id, 0, 0)
			if err == nil {
				// Mark segment for removal on detach so crash never leaks SysV SHM!
				_, _ = unix.SysvShmCtl(id, unix.IPC_RMID, nil)
				seg, err := shm.NewSegId(x.conn)
				if err == nil && shm.AttachChecked(x.conn, seg, uint32(id), false).Check() == nil {
					g.shmID = id
					g.seg = seg
					g.buf = data[:size]
					g.useSHM = true
					return g, nil
				}
				_ = unix.SysvShmDetach(data)
			} else {
				_, _ = unix.SysvShmCtl(id, unix.IPC_RMID, nil)
			}
		}
	}
	g.buf = make([]byte, size)
	return g, nil
}

func (g *shmGrabber) Grab() ([]byte, error) {
	if g.useSHM {
		_, err := shm.GetImage(
			g.x.conn,
			xproto.Drawable(g.x.root),
			int16(g.mon.X), int16(g.mon.Y),
			uint16(g.mon.Width), uint16(g.mon.Height),
			0xFFFFFFFF,
			byte(xproto.ImageFormatZPixmap),
			g.seg, 0,
		).Reply()
		if err != nil {
			return nil, err
		}
		return g.buf, nil
	}
	rep, err := xproto.GetImage(
		g.x.conn,
		xproto.ImageFormatZPixmap,
		xproto.Drawable(g.x.root),
		int16(g.mon.X), int16(g.mon.Y),
		uint16(g.mon.Width), uint16(g.mon.Height),
		0xFFFFFFFF,
	).Reply()
	if err != nil || rep == nil {
		return nil, fmt.Errorf("GetImage: %v", err)
	}
	return rep.Data, nil
}

func (g *shmGrabber) Close() {
	if g == nil {
		return
	}
	if g.useSHM {
		_ = shm.DetachChecked(g.x.conn, g.seg).Check()
		_ = unix.SysvShmDetach(g.buf)
		g.useSHM = false
	}
}
