package transport

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
)

// Stage each file next to its destination so switching a bundle or an executable
// never depends on a cross-device copy after the previous service has stopped.
type Replacement struct {
	Path  string
	Write func(string) error // nil retires the previous file only after successful validation
}

type stagedFile struct {
	path, dir, next, previous string
	saved, placed, retire     bool
}

func (f *stagedFile) replace() error {
	if err := os.Rename(f.path, f.previous); err == nil {
		f.saved = true
	} else if !os.IsNotExist(err) {
		return err
	}
	if f.retire {
		return nil
	}
	if err := os.Rename(f.next, f.path); err != nil {
		return err
	}
	f.placed = true
	return nil
}

func (f *stagedFile) restore() error {
	if f.placed {
		if err := os.Rename(f.path, f.next); err != nil {
			return err
		}
	}
	if f.saved {
		if err := os.Rename(f.previous, f.path); err != nil {
			return err
		}
		f.saved = false
	}
	return nil
}

// ReplaceService keeps the old installation until start has confirmed the new
// daemon. If restoring a path fails, its private backup must survive cleanup.
func ReplaceService(files []Replacement, stop, start, recoverService func() error) error {
	staged := make([]*stagedFile, 0, len(files))
	defer func() {
		for _, f := range staged {
			if !f.saved {
				_ = os.RemoveAll(f.dir)
			}
		}
	}()
	for _, file := range files {
		dir, err := os.MkdirTemp(filepath.Dir(file.Path), ".openbear-stage-")
		if err != nil {
			return err
		}
		f := &stagedFile{path: file.Path, dir: dir, next: filepath.Join(dir, filepath.Base(file.Path)), previous: filepath.Join(dir, "previous")}
		staged = append(staged, f)
		if file.Write == nil {
			f.retire = true
			continue
		}
		if err := file.Write(f.next); err != nil {
			return err
		}
		if _, err := os.Lstat(f.next); err != nil {
			return err
		}
	}
	if err := stop(); err != nil {
		return errors.Join(err, recoverService())
	}
	rollback := func(cause error) error {
		stopErr := stop()
		var restoreErr error
		for i := len(staged) - 1; i >= 0; i-- {
			if err := staged[i].restore(); err != nil {
				restoreErr = errors.Join(restoreErr, fmt.Errorf("恢复 %s 失败，请检查 %s: %w", staged[i].path, staged[i].dir, err))
			}
		}
		if restoreErr == nil {
			restoreErr = recoverService()
		}
		return errors.Join(cause, stopErr, restoreErr)
	}
	for _, f := range staged {
		if err := f.replace(); err != nil {
			return rollback(err)
		}
	}
	if err := start(); err != nil {
		return rollback(err)
	}
	for _, f := range staged {
		f.saved = false
	}
	return nil
}
