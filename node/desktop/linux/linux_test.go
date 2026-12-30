//go:build linux

package linuxdesk

import (
	"bytes"
	"context"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/jezek/xgb/xproto"
)

func TestScaledSizeAndKeymap(t *testing.T) {
	m := x11Monitor{Width: 1920, Height: 1080}
	w, h := m.scaledSize(1080)
	if w != 1920 || h != 1080 {
		t.Fatalf("got %dx%d", w, h)
	}
	w, h = m.scaledSize(720)
	if w != 1280 || h != 720 {
		t.Fatalf("got %dx%d", w, h)
	}
	if domKeyToX11["KeyA"] != 38 || domKeyToX11["Enter"] != 36 {
		t.Fatalf("unexpected evdev mapping: KeyA=%d Enter=%d", domKeyToX11["KeyA"], domKeyToX11["Enter"])
	}
	if runeToKeysym('汉') != 0x01006C49 {
		t.Fatalf("unexpected unicode keysym: 0x%x", runeToKeysym('汉'))
	}
}

func TestH264PSNormalization(t *testing.T) {
	var ps h264PS
	aud := []byte{0, 0, 0, 1, 9, 0xf0}
	sps := []byte{0, 0, 0, 1, 0x67, 0x42, 0x00, 0x1e}
	pps := []byte{0, 0, 0, 1, 0x68, 0xce, 0x3c}
	idr := []byte{0, 0, 0, 1, 0x65, 0x88}
	first := append(append(append(bytes.Clone(aud), sps...), pps...), idr...)
	if got, err := ps.normalize(first); err != nil || !bytes.Equal(got, first) {
		t.Fatalf("first: %v", err)
	}
	bareIDR := append(bytes.Clone(aud), idr...)
	if got, err := ps.normalize(bareIDR); err != nil || !bytes.Equal(got, first) {
		t.Fatalf("re-injected SPS/PPS failed: %v", err)
	}
}

func TestContainerWorkerPermissions(t *testing.T) {
	dir := t.TempDir()
	t.Setenv("PATH", dir+":"+os.Getenv("PATH"))
	t.Setenv("DESK_TEST_DIR", dir)
	// The default Docker user cannot chmod or unlink the root-owned copy in /tmp.
	const docker = `#!/bin/sh
set -eu
cd "$DESK_TEST_DIR"
case "$*" in
  inspect*) echo true ;;
  cp*) cp "$2" worker ;;
  'exec desk sh -c ls '*) echo /tmp/.X11-unix/X96 ;;
  'exec desk sha256sum '*) sha256sum worker ;;
  'exec desk sh -c '*) sh -c "$5" sh ./worker ;;
  'exec -i -u 0 desk sh -ec '*)
    if test -f truncate; then exec </dev/null; fi
    sh -ec "$8" sh ./worker "${11}" ;;
  'exec -u 0 desk rm -f /tmp/openbear-node-desktop') rm -f worker ;;
  'exec -u lab desk /tmp/openbear-node-desktop desktop-worker --check-display'|\
  'exec -u lab desk /tmp/openbear-node-desktop desktop-worker --check-encoder') test -x worker ;;
  *) exit 1 ;;
esac
`
	if err := os.WriteFile(filepath.Join(dir, "docker"), []byte(docker), 0755); err != nil {
		t.Fatal(err)
	}
	cfg := filepath.Join(dir, "desktop.json")
	if err := os.WriteFile(cfg, []byte(`{"dockerContainer":"desk","dockerUser":"lab"}`), 0600); err != nil {
		t.Fatal(err)
	}
	worker := filepath.Join(dir, "worker")
	t.Run("copy and probe as desktop user", func(t *testing.T) {
		if err := preflight(t.Context(), cfg); err != nil {
			t.Fatal(err)
		}
		if st, err := os.Stat(worker); err != nil || st.Mode().Perm() != 0755 {
			t.Fatalf("worker: %v %v", st, err)
		}
	})
	t.Run("failed transfer keeps previous worker", func(t *testing.T) {
		if err := os.WriteFile(worker, []byte("previous"), 0755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dir, "truncate"), nil, 0600); err != nil {
			t.Fatal(err)
		}
		if err := ensureContainerWorker(t.Context(), cfg, "desk"); err == nil {
			t.Fatal("accepted incomplete transfer")
		}
		if b, err := os.ReadFile(worker); err != nil || string(b) != "previous" {
			t.Fatalf("previous worker replaced: %v", err)
		}
	})
	t.Run("uninstall", func(t *testing.T) {
		if err := os.WriteFile(worker, []byte("installed"), 0755); err != nil {
			t.Fatal(err)
		}
		if err := Cleanup(t.Context(), cfg); err != nil {
			t.Fatal(err)
		}
		for _, path := range []string{cfg, worker} {
			if _, err := os.Stat(path); !os.IsNotExist(err) {
				t.Fatalf("expected %s to be removed: %v", path, err)
			}
		}
	})
}

func TestDisplayProbeRejectsMissingExplicitX11(t *testing.T) {
	t.Setenv("DISPLAY", ":65533")
	t.Setenv("XAUTHORITY", t.TempDir()+"/missing")
	if canReadScreen() {
		t.Fatal("unusable display reported as ready")
	}
}

func TestContainerStatusDeadline(t *testing.T) {
	dir := t.TempDir()
	t.Setenv("PATH", dir+":"+os.Getenv("PATH"))
	cfg := filepath.Join(dir, "desktop.json")
	if err := os.WriteFile(cfg, []byte(`{"dockerContainer":"desk"}`), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "docker"), []byte("#!/bin/sh\nsleep 0.6; echo true\n"), 0755); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(t.Context(), 50*time.Millisecond)
	defer cancel()
	start := time.Now()
	if st := Options(cfg).Status(ctx); st.Ready || time.Since(start) > 500*time.Millisecond {
		t.Fatalf("status did not honor deadline: %v, %v", st, time.Since(start))
	}
}

func TestIDRPreservesHeldInputs(t *testing.T) {
	ctrl, left := true, true
	release := func() { ctrl, left = false, false }
	if !restartVideoInputs("idr", true, release) || !ctrl || !left {
		t.Fatal("refresh interrupted Ctrl+drag or blocked its real key/button up")
	}
	if !restartVideoInputs("quality", true, release) || !ctrl || !left {
		t.Fatal("live bitrate change interrupted Ctrl+drag")
	}
	if restartVideoInputs("idr", false, release) {
		t.Fatal("refresh enabled input before the first frame")
	}
	for _, reason := range []string{"pause", "config", "failure"} {
		ctrl, left = true, true
		if restartVideoInputs(reason, true, release) || ctrl || left {
			t.Fatal("held input survived", reason)
		}
	}
}

func TestStalledFirstFrame(t *testing.T) {
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "ffmpeg"), []byte("#!/bin/sh\nexec sleep 15\n"), 0700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", dir+":"+os.Getenv("PATH"))
	ctx, cancel := context.WithTimeout(context.Background(), firstFrameTimeout+2*time.Second)
	defer cancel()
	started := time.Now()
	got := captureViaX11Grab(ctx, x11Monitor{Width: 640, Height: 480}, 640, 480, 30, 4500, false, new(atomic.Uint64), make(chan videoEvent, 1))
	if got || ctx.Err() != nil || time.Since(started) < firstFrameTimeout {
		t.Fatal("silent encoder did not yield to backup on its own deadline")
	}
}

func TestMappedTextDeadlineAndRestore(t *testing.T) {
	var keys []xproto.Keysym
	mapping := func(k xproto.Keysym) error { keys = append(keys, k); return nil }
	post := func(byte) error { return nil }
	if err := typeMappedText(t.Context(), "a\r\nb", mapping, post); err != nil || len(keys) != 4 || keys[1] != 0xff0d || keys[3] != 0 {
		t.Fatal(keys, err)
	}
	keys = nil
	ctx, cancel := context.WithTimeout(t.Context(), 40*time.Second)
	defer cancel()
	if err := typeMappedText(ctx, strings.Repeat("x", 6000), mapping, post); err != ErrTextTooLong || len(keys) != 0 {
		t.Fatal("typed before rejection", err)
	}
	if err := typeMappedText(ctx, "abc", mapping, func(event byte) error {
		if event == xproto.KeyRelease {
			cancel()
		}
		return nil
	}); err != ErrInputIncomplete || len(keys) != 2 || keys[1] != 0 {
		t.Fatal("cancel did not restore the mapping", keys, err)
	}
	keys = nil
	if err := typeMappedText(t.Context(), "ab", mapping, func(event byte) error {
		if event == xproto.KeyRelease {
			return context.Canceled
		}
		return nil
	}); err != ErrInputIncomplete || len(keys) != 2 || keys[1] != 0 {
		t.Fatal("release error did not restore the mapping", keys, err)
	}
}

func TestSingleChordPartialInput(t *testing.T) {
	for _, failure := range []int{0, 1, 2, 3} {
		var posted []byte
		err := postChord("ControlLeft+KeyS", func(kind, code byte) error {
			posted = append(posted, code)
			if len(posted) == failure {
				return context.Canceled
			}
			return nil
		})
		if failure == 0 && err != nil || failure == 1 && (err == nil || err.Error() != "desktop_input_denied") || failure > 1 && err != ErrInputIncomplete {
			t.Errorf("failed event %d: %v", failure, err)
		}
		if failure != 1 && posted[len(posted)-1] != domKeyToX11["ControlLeft"] {
			t.Fatal("modifier not released")
		}
	}
}

func TestViewerClipboardSlowSelection(t *testing.T) {
	var reader viewerClipboard
	defer reader.clear()
	start := time.Now()
	reader.request(t.Context(), 42, func(ctx context.Context) (string, error) {
		deadline, ok := ctx.Deadline()
		if !ok || deadline.Before(start.Add(10*time.Second)) || deadline.After(time.Now().Add(10*time.Second)) {
			t.Errorf("selection deadline: %v after request, want 10s", deadline.Sub(start))
		}
		select {
		case <-time.After(3500 * time.Millisecond):
			return "slow selection", nil
		case <-ctx.Done():
			return "", ctx.Err()
		}
	})
	if time.Since(start) >= 3500*time.Millisecond {
		t.Fatal("clipboard read blocked the viewer loop")
	}
	select {
	case p := <-reader.reply:
		if !bytes.Contains(p.data, []byte(`"clipId":42`)) || !bytes.Contains(p.data, []byte(`"text":"slow selection"`)) {
			t.Fatal(string(p.data))
		}
	case <-time.After(5 * time.Second):
		t.Fatal("no reply for slow selection")
	}
}

func TestViewerClipboardRetryReplacesDelayedSelection(t *testing.T) {
	var reader viewerClipboard
	defer reader.clear()
	done := make(chan struct{})
	reader.request(t.Context(), 1, func(ctx context.Context) (string, error) {
		defer close(done)
		<-ctx.Done()
		return "stale", nil
	})
	reader.request(t.Context(), 2, func(context.Context) (string, error) { return "new", nil })
	select {
	case <-done:
	case <-time.After(time.Second):
		t.Fatal("previous request was not cancelled")
	}
	select {
	case p := <-reader.reply:
		if !bytes.Contains(p.data, []byte(`"clipId":2`)) || !bytes.Contains(p.data, []byte(`"text":"new"`)) {
			t.Fatal(string(p.data))
		}
	case <-time.After(time.Second):
		t.Fatal("no reply")
	}
	reader.request(t.Context(), 3, func(context.Context) (string, error) { return "", context.DeadlineExceeded })
	select {
	case p := <-reader.reply:
		if !bytes.Contains(p.data, []byte(`"clipId":3`)) || !bytes.Contains(p.data, []byte(`"message"`)) {
			t.Fatal(string(p.data))
		}
	case <-time.After(time.Second):
		t.Fatal("error was not matched")
	}
	reader.clear()
	if reader.reply != nil {
		t.Fatal("reply retained after control disabled")
	}
}
