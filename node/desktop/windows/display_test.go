package windesk

import (
	"archive/zip"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"io/fs"
	"os"
	"strings"
	"testing"
	"time"
)

func TestMissingWindowsOutput(t *testing.T) {
	disc := monitor{Name: "WinDisc（主屏）", Width: 3072, Height: 1920}
	real := monitor{Name: "DISPLAY1（主屏）", Width: 1024, Height: 768}
	for _, tt := range []struct {
		list        []monitor
		paths       uint32
		known, want bool
	}{
		{[]monitor{disc}, 0, true, true},
		{[]monitor{{Name: `\\.\WINDISC`}}, 0, false, true},
		{nil, 0, true, true},
		{nil, 0, false, false},
		{[]monitor{disc}, 1, true, false},
		{[]monitor{disc, real}, 0, true, false},
		{[]monitor{real}, 0, false, false},
		{[]monitor{real}, 1, true, false},
	} {
		if got := missingOutput(tt.list, tt.paths, tt.known); got != tt.want {
			t.Errorf("%+v: missing=%v", tt, got)
		}
	}
	if hasColor([]byte{0, 0, 0, 255}) || !hasColor([]byte{0, 0, 0, 255, 0, 1, 0, 0}) {
		t.Fatal("BGRA padding must not count as desktop content")
	}
}

func TestWaitOutput(t *testing.T) {
	ctx := context.Background()
	n := 0
	if err := waitOutput(ctx, false, func() bool { n++; return n < 3 }); err != nil {
		t.Fatal("brief mode change triggered a virtual display", err)
	}
	if err := waitOutput(ctx, false, func() bool { return true }); err != errMissingDisplay {
		t.Fatal("persistent disconnect not reported", err)
	}
	n = 0
	if err := waitOutput(ctx, true, func() bool { n++; return n <= 2 || n == 4 }); err != nil || n < 7 {
		t.Fatal("accepted an unstable display", err, n)
	}
	c, cancel := context.WithCancel(ctx)
	cancel()
	if err := waitOutput(c, true, func() bool { return true }); err != context.Canceled {
		t.Fatal(err)
	}
}

func TestDisplayRequest(t *testing.T) {
	cfg := []byte(`{"t":"config","monitor":2,"height":1440,"fps":60,"kbps":9000,"audio":false,"control":true,"viewportWidth":1800,"viewportHeight":1120}`)
	if !displayControl(cfg) || displayControl(bytes.Replace(cfg, []byte("true"), []byte("false"), 1)) || displayControl([]byte(`{"control":true}`)) {
		t.Fatal("only a valid control configuration may request a temporary screen")
	}
	var m message
	if json.Unmarshal(primaryConfig(cfg), &m) != nil || !m.validConfig() || *m.Monitor != 0 || m.ViewportWidth != 1800 || m.Height != 1440 || m.Kbps != 9000 {
		t.Fatal("did not preserve settings when moving to the only remaining screen")
	}
	ctx, cancel := context.WithCancelCause(context.Background())
	var stream bytes.Buffer
	out := startOutput(ctx, cancel, &stream)
	cancel(errMissingDisplay)
	recv(t, out.done)
	b := stream.Bytes()
	if len(b) < 5 || b[0] != jsonKind || int(binary.BigEndian.Uint32(b[1:])) != len(b)-5 || string(b[5:]) != `{"t":"_needDisplay"}` {
		t.Fatalf("unexpected viewer termination during recovery: %q", b)
	}
}

func TestBundledVirtualDisplay(t *testing.T) {
	b, err := os.ReadFile("vdd/usbmmidd-x64.zip")
	if err != nil {
		t.Fatal(err)
	}
	src, err := os.ReadFile("driver_windows.go")
	if err != nil || !strings.Contains(string(src), fmt.Sprintf(`driverDigest = "%x"`, sha256.Sum256(b))) {
		t.Fatal("driver digest mismatch", err)
	}
	z, err := zip.NewReader(bytes.NewReader(b), int64(len(b)))
	if err != nil {
		t.Fatal(err)
	}
	if len(z.File) != 3 {
		t.Fatal("only the signed driver files should be included")
	}
	for _, name := range []string{"usbmmidd.cat", "usbmmIdd.inf", "x64/usbmmIdd.dll"} {
		if _, err = fs.ReadFile(z, name); err != nil {
			t.Fatal(err)
		}
	}
}

func TestAdditionalOutput(t *testing.T) {
	virtual := monitor{Name: "DISPLAY1", Width: 1280, Height: 720}
	other := monitor{Name: "DISPLAY2", Width: 1920, Height: 1080}
	disc := monitor{Name: `\\.\WinDisc（主屏）`, Width: 1280, Height: 720}
	if !multipleOutputs([]monitor{virtual, other}) || multipleOutputs([]monitor{virtual, disc, {Name: "offline"}}) {
		t.Fatal("only a second usable desktop counts")
	}
}

func TestDisplayLeaseHandoff(t *testing.T) {
	for _, phase := range []string{"paused", "cancelled", "changed", "accepted"} {
		t.Run(phase, func(t *testing.T) {
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			closed, checks := 0, 0
			var owner func()
			allowed := func() bool {
				checks++
				if phase == "cancelled" {
					cancel()
				}
				return phase != "changed" && (phase != "paused" || checks == 1)
			}
			err := finishDisplay(ctx, func() { closed++ }, nil, allowed, func(close func()) bool {
				// Same final recheck as the service under the config lock.
				if !allowed() {
					return false
				}
				owner = close
				return true
			})
			if phase == "accepted" {
				if owner == nil || closed != 0 || err != nil {
					t.Fatal("lost the lease before disconnect", closed, err)
				}
				owner()
			} else if owner != nil {
				t.Fatal("invalid lease was kept")
			}
			if closed != 1 {
				t.Fatal("lease release count", closed)
			}
		})
	}
}

func TestPhysicalDisplayReappearsWithoutStoppingShare(t *testing.T) {
	ctx, cancel := context.WithCancelCause(context.Background())
	var stream bytes.Buffer
	out := startOutput(ctx, cancel, &stream)
	defer cancel(context.Canceled)
	// A transient second output during a mode change must not end the lease.
	ticks := make(chan time.Time, 4)
	for range cap(ticks) {
		ticks <- time.Now()
	}
	probes := 0
	go watchOutput(ctx, cancel, ticks, true, func() (bool, bool) {
		probes++
		return false, probes != 2
	})
	select {
	case <-out.done:
	case <-time.After(time.Second):
		t.Fatal("missed physical display while virtual screen was active")
	}
	if probes != 4 || context.Cause(ctx) != errRealOutput {
		t.Fatal("released without two stable observations", probes, context.Cause(ctx))
	}
	b := stream.Bytes()
	if len(b) < 5 || b[0] != jsonKind || int(binary.BigEndian.Uint32(b[1:])) != len(b)-5 || string(b[5:]) != `{"t":"_realOutput"}` {
		t.Fatalf("unexpected viewer termination after hotplug: %q", b)
	}
}
