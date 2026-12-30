package transport

import (
	"context"
	"slices"
	"testing"
	"time"
)

func TestViewerPriorityInterruptsSlowWorker(t *testing.T) {
	h := NewHost(ServeOptions{})
	viewer := viewerInput{gate: &h.active.input}
	defer func() { viewer.reset(); viewer.yield() }()
	worker, cancel := context.WithCancel(t.Context())
	defer cancel()
	done, err := h.WaitInput(worker, false, cancel)
	if err != nil {
		t.Fatal(err)
	}
	defer done()
	var sent []string
	write := func(p []byte) bool { sent = append(sent, string(p)); return true }
	fail := func() { t.Fatal("late input") }
	viewer.send("move", "", nil, []byte("pointer"), write, fail)
	viewer.yield()
	viewer.send("key", "KeyK", Envelope{"down": true}, []byte("down"), write, fail)
	viewer.send("key", "KeyK", Envelope{"down": false}, []byte("up"), write, fail)
	viewer.yield()
	if worker.Err() != nil || !slices.Equal(sent, []string{"pointer"}) {
		t.Fatal("unexpected conflict", sent)
	}
	select {
	case <-worker.Done():
	case <-time.After(time.Second):
		t.Fatal("viewer starved")
	}
	done()
	select {
	case <-viewer.ready:
	default:
		t.Fatal("release did not wake viewer")
	}
	if !viewer.flush(t.Context(), write, fail) || !slices.Equal(sent, []string{"pointer", "down", "up"}) {
		t.Fatal(sent)
	}
}

func TestInputQueueExpiryAndTargetChanges(t *testing.T) {
	for _, cause := range []string{"expired", "desktop", "display", "overflow"} {
		t.Run(cause, func(t *testing.T) {
			h := NewHost(ServeOptions{})
			v := viewerInput{gate: &h.active.input}
			defer func() { v.reset(); v.yield() }()
			done, err := h.WaitInput(t.Context(), true, nil)
			if err != nil {
				t.Fatal(err)
			}
			defer done()
			sent, warnings := 0, 0
			write := func([]byte) bool { sent++; return true }
			warn := func() { warnings++ }
			key := func(code string, down bool) {
				v.send("key", code, Envelope{"down": down}, []byte(code), write, warn)
				v.yield()
			}
			v.send("move", "", nil, []byte("move"), write, warn)
			key("ControlLeft", true)
			var target inputTarget
			switch cause {
			case "expired":
				v.deadline = time.Now().Add(-time.Second)
			case "desktop":
				if target.changed([]byte(`{"t":"sessions","desktop":"Default","currentId":2}`)) || !target.changed([]byte(`{"t":"sessions","desktop":"Winlogon","currentId":2}`)) {
					t.Fatal("desktop boundary")
				}
				v.gate.invalidate()
			case "display":
				if target.changed([]byte(`{"t":"display","monitor":1}`)) || target.changed([]byte(`{"t":"display","monitor":1,"audio":true}`)) || !target.changed([]byte(`{"t":"displayProgress"}`)) {
					t.Fatal("monitor boundary")
				}
				v.gate.invalidate()
			case "overflow":
				v.send("text", "", nil, make([]byte, 1<<20), write, warn)
			}
			done()
			if v.ready != nil {
				v.flush(t.Context(), write, warn)
			}
			key("KeyC", true)
			key("KeyC", false)
			key("ControlLeft", false)
			if sent != 0 || warnings != 1 || v.claim != nil {
				t.Fatal("stale input or orphan key", sent, warnings)
			}
			key("KeyD", true)
			key("KeyD", false)
			if sent != 2 {
				t.Fatal("did not restore normal input")
			}
		})
	}
}
