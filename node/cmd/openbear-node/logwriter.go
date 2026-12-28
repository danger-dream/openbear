package main

import (
	"io"
	"log"
	"os"
	"path/filepath"
	"sync"
)

const nodeLogLimit = 2 << 20

// rotatingLog writes to path and moves it to path+".1" once it reaches limit.
// Safe for concurrent log writes and works on Windows where Rename fails if
// the destination already exists.
type rotatingLog struct {
	mu    sync.Mutex
	path  string
	limit int64
	f     *os.File
	size  int64
}

func openRotatingLog(path string, limit int64) (*rotatingLog, error) {
	if limit <= 0 {
		limit = nodeLogLimit
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return nil, err
	}
	r := &rotatingLog{path: path, limit: limit}
	if err := r.openLocked(); err != nil {
		return nil, err
	}
	if r.size >= r.limit {
		_ = r.rotateLocked()
	}
	return r, nil
}

func (r *rotatingLog) openLocked() error {
	f, err := os.OpenFile(r.path, os.O_WRONLY|os.O_CREATE|os.O_APPEND, 0o600)
	if err != nil {
		return err
	}
	info, err := f.Stat()
	if err != nil {
		f.Close()
		return err
	}
	r.f = f
	r.size = info.Size()
	return nil
}

func (r *rotatingLog) rotateLocked() error {
	if r.f != nil {
		_ = r.f.Close()
		r.f = nil
	}
	backup := r.path + ".1"
	_ = os.Remove(backup)
	_ = os.Rename(r.path, backup)
	return r.openLocked()
}

func (r *rotatingLog) Write(p []byte) (int, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.f == nil {
		if err := r.openLocked(); err != nil {
			return 0, err
		}
	}
	if r.size > 0 && r.size+int64(len(p)) > r.limit {
		if err := r.rotateLocked(); err != nil {
			return 0, err
		}
	}
	n, err := r.f.Write(p)
	r.size += int64(n)
	return n, err
}

func (r *rotatingLog) Close() error {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.f == nil {
		return nil
	}
	err := r.f.Close()
	r.f = nil
	return err
}

// attachNodeLog routes both the agent logger and Go's default log package
// (used by desktop/transport, mesh and platform workers) to a rotating node.log
// beside configPath, optionally teeing to stderr for journald/launchd.
func attachNodeLog(configPath string, logger *log.Logger, alsoStderr bool) func() {
	var rot *rotatingLog
	if configPath != "" {
		if r, err := openRotatingLog(filepath.Join(filepath.Dir(configPath), "node.log"), nodeLogLimit); err == nil {
			rot = r
		}
	}
	var out io.Writer = os.Stderr
	switch {
	case alsoStderr && rot != nil:
		out = io.MultiWriter(os.Stderr, rot)
	case rot != nil:
		out = rot
	}
	logger.SetOutput(out)
	log.SetOutput(out)
	log.SetFlags(log.LstdFlags)
	var once sync.Once
	return func() {
		once.Do(func() {
			logger.SetOutput(os.Stderr)
			log.SetOutput(os.Stderr)
			if rot != nil {
				_ = rot.Close()
			}
		})
	}
}
