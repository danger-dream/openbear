package transport

import (
	"errors"
	"os"
	"path/filepath"
	"testing"
)

func TestReplaceService(t *testing.T) {
	for _, stage := range []string{"prepare", "replace", "unhealthy", "success"} {
		t.Run(stage, func(t *testing.T) {
			root := t.TempDir()
			old := filepath.Join(root, "desktop.app")
			cfg := filepath.Join(root, "service.conf")
			if err := os.Mkdir(old, 0755); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(filepath.Join(old, "version"), []byte("old"), 0600); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(cfg, []byte("old"), 0600); err != nil {
				t.Fatal(err)
			}
			var temp string
			files := []Replacement{
				{Path: old, Write: func(dir string) error {
					if err := os.Mkdir(dir, 0755); err != nil {
						return err
					}
					return os.WriteFile(filepath.Join(dir, "version"), []byte("new"), 0600)
				}},
				{Path: cfg, Write: func(path string) error {
					if stage == "prepare" {
						return errors.New("no space")
					}
					temp = path
					return os.WriteFile(path, []byte("new"), 0600)
				}},
			}
			stops, recovered := 0, false
			stop := func() error {
				stops++
				if stage == "replace" && stops == 1 {
					return os.Remove(temp)
				}
				return nil
			}
			start := func() error {
				if stage != "success" {
					return errors.New("bad service")
				}
				return nil
			}
			check := func(want string) {
				t.Helper()
				for _, name := range []string{filepath.Join(old, "version"), cfg} {
					b, err := os.ReadFile(name)
					if err != nil || string(b) != want {
						t.Fatalf("%s: %s (%v)", name, b, err)
					}
				}
			}
			err := ReplaceService(files, stop, start, func() error { check("old"); recovered = true; return nil })
			if (err == nil) != (stage == "success") || (stops == 0) != (stage == "prepare") || recovered != (stage == "replace" || stage == "unhealthy") {
				t.Fatalf("err=%v, stops=%d, recovery=%v", err, stops, recovered)
			}
			if err == nil {
				check("new")
			} else {
				check("old")
			}
			if found, _ := filepath.Glob(filepath.Join(root, ".openbear-stage-*")); len(found) > 0 {
				t.Fatalf("leaked stages: %v", found)
			}
		})
	}
}

func TestRetireRollback(t *testing.T) {
	p := filepath.Join(t.TempDir(), "legacy")
	if err := os.WriteFile(p, []byte("old"), 0600); err != nil {
		t.Fatal(err)
	}
	ok := func() error { return nil }
	failed := func() error {
		if _, err := os.Stat(p); !os.IsNotExist(err) {
			t.Fatal("not staged")
		}
		return errors.New("unhealthy")
	}
	if err := ReplaceService([]Replacement{{Path: p}}, ok, failed, ok); err == nil {
		t.Fatal("accepted failure")
	}
	if data, err := os.ReadFile(p); err != nil || string(data) != "old" {
		t.Fatal("lost previous version")
	}
}
