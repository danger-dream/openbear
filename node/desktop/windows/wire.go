package windesk

import (
	"bufio"
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"io"
	"strings"
	"time"
	"unicode/utf8"

	"openbear/node/desktop/transport"
)

const (
	videoKind = 1
	audioKind = 2
	jsonKind  = 3
	maxPacket = 12 << 20
	maxText   = 64 << 10
	pcmBytes  = 48000 * 2 * 2 / 50 // 20 ms, signed 16-bit LE stereo
)

var (
	errLocal  = errors.New("本机已停止共享")
	errLocked = errors.New("桌面已锁定、已断开或无法确认是普通交互桌面，请解锁后重新发起共享")
	errPipe   = errors.New("传输已断开")
	errRead   = errors.New("控制消息过长或读取失败，请重新连接")
)

type message struct {
	transport.Viewport
	Metrics [5]string `json:"metrics"`
	Type    string    `json:"t"`
	Monitor *int      `json:"monitor"`
	FPS     int       `json:"fps"`
	Kbps    int       `json:"kbps"`
	Height  int       `json:"height"`
	Paused  *bool     `json:"paused"`
	Audio   *bool     `json:"audio"`
	Control *bool     `json:"control"`
	X       *float64  `json:"x"`
	Y       *float64  `json:"y"`
	DX      float64   `json:"dx"`
	DY      float64   `json:"dy"`
	Button  *int      `json:"button"`
	Down    *bool     `json:"down"`
	Code    string    `json:"code"`
	Text    *string   `json:"text"`
	ClipID  uint64    `json:"clipId,omitempty"`
}

func (m message) validConfig() bool {
	return m.Monitor != nil && *m.Monitor >= 0 && m.Audio != nil && m.Control != nil &&
		m.FPS >= 1 && m.FPS <= 120 && m.Kbps >= 1 && m.Kbps <= 200000 && m.Height >= 2 && m.Height <= 2160
}

func (m message) validPoint() bool {
	return m.X != nil && m.Y != nil && *m.X >= 0 && *m.X <= 1 && *m.Y >= 0 && *m.Y <= 1
}

func validText(s string) bool { return validClipboard(s, maxText) }

func validClipboard(s string, limit int) bool {
	return (limit <= 0 || len(s) <= limit) && !strings.ContainsRune(s, 0) && utf8.ValidString(s)
}

// A missing button, down, position, or text must never turn into a click at
// (0,0), a release, or a request to empty the clipboard.
func (m message) validInput() bool {
	switch m.Type {
	case "move", "wheel":
		return m.validPoint()
	case "button":
		return m.validPoint() && m.Button != nil && *m.Button >= 0 && *m.Button <= 2 && m.Down != nil
	case "key":
		return m.Down != nil && len(m.Code) > 0 && len(m.Code) <= 40
	case "clipSet", "text":
		return m.Text != nil && validText(*m.Text)
	case "clipGet":
		return true
	}
	return false
}

func readCommands(ctx context.Context, stop context.CancelCauseFunc, r io.Reader, ch chan<- message) {
	scan := bufio.NewScanner(r)
	// Each UTF-8 byte may occupy six bytes in an escaped JSON string.
	scan.Buffer(make([]byte, 4096), maxText*6+4096)
	for scan.Scan() {
		var m message
		if !utf8.Valid(scan.Bytes()) || json.Unmarshal(scan.Bytes(), &m) != nil || m.Type == "" {
			stop(errors.New("控制消息格式无效，已停止共享"))
			return
		}
		select {
		case ch <- m:
		case <-ctx.Done():
			return
		}
	}
	if scan.Err() != nil {
		stop(errRead)
	} else {
		stop(io.EOF)
	}
}

type object map[string]any

type packet struct {
	kind byte
	data []byte
	ctx  context.Context // discard obsolete packets on reconfiguration
}

func status(ctx context.Context, o object) packet {
	b, _ := json.Marshal(o)
	return packet{jsonKind, b, ctx}
}

func failure(ctx context.Context, reason string) packet {
	return status(ctx, object{"t": "error", "message": reason})
}

func (p packet) writeTo(w io.Writer) error {
	if len(p.data) == 0 || len(p.data) > maxPacket {
		return errors.New("输出包大小无效")
	}
	h := [5]byte{p.kind}
	binary.BigEndian.PutUint32(h[1:], uint32(len(p.data)))
	for _, b := range [][]byte{h[:], p.data} {
		n, err := w.Write(b)
		if err != nil {
			return err
		}
		if n != len(b) {
			return io.ErrShortWrite
		}
	}
	return nil
}

// A single writer owns stdout. Even a stalled receiver cannot keep a local
// stop from cancelling the encoders, releasing inputs and exiting the worker.
type output struct {
	queue chan packet
	done  chan struct{}
}

func startOutput(ctx context.Context, stop context.CancelCauseFunc, w io.Writer) *output {
	o := &output{make(chan packet, 4), make(chan struct{})}
	go func() {
		defer close(o.done)
		for ctx.Err() == nil {
			select {
			case p := <-o.queue:
				if p.ctx.Err() == nil && p.writeTo(w) != nil {
					stop(errPipe)
					return
				}
			case <-ctx.Done():
			}
		}
		cause := context.Cause(ctx)
		if cause == io.EOF || cause == errPipe {
			return
		}
		if cause == errRetrySoftware {
			_ = status(ctx, object{"t": retrySoftware}).writeTo(w)
			return
		}
		if cause == errRealOutput {
			_ = status(ctx, object{"t": releaseVirtual}).writeTo(w)
			return
		}
		if cause == errMissingDisplay {
			_ = status(ctx, object{"t": requestDisplay}).writeTo(w)
			return
		}
		if cause != errLocal {
			_ = failure(ctx, cause.Error()).writeTo(w)
		}
		_ = status(ctx, object{"t": "stop"}).writeTo(w)
	}()
	return o
}

// trySend queues p unless the queue is full, for what the next packet of
// its kind replaces anyway: it must not hold the session up.
func (o *output) trySend(p packet) bool {
	select {
	case o.queue <- p:
		return true
	default:
		return false
	}
}

func (o *output) send(p packet, stop context.CancelCauseFunc) {
	select {
	case o.queue <- p:
	case <-p.ctx.Done():
	case <-time.After(2 * time.Second):
		stop(errPipe)
	}
}
