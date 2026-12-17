package windesk

import (
	"encoding/json"
	"strings"
	"testing"
	"unsafe"
)

func decode(t *testing.T, raw string) message {
	t.Helper()
	var m message
	if err := json.Unmarshal([]byte(raw), &m); err != nil {
		t.Fatal(err)
	}
	return m
}

func TestValidate(t *testing.T) {
	for _, s := range []string{`{"t":"move","x":1}`, `{"t":"button","down":true,"x":0,"y":0}`, `{"t":"button","button":3,"down":true,"x":0,"y":0}`, `{"t":"key","code":"KeyA"}`, `{"t":"wheel","x":-1,"y":1}`, `{"t":"clipSet"}`, `{"t":"text","text":"\u0000"}`, `{"t":"unknown"}`} {
		if decode(t, s).validInput() {
			t.Fatal("unexpected input", s)
		}
	}
	if !validText(strings.Repeat("a", maxText)) || validText(strings.Repeat("汉", maxText/3+1)) {
		t.Fatal("UTF-8 byte limit")
	}
	if decode(t, `{"t":"config","monitor":0,"fps":30,"kbps":4500,"height":1080,"audio":false}`).validConfig() {
		t.Fatal("missing control field")
	}
}

func TestNativeInput(t *testing.T) {
	if unsafe.Sizeof(nativeInput{}) != 40 || unsafe.Offsetof(nativeInput{}.fields) != 8 {
		t.Fatal("wrong Win64 INPUT ABI")
	}
	var events []nativeInput
	in := inputs{virtual: monitor{left: -1024, top: -200, Width: 2944, Height: 1280}, send: func(batch []nativeInput) int {
		events = append(events, batch...)
		return len(batch)
	}}
	m := monitor{left: -1024, top: -200, Width: 1024, Height: 768}
	inject := func(raw string) {
		t.Helper()
		c := decode(t, raw)
		if !c.validInput() || !in.inject(c, m) {
			t.Fatal("rejected event")
		}
	}
	inject(`{"t":"wheel","x":1,"y":0,"dx":120,"dy":120}`)
	pos := events[0].fields
	if pos[0]*2944/65536 != 1023 || pos[1]*1280/65536 != 0 || pos[3] != 0xc001 {
		t.Fatal(pos)
	}
	if int32(events[1].fields[2]) != -120 || events[1].fields[3] != 0x800 || events[2].fields[2] != 120 || events[2].fields[3] != 0x1000 {
		t.Fatal("wheel direction")
	}
	events = nil
	inject(`{"t":"button","button":1,"down":true,"x":0.2,"y":0.4}`)
	inject(`{"t":"key","code":"ControlRight","down":true}`)
	if len(in.held) != 2 || events[1].fields[3] != 32 || events[2] != keyboard(0, 0x1d, 9) {
		t.Fatal(events)
	}
	in.release()
	in.release()
	if len(events) != 5 || len(in.held) != 0 {
		t.Fatal("release must be idempotent")
	}
	ups := map[nativeInput]bool{events[3]: true, events[4]: true}
	if !ups[mouse(0, 0, 0, 64)] || !ups[keyboard(0, 0x1d, 11)] {
		t.Fatal("wrong up records")
	}
	events = nil
	inject(`{"t":"text","text":"汉字🐻"}`)
	if len(events) != 8 {
		t.Fatal("missing UTF-16 pairs")
	}
	for i, u := range []uint16{0x6c49, 0x5b57, 0xd83d, 0xdc3b} {
		if events[2*i] != keyboard(0, u, 4) || events[2*i+1] != keyboard(0, u, 6) {
			t.Fatal("wrong Unicode flags")
		}
	}
}
