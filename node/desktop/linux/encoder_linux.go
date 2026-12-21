package linuxdesk

import (
	"bytes"
	"compress/gzip"
	"context"
	"errors"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"time"
)

// Only the per-session worker needs the encoder. A private directory avoids
// trusting a leftover executable next to the node or changing system FFmpeg.
func extractEncoder(data []byte) (string, func(), error) {
	reader, err := gzip.NewReader(bytes.NewReader(data))
	if err != nil {
		return "", nil, err
	}
	defer reader.Close()
	dir, err := os.MkdirTemp("", "openbear-encoder-")
	if err != nil {
		return "", nil, err
	}
	cleanup := func() { _ = os.RemoveAll(dir) }
	name := filepath.Join(dir, "ffmpeg")
	f, err := os.OpenFile(name, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0700)
	if err == nil {
		_, err = io.Copy(f, reader)
		err = errors.Join(err, f.Close())
	}
	if err != nil {
		cleanup()
		return "", nil, err
	}
	return name, cleanup, nil
}

func checkEncoder(ctx context.Context, binary string) error {
	ctx, cancel := context.WithTimeout(ctx, 2*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, binary, "-hide_banner", "-loglevel", "error", "-f", "rawvideo", "-pixel_format", "bgr0",
		"-video_size", "32x32", "-i", "pipe:0", "-vf", desktopFilter(32, 32), "-fps_mode", "passthrough",
		"-c:v", "libx264", "-profile:v", "baseline", "-tune", "zerolatency", "-threads", "1", "-x264-params", desktopX264,
		"-bsf:v", "h264_metadata=aud=insert:delete_filler=1", "-f", "avi", "pipe:1")
	cmd.Stdin = bytes.NewReader(make([]byte, 32*32*4))
	out, err := cmd.Output()
	if err != nil || !bytes.HasPrefix(out, []byte("RIFF")) || !bytes.Contains(out, []byte("00dc")) {
		return errors.New("节点内置视频编码器不可用")
	}
	return nil
}
