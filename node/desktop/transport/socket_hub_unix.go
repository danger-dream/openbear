//go:build !windows

package transport

import (
	"context"
	"errors"
	"fmt"
	"net"
	"os"
	"sync"
	"time"
)

// SocketHub lets a node (macOS) accept persistent worker connections
// from a session LaunchAgent (Aqua & LoginWindow) over a local Unix domain socket.
type SocketHub struct {
	ln       net.Listener
	mu       sync.Mutex
	active   net.Conn
	ready    chan struct{}
	validate func(net.Conn) bool
}

func NewSocketHub(sockPath string, perm os.FileMode, validate func(net.Conn) bool) (*SocketHub, error) {
	_ = os.Remove(sockPath)
	ln, err := net.Listen("unix", sockPath)
	if err != nil {
		return nil, err
	}
	if perm != 0 {
		if err := os.Chmod(sockPath, perm); err != nil {
			ln.Close()
			return nil, err
		}
	}
	h := &SocketHub{ln: ln, ready: make(chan struct{}, 1)}
	h.validate = validate
	go h.acceptLoop()
	return h, nil
}

func (h *SocketHub) acceptLoop() {
	for {
		c, err := h.ln.Accept()
		if err != nil {
			return
		}
		if h.validate != nil && !h.validate(c) {
			c.Close()
			continue
		}
		h.mu.Lock()
		if h.active != nil {
			_ = h.active.Close()
		}
		h.active = c
		select {
		case h.ready <- struct{}{}:
		default:
		}
		h.mu.Unlock()
	}
}

func (h *SocketHub) Connected() bool {
	h.mu.Lock()
	if h.active != nil && h.validate != nil && !h.validate(h.active) {
		h.active.Close()
		h.active = nil
	}
	ok := h.active != nil
	h.mu.Unlock()
	return ok
}

func (h *SocketHub) Close() error {
	h.mu.Lock()
	if h.active != nil {
		_ = h.active.Close()
		h.active = nil
	}
	h.mu.Unlock()
	return h.ln.Close()
}

// Acquire returns a WorkerSession bound to the currently attached desktop agent.
func (h *SocketHub) Acquire(ctx context.Context) (*WorkerSession, error) {
	deadline := time.NewTimer(6 * time.Second)
	defer deadline.Stop()
	for {
		h.mu.Lock()
		c := h.active
		h.active = nil
		h.mu.Unlock()
		if c != nil && h.validate != nil && !h.validate(c) {
			c.Close()
			continue
		}
		if c != nil {
			return &WorkerSession{
				In:  c,
				Out: c,
				Finish: func() {
					_ = c.Close()
				},
			}, nil
		}
		select {
		case <-h.ready:
		case <-ctx.Done():
			return nil, ctx.Err()
		case <-deadline.C:
			return nil, fmt.Errorf("未检测到在线的桌面会话助手: %w", errors.New("agent timeout"))
		}
	}
}
