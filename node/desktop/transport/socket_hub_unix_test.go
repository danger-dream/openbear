//go:build !windows

package transport

import (
	"context"
	"errors"
	"net"
	"path/filepath"
	"testing"
	"time"
)

func TestAgentCanAttachAfterWakeTimeout(t *testing.T) {
	path := filepath.Join(t.TempDir(), "desk.sock")
	hub, err := NewSocketHub(path, 0600, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer hub.Close()
	ctx, cancel := context.WithTimeout(t.Context(), 4*time.Second)
	defer cancel()
	if _, err := hub.Acquire(ctx); !errors.Is(err, ErrAgentStarting) {
		t.Fatal("missing agent should be retried", err)
	}
	agent, err := net.Dial("unix", path)
	if err != nil {
		t.Fatal(err)
	}
	defer agent.Close()
	worker, err := hub.Acquire(ctx)
	if err != nil {
		t.Fatal(err)
	}
	worker.Finish()
}
