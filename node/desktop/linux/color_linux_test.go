//go:build linux

package linuxdesk

import (
	"bytes"
	"context"
	"fmt"
	"os/exec"
	"testing"
	"time"
)

func TestDesktopColorEncoding(t *testing.T) {
	decoder, err := exec.LookPath("ffmpeg")
	if err != nil {
		t.Skip("requires an independent H.264 decoder")
	}
	encoder, cleanup, err := extractEncoder(compressedEncoder)
	if err != nil {
		t.Fatal(err)
	}
	defer cleanup()
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	if err := checkEncoder(ctx, encoder); err != nil {
		t.Fatal(err)
	}
	for _, width := range []int{32, 64} {
		size := fmt.Sprintf("%dx%d", width, width)
		enc := exec.CommandContext(ctx, encoder, "-loglevel", "error", "-f", "rawvideo", "-pixel_format", "bgr0",
			"-video_size", size, "-i", "pipe:0", "-vf", desktopFilter(32, 32), "-frames:v", "1", "-c:v", "libx264",
			"-profile:v", "baseline", "-tune", "zerolatency", "-threads", "1", "-x264-params", desktopX264, "-f", "avi", "pipe:1")
		enc.Stdin = bytes.NewReader(bytes.Repeat([]byte{0, 255, 0, 0}, width*width))
		avi, err := enc.Output()
		if err != nil {
			t.Fatal(err)
		}
		// BT.601 green is Y=145; BT.709 green is Y=173. The stream must also
		// identify the same matrix so the decoder returns the original RGB.
		for _, format := range []string{"yuv420p", "rgb24"} {
			dec := exec.CommandContext(ctx, decoder, "-loglevel", "error", "-threads", "1", "-i", "pipe:0",
				"-threads", "1", "-pix_fmt", format, "-f", "rawvideo", "pipe:1")
			dec.Stdin = bytes.NewReader(avi)
			frame, err := dec.Output()
			if err != nil || len(frame) < 3 {
				t.Fatalf("decode %s: %v", format, err)
			}
			if format == "yuv420p" && (frame[0] < 171 || frame[0] > 175) {
				t.Fatalf("%s: wrong green luma %d", size, frame[0])
			}
			if format == "rgb24" && (frame[0] > 4 || frame[1] < 250 || frame[2] > 4) {
				t.Fatalf("%s: wrong green RGB %v", size, frame[:3])
			}
		}
	}
}
