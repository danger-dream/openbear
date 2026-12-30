package linuxdesk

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
	pcmBytes  = 48000 * 2 * 2 / 50 // 20 ms s16le stereo
)

type object map[string]any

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

func validText(s string) bool {
	return len(s) <= maxText && !strings.ContainsRune(s, 0) && utf8.ValidString(s)
}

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

type packet struct {
	kind byte
	data []byte
	ctx  context.Context
}

func statusPacket(ctx context.Context, o object) packet {
	b, _ := json.Marshal(o)
	return packet{jsonKind, b, ctx}
}

func errorPacket(ctx context.Context, msg string) packet {
	return statusPacket(ctx, object{"t": "error", "message": msg})
}

func writePacket(w io.Writer, p packet) error {
	if len(p.data) == 0 || len(p.data) > maxPacket {
		return errors.New("invalid packet size")
	}
	var hdr [5]byte
	hdr[0] = p.kind
	binary.BigEndian.PutUint32(hdr[1:], uint32(len(p.data)))
	if _, err := w.Write(hdr[:]); err != nil {
		return err
	}
	_, err := w.Write(p.data)
	return err
}

type wireOut struct {
	ch   chan packet
	done chan struct{}
}

func startWireOut(ctx context.Context, stop context.CancelCauseFunc, w io.Writer) *wireOut {
	o := &wireOut{ch: make(chan packet, 6), done: make(chan struct{})}
	go func() {
		defer close(o.done)
		for ctx.Err() == nil {
			select {
			case p := <-o.ch:
				if p.ctx.Err() == nil {
					if err := writePacket(w, p); err != nil {
						stop(err)
						return
					}
				}
			case <-ctx.Done():
			}
		}
		cause := context.Cause(ctx)
		if cause != nil && !errors.Is(cause, io.EOF) {
			_ = writePacket(w, errorPacket(context.Background(), cause.Error()))
			_ = writePacket(w, statusPacket(context.Background(), object{"t": "stop"}))
		}
	}()
	return o
}

// trySend queues p unless the queue is full, for what the next packet of
// its kind replaces anyway: it must not hold the session up.
func (o *wireOut) trySend(p packet) bool {
	select {
	case o.ch <- p:
		return true
	default:
		return false
	}
}

func (o *wireOut) send(p packet, stop context.CancelCauseFunc) {
	select {
	case o.ch <- p:
	case <-p.ctx.Done():
	case <-time.After(2 * time.Second):
		stop(errors.New("传输管道超时"))
	}
}

func readMessages(ctx context.Context, stop context.CancelCauseFunc, r io.Reader, ch chan<- message) {
	scan := bufio.NewScanner(r)
	scan.Buffer(make([]byte, 4096), maxText*6+4096)
	for scan.Scan() {
		var m message
		if !utf8.Valid(scan.Bytes()) || json.Unmarshal(scan.Bytes(), &m) != nil || m.Type == "" {
			stop(errors.New("控制消息格式无效"))
			return
		}
		select {
		case ch <- m:
		case <-ctx.Done():
			return
		}
	}
	stop(io.EOF)
}
