package node

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"image/jpeg"
	"slices"
	"strings"
	"testing"
)

// No test opens a session, reads a real clipboard/screen or posts input.
func TestObdUserCapabilityAndRequestGate(t *testing.T) {
	if !slices.Contains(Features, "desktop.user") || !slices.Contains(Features, "fs.accessGuide") {
		t.Fatal("missing desktop login feature")
	}
	off := &Agent{}
	for _, method := range []string{"desktop.userInfo", "desktop.userExec", "desktop.interact", "fs.accessGuide"} {
		if _, _, err := off.dispatch(context.Background(), envelope{Method: method, Params: json.RawMessage(`{}`)}); err == nil || err.Error() != "capability_disabled" {
			t.Fatalf("%s bypassed capability: %v", method, err)
		}
	}
	for _, raw := range []string{`{}`, `{"command":"test"}`, `{"session":"pinned","command":"test","timeout":3601}`, `{"session":"pinned","command":"test","timeout":10,"env":{"bad key":"v"}}`} {
		if _, err := desktopUserCall(context.Background(), "desktop.userExec", json.RawMessage(raw)); !errors.Is(err, obdBadRequest) {
			t.Fatalf("accepted invalid command: %v", err)
		}
	}
	for _, raw := range []string{`{"op":"screenshot"}`, `{"session":"x","op":"click","x":0.3}`, `{"session":"x","op":"click","x":0,"y":2}`, `{"session":"x","op":"record"}`,
		`{"session":"x","op":"open_app","app":"./calc"}`, `{"session":"x","op":"key","key":"KeyA"}`, `{"session":"x","op":"clipboard_write"}`, `{"session":"x","op":"screenshot","command":"test"}`} {
		if _, err := desktopUserCall(context.Background(), "desktop.interact", json.RawMessage(raw)); !errors.Is(err, obdBadRequest) {
			t.Fatalf("accepted invalid interaction: %v", err)
		}
	}
}

func TestFileAccessGuideIsFixedAndPinned(t *testing.T) {
	for _, raw := range []string{`{}`, `{"session":""}`, `{"session":"x","path":"/tmp"}`, `{"session":"x","command":"test"}`, `{"session":"x","op":"click"}`} {
		if _, err := desktopUserCall(t.Context(), "fs.accessGuide", json.RawMessage(raw)); !errors.Is(err, obdBadRequest) {
			t.Fatalf("accepted guide arguments: %s", raw)
		}
	}
	j := obdJob{Method: "fs.accessGuide", User: obdUser{Session: "gui", Kind: "aqua"}}
	j.Params.Session = "changed:gui"
	if !errors.Is(j.pinSession(), obdChanged) {
		t.Fatal("accepted changed login")
	}
	j.Params.Session = obdInstance + ":gui"
	if err := j.pinSession(); err != nil || j.Params.Session != "gui" {
		t.Fatal("did not pin the user's desktop")
	}
	if _, err := j.result(obdReply{}); !errors.Is(err, obdLost) {
		t.Fatal("missing receipt reported success")
	}
	if result, err := j.result(obdReply{Done: true}); err != nil || !result.(map[string]bool)["opened"] {
		t.Fatal("missing open receipt")
	}
}

func TestObdUserLocalConsentDetails(t *testing.T) {
	x, y := 0.0, 1.0
	for _, op := range []obdOperation{{Op: "screenshot"}, {Op: "clipboard_read"}, {Op: "clipboard_write", Text: "private sample"}, {Op: "open_app", App: "编辑器 2"}, {Op: "click", X: &x, Y: &y}, {Op: "key", Key: "ArrowUp"}} {
		if msg := op.prompt(); msg == "" || strings.Contains(msg, "private sample") {
			t.Fatalf("bad local prompt for %s", op.Op)
		}
	}
}

type fakeDPIProc struct {
	t       *testing.T
	missing bool
	result  uintptr
	calls   [][]uintptr
}

func (p *fakeDPIProc) Find() error {
	if p.missing {
		return errors.New("procedure unavailable")
	}
	return nil
}

func (p *fakeDPIProc) Call(args ...uintptr) (uintptr, uintptr, error) {
	if p.missing {
		p.t.Fatal("LazyProc.Call would panic on this system")
	}
	p.calls = append(p.calls, args)
	return p.result, 0, errors.New("GetLastError") // even successful calls return an error
}

func TestObdWindowsDPI(t *testing.T) {
	for _, scenario := range []string{"modern", "unsupported-context", "old", "no-dpi"} {
		t.Run(scenario, func(t *testing.T) {
			modern := &fakeDPIProc{t: t, missing: scenario == "old" || scenario == "no-dpi"}
			legacy := &fakeDPIProc{t: t, missing: scenario == "no-dpi"}
			if scenario == "modern" {
				modern.result = 1
			}
			obdWindowsDPI(modern, legacy)
			if !modern.missing && (len(modern.calls) != 1 || !slices.Equal(modern.calls[0], []uintptr{^uintptr(3)})) {
				t.Fatal("wrong per-monitor DPI request")
			}
			if (len(legacy.calls) == 1) != (scenario == "old" || scenario == "unsupported-context") {
				t.Fatal("wrong DPI fallback")
			}
		})
	}
}

func TestObdUserSyntheticStill(t *testing.T) {
	const w, h = 16, 8
	reply, err := obdJPEG(bytes.Repeat([]byte{0, 0, 255, 0}, w*h), w, h)
	if err != nil {
		t.Fatal(err)
	}
	img, err := jpeg.Decode(bytes.NewReader(reply.Image))
	if err != nil || img.Bounds().Dx() != w || img.Bounds().Dy() != h {
		t.Fatal("bad synthetic still")
	}
	r, g, b, _ := img.At(0, 0).RGBA()
	if r < 60000 || g > 2000 || b > 2000 {
		t.Fatal("wrong BGRA order")
	}
	if _, err := obdJPEG(make([]byte, 13), w, h); err == nil {
		t.Fatal("accepted incomplete frame")
	}
}
