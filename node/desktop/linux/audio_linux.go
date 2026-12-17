//go:build linux

package linuxdesk

import (
	"context"
	"io"
	"os"
	"os/exec"
	"strings"
)

func audioAvailable() bool {
	_, err1 := exec.LookPath("pactl")
	_, err2 := exec.LookPath("parec")
	return err1 == nil && err2 == nil
}

func captureLinuxAudio(ctx context.Context, out chan<- []byte) {
	defer close(out)
	if server := os.Getenv("PULSE_SERVER"); server != "" && !strings.HasPrefix(server, "unix:") && !strings.HasPrefix(server, "/") {
		return
	}
	sinkBytes, err := exec.CommandContext(ctx, "pactl", "get-default-sink").Output()
	if err != nil {
		return
	}
	sink := strings.TrimSpace(string(sinkBytes))
	if sink == "" || strings.Contains(sink, "\n") {
		return
	}
	cmd := exec.CommandContext(ctx, "parec",
		"--device="+sink+".monitor",
		"--raw", "--format=s16le", "--rate=48000", "--channels=2",
		"--latency-msec=20", "--process-time-msec=10",
	)
	r, err := cmd.StdoutPipe()
	if err != nil {
		return
	}
	if err := cmd.Start(); err != nil {
		return
	}
	defer func() {
		_ = r.Close()
		_ = cmd.Wait()
	}()

	buf := make([]byte, pcmBytes)
	for ctx.Err() == nil {
		if _, err := io.ReadFull(r, buf); err != nil {
			return
		}
		chunk := make([]byte, pcmBytes)
		copy(chunk, buf)
		select {
		case out <- chunk:
		case <-ctx.Done():
			return
		default:
			// Drop stale audio chunk rather than accumulating latency.
		}
	}
}
