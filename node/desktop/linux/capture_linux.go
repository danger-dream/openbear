//go:build linux

package linuxdesk

import (
	"bytes"
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"math"
	"os"
	"os/exec"
	"runtime"
	"strconv"
	"strings"
	"sync/atomic"
	"time"

	"openbear/node/desktop/transport"
)

func cgroupThreadCap(height int) int {
	limit := 3
	if height > 1080 {
		limit = 6
	}
	cpus := runtime.NumCPU()
	if raw, err := os.ReadFile("/sys/fs/cgroup/cpu.max"); err == nil {
		fields := strings.Fields(string(raw))
		if len(fields) == 2 && fields[0] != "max" {
			quota, err1 := strconv.ParseFloat(fields[0], 64)
			period, err2 := strconv.ParseFloat(fields[1], 64)
			if err1 == nil && err2 == nil && quota > 0 && period > 0 {
				cg := int(math.Ceil(quota / period))
				if cg > 0 && cg < cpus {
					cpus = cg
				}
			}
		}
	}
	return max(1, min(limit, cpus))
}

type h264PS struct {
	sps, pps []byte
	ready    bool
}

func nextNAL(b []byte, from int) (int, int) {
	if from >= len(b) {
		return -1, -1
	}
	i := bytes.Index(b[from:], []byte{0, 0, 1})
	if i < 0 {
		return -1, -1
	}
	i += from
	if i+3 >= len(b) {
		return -1, -1
	}
	start := i
	if i > 0 && b[i-1] == 0 {
		start--
	}
	return start, i + 3
}

func (ps *h264PS) normalize(b []byte) ([]byte, error) {
	var idr, vcl, sps, pps bool
	insert := 0
	for i, h := nextNAL(b, 0); i >= 0; {
		j, next := nextNAL(b, h+1)
		end := j
		if end < 0 {
			end = len(b)
		}
		switch b[h] & 31 {
		case 9:
			insert = end
		case 7:
			ps.sps = bytes.Clone(b[i:end])
			sps = true
		case 8:
			ps.pps = bytes.Clone(b[i:end])
			pps = true
		case 5:
			idr = true
			vcl = true
		case 1:
			vcl = true
		}
		i, h = j, next
	}
	if !vcl || (!ps.ready && !idr) || len(b) > maxPacket {
		return nil, errors.New("invalid AU")
	}
	if idr && !(sps && pps) {
		if len(ps.sps) == 0 || len(ps.pps) == 0 {
			return nil, errors.New("missing SPS/PPS")
		}
		out := make([]byte, 0, len(b)+len(ps.sps)+len(ps.pps))
		out = append(out, b[:insert]...)
		out = append(out, ps.sps...)
		out = append(out, ps.pps...)
		out = append(out, b[insert:]...)
		ps.ready = true
		return out, nil
	}
	ps.ready = true
	return b, nil
}

func readAVIStream(r io.Reader, emit func([]byte) bool) error {
	var head [12]byte
	if _, err := io.ReadFull(r, head[:]); err != nil {
		return err
	}
	if string(head[:4]) != "RIFF" || string(head[8:]) != "AVI " {
		return errors.New("not AVI")
	}
	var ps h264PS
	var movie bool
	for {
		if _, err := io.ReadFull(r, head[:8]); err != nil {
			if err == io.EOF && ps.ready {
				return nil
			}
			return err
		}
		tag := string(head[:4])
		n := int(binary.LittleEndian.Uint32(head[4:8]))
		if (tag == "LIST" || tag == "RIFF") && n >= 4 {
			if _, err := io.ReadFull(r, head[8:]); err != nil {
				return err
			}
			switch string(head[8:]) {
			case "movi":
				movie = true
				continue
			case "AVIX", "rec ":
				continue
			}
			n -= 4
		}
		if n > maxPacket {
			return errors.New("packet too large")
		}
		skip := n + n%2
		if movie && (tag == "00dc" || tag == "00db") && n > 0 {
			b := make([]byte, n)
			if _, err := io.ReadFull(r, b); err != nil {
				return err
			}
			au, err := ps.normalize(b)
			if err != nil {
				return err
			}
			if !emit(au) {
				return nil
			}
			skip = n % 2
		}
		if skip > 0 {
			if _, err := io.CopyN(io.Discard, r, int64(skip)); err != nil {
				return err
			}
		}
	}
}

type videoEvent struct {
	encoder string
	data    []byte
}

// drawMouse: the video shows the pointer, for a viewer only watching; one
// in control draws its own.
func captureLinuxVideo(ctx context.Context, encoderPath string, x *x11Session, mon x11Monitor, outW, outH, fps, kbps int, drawMouse bool, frameSeq *atomic.Uint64, out chan<- videoEvent) {
	defer close(out)
	// Fast zero-pipe-copy path: system ffmpeg x11grab uses MIT-SHM + SIMD BGRA->YUV420 + libx264 directly.
	// Falls back to Go jezek/xgb MIT-SHM pipe if x11grab is unavailable.
	if captureViaX11Grab(ctx, mon, outW, outH, fps, kbps, drawMouse, frameSeq, out) || ctx.Err() != nil {
		return
	}
	captureViaGoSHMPipe(ctx, encoderPath, x, mon, outW, outH, fps, kbps, frameSeq, out)
}

// FFmpeg otherwise converts RGB with the SD matrix, even for HD desktops.
const desktopX264 = "repeat-headers=1:scenecut=0:bframes=0:colorprim=bt709:transfer=bt709:colormatrix=bt709:fullrange=off"

func desktopFilter(w, h int) string {
	return fmt.Sprintf("scale=%d:%d:flags=fast_bilinear:out_color_matrix=bt709:out_range=tv,setsar=1,format=yuv420p", w, h)
}

// A running FFmpeg process may never deliver a valid picture. Do not
// disarm the deadline on the AVI header or a partial access unit.
const firstFrameTimeout = 3 * time.Second

func readVideo(ctx context.Context, stdout io.ReadCloser, cancel context.CancelFunc, emit func([]byte) bool) {
	unblock := context.AfterFunc(ctx, func() { _ = stdout.Close() })
	defer unblock()
	timer := time.AfterFunc(firstFrameTimeout, cancel)
	defer timer.Stop()
	started := false
	_ = readAVIStream(stdout, func(au []byte) bool {
		if !started {
			if !timer.Stop() {
				return false
			}
			started = true
		}
		return ctx.Err() == nil && emit(au)
	})
}

func captureViaX11Grab(ctx context.Context, mon x11Monitor, outW, outH, fps, kbps int, drawMouse bool, frameSeq *atomic.Uint64, out chan<- videoEvent) bool {
	disp := os.Getenv("DISPLAY")
	if disp == "" {
		disp = ":0"
	}
	threads := cgroupThreadCap(outH)
	vbv := max(1, kbps/10, 2*kbps/max(fps, 1))
	draw := "0"
	if drawMouse {
		draw = "1"
	}
	args := []string{
		"-hide_banner", "-nostdin", "-nostats", "-loglevel", "error",
		"-f", "x11grab",
		"-framerate", strconv.Itoa(fps),
		"-video_size", fmt.Sprintf("%dx%d", mon.Width, mon.Height),
		"-draw_mouse", draw,
		"-i", fmt.Sprintf("%s+%d,%d", disp, mon.X, mon.Y),
		"-an", "-sn", "-dn",
		"-vf", desktopFilter(outW, outH),
		"-fps_mode", "passthrough",
		"-c:v", "libx264", "-profile:v", "baseline",
		"-bf", "0", "-g", strconv.Itoa(fps * 2),
		"-b:v", strconv.Itoa(kbps) + "k",
		"-maxrate", strconv.Itoa(kbps) + "k",
		"-bufsize", strconv.Itoa(vbv) + "k",
		"-preset", "ultrafast", "-tune", "zerolatency",
		"-threads", strconv.Itoa(threads),
		"-x264-params", desktopX264,
		"-flags:v", "-global_header",
		"-bsf:v", "h264_metadata=aud=insert:delete_filler=1",
		"-flush_packets", "1",
		"-f", "avi", "pipe:1",
	}

	cctx, cancel := context.WithCancel(ctx)
	defer cancel()
	cmd := exec.CommandContext(cctx, "ffmpeg", args...)
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return false
	}
	if err := cmd.Start(); err != nil {
		return false
	}

	gotAny := false
	prevEmit := time.Now()
	readVideo(cctx, stdout, cancel, func(au []byte) bool {
		gotAny = true
		now := time.Now()
		// Measure per-frame pipeline cadence interval (cap+conv+enc in ffmpeg x11grab)
		dtUs := now.Sub(prevEmit).Microseconds()
		prevEmit = now
		seq := frameSeq.Add(1)
		tagged := transport.AppendTimingSEI(au, seq, 0, 0, dtUs, 0)
		select {
		case <-cctx.Done():
			return false
		case out <- videoEvent{encoder: "X11-SHM · libx264", data: tagged}:
			return true
		}
	})
	cancel()
	_ = stdout.Close()
	_ = cmd.Wait()
	return gotAny
}

func captureViaGoSHMPipe(ctx context.Context, encoderPath string, x *x11Session, mon x11Monitor, outW, outH, fps, kbps int, frameSeq *atomic.Uint64, out chan<- videoEvent) {

	threads := cgroupThreadCap(outH)
	vbv := max(1, kbps/10, 2*kbps/max(fps, 1))
	args := []string{
		"-hide_banner", "-nostdin", "-nostats", "-loglevel", "error",
		"-f", "rawvideo", "-pixel_format", "bgr0",
		"-video_size", fmt.Sprintf("%dx%d", mon.Width, mon.Height),
		"-framerate", strconv.Itoa(fps),
		"-probesize", "32", "-analyzeduration", "1",
		"-i", "pipe:0",
		"-an", "-sn", "-dn",
		"-vf", desktopFilter(outW, outH),
		"-fps_mode", "passthrough",
		"-c:v", "libx264", "-profile:v", "baseline",
		"-bf", "0", "-g", strconv.Itoa(fps * 2),
		"-b:v", strconv.Itoa(kbps) + "k",
		"-maxrate", strconv.Itoa(kbps) + "k",
		"-bufsize", strconv.Itoa(vbv) + "k",
		"-preset", "ultrafast", "-tune", "zerolatency",
		"-threads", strconv.Itoa(threads),
		"-x264-params", desktopX264,
		"-flags:v", "-global_header",
		"-bsf:v", "h264_metadata=aud=insert:delete_filler=1",
		"-flush_packets", "1",
		"-f", "avi", "pipe:1",
	}

	cctx, cancel := context.WithCancel(ctx)
	defer cancel()
	cmd := exec.CommandContext(cctx, encoderPath, args...)
	stdin, err := cmd.StdinPipe()
	if err != nil {
		return
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return
	}
	if err := cmd.Start(); err != nil {
		return
	}

	type stamp struct {
		seq   uint64
		capUs int64
		feed  time.Time
	}
	inFlight := make(chan stamp, 2)
	go func() {
		defer stdin.Close()
		grab, err := newSHMGrabber(x, mon)
		if err != nil {
			cancel()
			return
		}
		defer grab.Close()
		period := time.Second / time.Duration(max(fps, 1))
		next := time.Now()
		for cctx.Err() == nil {
			if d := time.Until(next); d > 0 {
				select {
				case <-time.After(d):
				case <-cctx.Done():
					return
				}
			}
			t0 := time.Now()
			raw, err := grab.Grab()
			if err != nil {
				cancel()
				return
			}
			st := stamp{seq: frameSeq.Add(1), capUs: time.Since(t0).Microseconds(), feed: time.Now()}
			select {
			case inFlight <- st:
			case <-cctx.Done():
				return
			}
			if _, err := stdin.Write(raw); err != nil {
				cancel()
				return
			}
			next = nextTick(next, time.Now(), period)
		}
	}()

	readVideo(cctx, stdout, cancel, func(au []byte) bool {
		var st stamp
		select {
		case st = <-inFlight:
		default:
		}
		encUs := int64(0)
		if !st.feed.IsZero() {
			encUs = time.Since(st.feed).Microseconds()
		}
		tagged := transport.AppendTimingSEI(au, st.seq, st.capUs, 0, encUs, 0)
		select {
		case <-cctx.Done():
			return false
		case out <- videoEvent{encoder: "X11-GoSHM · libx264", data: tagged}:
			return true
		}
	})
	cancel()
	_ = stdout.Close()
	_ = cmd.Wait()
}

func nextTick(last, now time.Time, period time.Duration) time.Time {
	n := last.Add(period)
	if n.Before(now) {
		return now
	}
	return n
}
