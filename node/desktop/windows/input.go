package windesk

import (
	"errors"
	"math"
	"strconv"
	"unicode/utf16"
)

// Win64 INPUT: DWORD type, 4-byte alignment gap, then a 32-byte union.
// The trailing time/dwExtraInfo fields of both alternatives are always zero.
type nativeInput struct {
	kind   uint32
	_      uint32
	fields [8]uint32
}

func mouse(x, y, data, flags uint32) nativeInput {
	return nativeInput{fields: [8]uint32{x, y, data, flags}}
}

func keyboard(vk, scan uint16, flags uint32) nativeInput {
	return nativeInput{kind: 1, fields: [8]uint32{uint32(vk) | uint32(scan)<<16, flags}}
}

// KeyboardEvent.code denotes physical keys, not characters in the active
// layout. Use set-1 scan codes, with bit 8 here marking an E0 prefix.
var scanCodes = func() map[string]uint16 {
	m := map[string]uint16{
		"Escape": 1, "Minus": 12, "Equal": 13, "Backspace": 14, "Tab": 15,
		"BracketLeft": 26, "BracketRight": 27, "Enter": 28, "ControlLeft": 29,
		"Semicolon": 39, "Quote": 40, "Backquote": 41, "ShiftLeft": 42, "Backslash": 43,
		"Comma": 51, "Period": 52, "Slash": 53, "ShiftRight": 54, "NumpadMultiply": 55,
		"AltLeft": 56, "Space": 57, "CapsLock": 58, "NumLock": 0x145, "ScrollLock": 70,
		"Numpad7": 71, "Numpad8": 72, "Numpad9": 73, "NumpadSubtract": 74,
		"Numpad4": 75, "Numpad5": 76, "Numpad6": 77, "NumpadAdd": 78,
		"Numpad1": 79, "Numpad2": 80, "Numpad3": 81, "Numpad0": 82, "NumpadDecimal": 83,
		"IntlBackslash": 86, "F11": 87, "F12": 88, "IntlRo": 0x73, "IntlYen": 0x7d,
		"NumpadEnter": 0x11c, "ControlRight": 0x11d, "NumpadDivide": 0x135, "AltRight": 0x138,
		"Home": 0x147, "ArrowUp": 0x148, "PageUp": 0x149, "ArrowLeft": 0x14b,
		"ArrowRight": 0x14d, "End": 0x14f, "ArrowDown": 0x150, "PageDown": 0x151,
		"Insert": 0x152, "Delete": 0x153, "MetaLeft": 0x15b, "MetaRight": 0x15c, "ContextMenu": 0x15d,
	}
	for start, letters := range map[int]string{16: "QWERTYUIOP", 30: "ASDFGHJKL", 44: "ZXCVBNM"} {
		for i, c := range letters {
			m["Key"+string(c)] = uint16(start + i)
		}
	}
	for i := 0; i < 10; i++ {
		m["Digit"+strconv.Itoa((i+1)%10)] = uint16(i + 2)
		m["F"+strconv.Itoa(i+1)] = uint16(59 + i)
	}
	return m
}()

var virtualKeys = map[string]uint16{
	"Pause": 0x13, "PrintScreen": 0x2c, "Convert": 0x1c, "NonConvert": 0x1d, "KanaMode": 0x15,
	"NumpadEqual":     0x92,
	"AudioVolumeMute": 0xad, "AudioVolumeDown": 0xae, "AudioVolumeUp": 0xaf,
	"MediaTrackNext": 0xb0, "MediaTrackPrevious": 0xb1, "MediaStop": 0xb2, "MediaPlayPause": 0xb3,
}

func keyEvent(code string, down bool) (nativeInput, bool) {
	var flags uint32
	if !down {
		flags |= 2
	} // KEYEVENTF_KEYUP
	if scan, ok := scanCodes[code]; ok {
		flags |= 8 // KEYEVENTF_SCANCODE
		if scan > 255 {
			flags |= 1
		}
		return keyboard(0, scan&255, flags), true
	}
	if vk, ok := virtualKeys[code]; ok {
		return keyboard(vk, 0, flags), true
	}
	if len(code) == 3 && code[0] == 'F' {
		if n, err := strconv.Atoi(code[1:]); err == nil && n >= 13 && n <= 24 {
			return keyboard(uint16(0x6f+n), 0, flags), true
		}
	}
	return nativeInput{}, false
}

func HasUserKey(code string) bool {
	_, ok := keyEvent(code, true)
	return ok
}

// Send the press and its matching releases in one batch so a second
// keyboard cannot interleave with a half-held shortcut.
func tapChord(codes []string, send func([]nativeInput) int) error {
	events := make([]nativeInput, 2*len(codes))
	for i, code := range codes {
		down, ok := keyEvent(code, true)
		if !ok {
			return errors.New("desktop_input_denied")
		}
		events[i] = down
		events[len(events)-1-i], _ = keyEvent(code, false)
	}
	n := send(events)
	if n == 0 {
		return errors.New("desktop_input_denied")
	}
	if n < len(events) {
		// Never retry the primary key. Release only keys already pressed.
		send(events[max(n, len(events)-n):])
		return errors.New("desktop_input_incomplete")
	}
	return nil
}

func typeUnicodeText(text string, send func([]nativeInput) int) error {
	started := false
	err := sendTextBatches(text, func(events []nativeInput) int {
		n := send(events)
		started = started || n > 0
		return n
	})
	if err != nil && started {
		return errors.New("desktop_input_incomplete")
	}
	return err
}

func sendTextBatches(text string, send func([]nativeInput) int) error {
	var runes []rune
	for _, r := range text {
		if r == '\r' {
			continue
		}
		runes = append(runes, r)
	}
	for len(runes) > 0 {
		if runes[0] == '\n' {
			if err := tapChord([]string{"Enter"}, send); err != nil {
				return err
			}
			runes = runes[1:]
			continue
		}
		if runes[0] == '\t' {
			if err := tapChord([]string{"Tab"}, send); err != nil {
				return err
			}
			runes = runes[1:]
			continue
		}
		end := 0
		for end < len(runes) && runes[end] != '\n' && runes[end] != '\t' {
			end++
		}
		units := utf16.Encode(runes[:end])
		for len(units) > 0 {
			n := min(128, len(units))
			if units[n-1] >= 0xd800 && units[n-1] <= 0xdbff {
				n--
			}
			events := make([]nativeInput, 0, 2*n)
			for _, u := range units[:n] {
				events = append(events, keyboard(0, u, 4), keyboard(0, u, 6))
			}
			count := send(events)
			if count == 0 {
				return errors.New("desktop_input_denied")
			}
			if count != len(events) {
				if count%2 == 1 {
					send(events[count : count+1])
				}
				return errors.New("desktop_input_incomplete")
			}
			units = units[n:]
		}
		runes = runes[end:]
	}
	return nil
}

func absolute(p float64, origin, extent, base, span int) uint32 {
	pixel := origin - base + int(math.Round(p*float64(extent-1)))
	// Aim for the pixel centre, including displays left/above the primary.
	return uint32(max(0, min(65535, (2*pixel+1)*32768/span)))
}

type inputs struct {
	virtual monitor
	held    map[string]nativeInput // release events for successfully injected downs only
	send    func([]nativeInput) int
}

func (in *inputs) release() {
	for id, up := range in.held {
		if in.send([]nativeInput{up}) == 1 {
			delete(in.held, id)
		}
	}
}

func (in *inputs) press(id string, down bool, event, up nativeInput) bool {
	if !down {
		if _, held := in.held[id]; !held {
			return true
		}
	}
	if in.send([]nativeInput{event}) != 1 {
		return false
	}
	if down {
		if in.held == nil {
			in.held = make(map[string]nativeInput)
		}
		in.held[id] = up
	} else {
		delete(in.held, id)
	}
	return true
}

func (in *inputs) inject(m message, screen monitor) bool {
	switch m.Type {
	case "key":
		e, ok := keyEvent(m.Code, *m.Down)
		if !ok {
			return false
		}
		up, _ := keyEvent(m.Code, false)
		return in.press(m.Code, *m.Down, e, up)
	case "text":
		// Send complete UTF-16 code points, including both halves of a
		// surrogate pair, in ordered down/up pairs. Never touch the clipboard.
		units := utf16.Encode([]rune(*m.Text))
		for len(units) > 0 {
			n := min(128, len(units))
			if units[n-1] >= 0xd800 && units[n-1] <= 0xdbff {
				n--
			}
			events := make([]nativeInput, 0, 2*n)
			for _, u := range units[:n] {
				events = append(events, keyboard(0, u, 4), keyboard(0, u, 6))
			}
			if count := in.send(events); count != len(events) {
				if count%2 == 1 {
					in.send(events[count : count+1])
				}
				return false
			}
			units = units[n:]
		}
		return true
	}
	v := in.virtual
	if v.Width < 1 || v.Height < 1 {
		return false
	}
	x := absolute(*m.X, screen.left, screen.Width, v.left, v.Width)
	y := absolute(*m.Y, screen.top, screen.Height, v.top, v.Height)
	if in.send([]nativeInput{mouse(x, y, 0, 0xc001)}) != 1 {
		return false
	} // ABSOLUTE | VIRTUALDESK | MOVE
	switch m.Type {
	case "button":
		b := *m.Button
		flag := [3]uint32{2, 32, 8}[b]
		up := mouse(0, 0, 0, flag<<1)
		e := up
		if *m.Down {
			e = mouse(0, 0, 0, flag)
		}
		return in.press("mouse"+strconv.Itoa(b), *m.Down, e, up)
	case "wheel":
		for axis, d := range []float64{-m.DY, m.DX} {
			delta := int32(math.Round(max(-12000, min(12000, d))))
			if delta != 0 && in.send([]nativeInput{mouse(0, 0, uint32(delta), 0x800<<axis)}) != 1 {
				return false
			}
		}
	}
	return true
}
