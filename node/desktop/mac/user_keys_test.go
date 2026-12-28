//go:build darwin || linux

package macdesk

import (
	"slices"
	"testing"
)

func TestUserShortcut(t *testing.T) {
	const cmd, shift = 1 << 20, 1 << 17
	if !slices.Equal(UserChord("MetaLeft+ShiftLeft+KeyG"), []KeyEvent{
		{55, true, cmd}, {56, true, cmd | shift}, {5, true, cmd | shift},
		{5, false, cmd | shift}, {56, false, cmd}, {55, false, 0},
	}) {
		t.Fatal("unexpected Command-Shift-G events")
	}
	if HasUserKey("Unknown") || UserChord("MetaLeft+Unknown") != nil || !HasUserKey("KeyA") {
		t.Fatal("unsupported key must not turn into key code zero")
	}
	for name, code := range map[string]int{"Enter": 36, "ArrowUp": 126, "Space": 49, "F12": 111, "NumpadEnter": 76, "Digit0": 29} {
		if userKeys[name] != code {
			t.Fatalf("unexpected Carbon position for %s: %d", name, userKeys[name])
		}
	}
}
