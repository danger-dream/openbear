//go:build darwin || linux

package macdesk

import "strings"

// Carbon virtual keys, indexed by physical position as in the native viewer.
var userKeys = func() map[string]int {
	rows := []string{
		"KeyA KeyS KeyD KeyF KeyH KeyG KeyZ KeyX KeyC KeyV IntlBackslash KeyB KeyQ KeyW KeyE KeyR",
		"KeyY KeyT Digit1 Digit2 Digit3 Digit4 Digit6 Digit5 Equal Digit9 Digit7 Minus Digit8 Digit0 BracketRight KeyO",
		"KeyU BracketLeft KeyI KeyP Enter KeyL KeyJ Quote KeyK Semicolon Backslash Comma Slash KeyN KeyM Period",
		"Tab Space Backquote Backspace - Escape MetaRight MetaLeft ShiftLeft CapsLock AltLeft ControlLeft ShiftRight AltRight ControlRight Fn",
		"F17 NumpadDecimal - NumpadMultiply - NumpadAdd - NumLock AudioVolumeUp AudioVolumeDown AudioVolumeMute NumpadDivide NumpadEnter - NumpadSubtract F18",
		"F19 NumpadEqual Numpad0 Numpad1 Numpad2 Numpad3 Numpad4 Numpad5 Numpad6 Numpad7 F20 Numpad8 Numpad9 IntlYen IntlRo -",
		"F5 F6 F7 F3 F8 F9 - F11 - F13 F16 F14 - F10 ContextMenu F12",
		"- F15 Insert Home PageUp Delete F4 End F2 PageDown F1 ArrowLeft ArrowRight ArrowDown ArrowUp -",
	}
	keys := make(map[string]int)
	for i, name := range strings.Fields(strings.Join(rows, " ")) {
		if name != "-" {
			keys[name] = i
		}
	}
	return keys
}()

func HasUserKey(code string) bool {
	_, ok := userKeys[code]
	return ok
}

type KeyEvent struct {
	Key   int  `json:"key"`
	Down  bool `json:"down"`
	Flags int  `json:"flags"`
}

func UserChord(chord string) []KeyEvent {
	keys := strings.Split(chord, "+")
	events := make([]KeyEvent, len(keys)*2)
	flags := 0
	for i, name := range keys {
		k, ok := userKeys[name]
		if !ok {
			return nil
		}
		events[len(events)-1-i] = KeyEvent{k, false, flags}
		switch name {
		case "ShiftLeft", "ShiftRight":
			flags |= 1 << 17
		case "ControlLeft", "ControlRight":
			flags |= 1 << 18
		case "AltLeft", "AltRight":
			flags |= 1 << 19
		case "MetaLeft", "MetaRight":
			flags |= 1 << 20
		case "Fn":
			flags |= 1 << 23
		}
		events[i] = KeyEvent{k, true, flags}
	}
	return events
}
