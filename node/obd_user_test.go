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
	"time"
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
		if _, err := (&Agent{}).desktopUserCall(context.Background(), "desktop.userExec", json.RawMessage(raw)); !errors.Is(err, obdBadRequest) {
			t.Fatalf("accepted invalid command: %v", err)
		}
	}
	for _, raw := range []string{`{"op":"screenshot"}`, `{"session":"x","op":"click","x":0.3}`, `{"session":"x","op":"click","x":0,"y":2}`, `{"session":"x","op":"record"}`,
		`{"session":"x","op":"open_app","app":""}`, `{"session":"x","op":"key","key":"KeyA+KeyB"}`, `{"session":"x","op":"key","key":"Enter","text":"hi"}`, `{"session":"x","op":"clipboard_write"}`, `{"session":"x","op":"screenshot","command":"test"}`} {
		if _, err := (&Agent{}).desktopUserCall(context.Background(), "desktop.interact", json.RawMessage(raw)); !errors.Is(err, obdBadRequest) {
			t.Fatalf("accepted invalid interaction: %v", err)
		}
	}
}

func TestFileAccessGuideIsFixedAndPinned(t *testing.T) {
	for _, raw := range []string{`{}`, `{"session":""}`, `{"session":"x","path":"/tmp"}`, `{"session":"x","command":"test"}`, `{"session":"x","op":"click"}`} {
		if _, err := (&Agent{}).desktopUserCall(t.Context(), "fs.accessGuide", json.RawMessage(raw)); !errors.Is(err, obdBadRequest) {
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

func TestObdClipboardUnlimitedChunksAndPaging(t *testing.T) {
	// Exceeds the 16 MiB single-frame transport limit when assembled.
	piece := strings.Repeat("含中文📄&\n", 600000)
	eofFalse, eofTrue := false, true
	op1 := obdOperation{Op: "clipboard_write", Text: piece, ChunkID: "c1", ChunkIndex: 0, EOF: &eofFalse}
	op2 := obdOperation{Op: "clipboard_write", Text: piece, ChunkID: "c1", ChunkIndex: 1, EOF: &eofTrue}
	if !op1.valid() || !op2.valid() {
		t.Fatal("chunked clipboard_write rejected")
	}
	ready, err := obdAssembleClipboardChunk("sess", &op1)
	if err != nil || ready {
		t.Fatalf("expected pending chunk, got ready=%v err=%v", ready, err)
	}
	ready, err = obdAssembleClipboardChunk("sess", &op2)
	if err != nil || !ready || op2.Text != piece+piece || op2.ChunkID != "" {
		t.Fatalf("chunk assembly failed: ready=%v len=%d err=%v", ready, len(op2.Text), err)
	}

	// Pipe transport carries arbitrarily large clipboard_write payloads.
	job := obdJob{Method: "desktop.interact", Params: obdRequest{Session: "test", obdOperation: op2}}
	var wire bytes.Buffer
	if err := writeOBDJob(&wire, job); err != nil || wire.Len() <= maxMessage {
		t.Fatalf("expected payload > maxMessage, got len=%d err=%v", wire.Len(), err)
	}
	received, err := readOBDJob(&wire)
	if err != nil || received.Params.Text != op2.Text {
		t.Fatalf("clipboard truncated on pipe: err=%v len=%d", err, len(received.Params.Text))
	}

	// Non-clipboard jobs remain size-capped on the pipe.
	job.Params.Op = "key"
	wire.Reset()
	if writeOBDJob(&wire, job) != nil {
		t.Fatal("encode")
	}
	if _, err := readOBDJob(&wire); !errors.Is(err, obdBadRequest) {
		t.Fatal("unexpected large non-clipboard request")
	}

	// Clipboard read slicing respects UTF-8 rune boundaries across pages.
	full := strings.Repeat("中文测验😀", 4000)
	var rebuilt strings.Builder
	offset := 0
	for {
		slice, total, next, eof, err := obdSliceClipboard(full, offset, 4096)
		if err != nil || total != len(full) {
			t.Fatalf("slice failed at %d: err=%v total=%d", offset, err, total)
		}
		rebuilt.WriteString(slice)
		if eof {
			break
		}
		if next <= offset {
			t.Fatalf("non-advancing offset %d -> %d", offset, next)
		}
		offset = next
	}
	if rebuilt.String() != full {
		t.Fatal("paged clipboard mismatch")
	}
	if _, _, _, _, err := obdSliceClipboard("中文", 1, 100); err == nil {
		t.Fatal("accepted mid-rune offset")
	}
}

func TestObdPhysicalKeyChordAndText(t *testing.T) {
	for _, key := range []string{"KeyA", "Digit0", "F5", "Numpad1", "ControlLeft+KeyS", "MetaLeft+ShiftRight+KeyG", "ShiftLeft+Tab", "ControlLeft+AltLeft+Delete"} {
		if !(obdOperation{Op: "key", Key: key}).valid() {
			t.Fatalf("rejected valid key %q", key)
		}
	}
	if !(obdOperation{Op: "key", Text: "你好 OpenBear!\n"}).valid() {
		t.Fatal("rejected text input")
	}
	for _, key := range []string{"", "KeyA+KeyB", "F99", "+Enter", "ControlLeft+ControlRight+KeyC", "KeyA\nEnter"} {
		if obdValidChord(key) {
			t.Fatalf("unexpected key %q", key)
		}
	}
}

func TestObdAppAnyTargetAndArguments(t *testing.T) {
	if !slices.Contains(Features, "desktop.input.v2") {
		t.Fatal("missing desktop input feature")
	}
	for _, app := range []string{
		`D:\Apps With Spaces\Editor.exe`,
		`C:\Users\Ada\Desktop\App.lnk`,
		`D:\scripts\run.bat`,
		`\\share\tools\app.exe`,
		"https://example.com/path?x=1",
		"ms-settings:display",
		"/Applications/Text Editor.app",
		"/opt/Text Editor/bin/editor",
		"org.example.Editor",
		"./local-tool",
	} {
		op := obdOperation{Op: "open_app", App: app, Args: []string{"--flag", "file with spaces", `测试 "1"`, ""}}
		if !op.valid() {
			t.Fatalf("rejected valid open_app target %q", app)
		}
	}
	for _, app := range []string{"", " ", "app\nfile", "app\x00file"} {
		if (obdOperation{Op: "open_app", App: app}).valid() {
			t.Fatalf("accepted invalid application %q", app)
		}
	}
	if (obdOperation{Op: "open_app", App: "Editor", Args: []string{"bad\x00arg"}}).valid() ||
		(obdOperation{Op: "screenshot", Args: []string{"x"}}).valid() {
		t.Fatal("accepted misplaced or NUL arguments")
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

func TestDesktopFallbackRequiresExplicitSkip(t *testing.T) {
	skipped := obdReply{Error: obdSwitchedToDefault}
	if !skipped.skippedForDesktopChange(nil) || skipped.skippedForDesktopChange(obdLost) ||
		(obdReply{}).skippedForDesktopChange(obdLost) || (obdReply{}).skippedForDesktopChange(nil) ||
		(obdReply{Done: true, Error: obdSwitchedToDefault}).skippedForDesktopChange(nil) {
		t.Fatal("uncertain or completed requests must never be sent twice")
	}
}

func TestClipboardVersionAndAbandonedTransfer(t *testing.T) {
	version := obdClipboardVersion("session", "aaa")
	if len(version) != 32 || version != obdClipboardVersion("session", "aaa") ||
		version == obdClipboardVersion("session", "aab") || version == obdClipboardVersion("other", "aaa") {
		t.Fatal("a continuation must be bound to the full selection and login")
	}
	last := false
	op := obdOperation{Op: "clipboard_write", Text: "abc", ChunkID: "abandoned", EOF: &last}
	pending := func() bool {
		obdChunkMu.Lock()
		defer obdChunkMu.Unlock()
		return obdChunks["session\x00abandoned"] != nil
	}
	if _, err := obdClipboardChunk("session", &op, 15*time.Millisecond); err != nil {
		t.Fatal(err)
	}
	deadline := time.Now().Add(2 * time.Second)
	for pending() && time.Now().Before(deadline) {
		time.Sleep(5 * time.Millisecond)
	}
	if pending() {
		t.Fatal("chunks were not released while idle")
	}
	if _, err := obdAssembleClipboardChunk("session", &op); err != nil || !pending() {
		t.Fatal("missing first chunk")
	}
	for _, session := range []string{"other", "session"} {
		payload := json.RawMessage(`{"op":"clipboard_abort","session":"` + session + `","chunkId":"abandoned"}`)
		if _, err := (&Agent{}).desktopUserCall(t.Context(), "desktop.interact", payload); err != nil || pending() != (session == "other") {
			t.Fatalf("incorrect abort for %q: %v", session, err)
		}
	}
}

func TestObdClipboardVersionPrecedesOffset(t *testing.T) {
	full := strings.Repeat("a", 45000)
	req := obdRequest{Session: "s", obdOperation: obdOperation{Op: "clipboard_read", MaxBytes: 22528}}
	first := obdReply{Text: full}
	if err := first.pageClipboard(req); err != nil || first.NextOffset != req.MaxBytes {
		t.Fatal(err)
	}
	req.Offset, req.ClipboardVersion = first.NextOffset, first.ClipboardVersion
	for _, changed := range []string{"short", strings.Repeat("界", 20000), strings.Repeat("b", 45000)} {
		result := obdReply{Text: changed}
		if err := result.pageClipboard(req); err == nil || err.Error() != "desktop_clipboard_changed" {
			t.Fatalf("changed size %d: %v", len(changed), err)
		}
	}
	rest := obdReply{Text: full}
	if err := rest.pageClipboard(req); err != nil || first.Text+rest.Text != full {
		t.Fatal("paging unchanged clipboard", err)
	}
	req.Offset = len(full) + 1
	rest.Text = full
	if err := rest.pageClipboard(req); err == nil || err.Error() != "invalid_offset" {
		t.Fatal("bad offset", err)
	}
}

func TestObdSASUsesOnlyExistingCallback(t *testing.T) {
	for key, want := range map[string]bool{"ControlLeft+AltRight+Delete": true, "AltLeft+ControlRight+Delete": true, "AltLeft+Delete": false, "ControlLeft+AltLeft+ShiftLeft+Delete": false, "ControlLeft+AltLeft+NumpadDecimal": false} {
		op := obdOperation{Op: "key", Key: key}
		if op.isSAS() != want {
			t.Errorf("%q SAS classification", key)
		}
	}
	manager := new(desktopManager)
	allow := func() error { return nil }
	if _, err := manager.dispatchSAS(t.Context(), allow); !errors.Is(err, obdNoSAS) {
		t.Fatal("no handler", err)
	}
	calls := 0
	manager.options.OnSAS = func(context.Context) error { calls++; return nil }
	deny := errors.New("desktop_sas_policy_denied")
	if _, err := manager.dispatchSAS(t.Context(), func() error { return deny }); err != deny || calls != 0 {
		t.Fatal("policy", err, calls)
	}
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if _, err := manager.dispatchSAS(ctx, allow); err == nil || calls != 0 {
		t.Fatal("cancelled", err, calls)
	}
	reply, err := manager.dispatchSAS(t.Context(), allow)
	if err != nil || !reply.Done || !reply.SAS || calls != 1 {
		t.Fatal("system callback", reply, err, calls)
	}
	manager.options.OnSAS = func(context.Context) error { calls++; return errors.New("missing system capability") }
	if reply, err := manager.dispatchSAS(t.Context(), allow); err != obdNoSAS || reply.Done || calls != 2 {
		t.Fatal("failed callback", err, calls)
	}
}

func TestObdInputWorkerCommit(t *testing.T) {
	for _, tc := range []struct{ typing, committed, canceled bool }{{false, false, true}, {true, false, true}, {false, true, false}, {true, true, true}} {
		ctx, cancel := context.WithCancel(t.Context())
		turn := &obdInputTurn{typing: tc.typing, cancel: cancel}
		job := obdJob{Method: "desktop.interact", turn: turn}
		var pipe bytes.Buffer
		if tc.committed && writeOBDJob(&pipe, job) != nil {
			t.Fatal("dispatch")
		}
		turn.interrupt()
		if !tc.committed && (writeOBDJob(&pipe, job) != obdInputBusy || pipe.Len() != 0) {
			t.Fatal("late input sent", tc)
		}
		if (ctx.Err() != nil) != tc.canceled {
			t.Fatal("wrong worker cancellation", tc)
		}
		cancel()
	}
}
