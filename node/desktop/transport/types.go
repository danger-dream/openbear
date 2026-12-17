// Package transport serves native remote desktop sessions over OpenBear's authenticated node tunnel.
package transport

import (
	"context"
	"io"
)

const MaxPacketSize = 12 << 20

type Envelope map[string]any

// WorkerSession represents one active platform capture/input helper stream.
// Finish is called once when the session ends.
type WorkerSession struct {
	In     io.WriteCloser
	Out    io.ReadCloser
	Finish func()
}

// Approve launches a worker session for an authenticated OpenBear tunnel request.
type Approve func(ctx context.Context, wantControl bool) (worker *WorkerSession, allowControl bool, err error)

// ServeOptions describes the platform-specific part of an authenticated session.
type ServeOptions struct {
	OpenSession     Approve
	LAN             func() []string
	Status          func(ctx context.Context) StatusReport
	PermissionGuide func(ctx context.Context) (bool, error)
	Capabilities    func() Envelope
	OnSAS           func(ctx context.Context) error
	OnSessionAction func(ctx context.Context, action string, sessionID int) error
	OnStateChange   func(state, detail string)
}

type Config struct {
	Metrics Metrics `json:"metrics"`
	T       string  `json:"t"`
	Monitor int     `json:"monitor"`
	FPS     int     `json:"fps"`
	Kbps    int     `json:"kbps"`
	Height  int     `json:"height"`
	Audio   bool    `json:"audio"`
	Control bool    `json:"control"`
}

func (c *Config) Limit(allowed bool) {
	c.T = "config"
	c.Control = c.Control && allowed
	c.Monitor = max(0, min(c.Monitor, 31))
	c.FPS = max(5, min(c.FPS, 60))
	c.Kbps = max(250, min(c.Kbps, 30000))
	c.Height = max(240, min(c.Height, 2160))
}
