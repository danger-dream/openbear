//go:build unix

package node

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"testing"

	"golang.org/x/sys/unix"
)

func TestOBDClientCoreUserOnly(t *testing.T) {
	f := newOBDCoreFixture(t)
	home, dir := obdTestProfile(t)
	if err := os.MkdirAll(dir, 0700); err != nil {
		t.Fatal(err)
	}
	marker := filepath.Join(dir, obdCoreMarker)
	if err := os.WriteFile(marker, obdFixtureJSON(t, f.identity), 0600); err != nil {
		t.Fatal(err)
	}
	denied := func() {
		t.Helper()
		if _, err := f.inbox.prepare(context.Background(), home); !errors.Is(err, obdDenied) {
			t.Fatal("untrusted profile accepted", err)
		}
		if _, err := os.Stat(filepath.Join(dir, obdCoreTarget)); !errors.Is(err, os.ErrNotExist) {
			t.Fatal("unexpected inbox after denial", err)
		}
	}
	for _, path := range []string{dir, marker} {
		if err := os.Chmod(path, 0770); err != nil {
			t.Fatal(err)
		}
		denied()
		if err := os.Chmod(path, 0700); err != nil {
			t.Fatal(err)
		}
	}
	if os.Geteuid() == 0 && os.Chown(marker, 65534, -1) == nil {
		denied()
	}
	if err := os.Remove(marker); err != nil {
		t.Fatal(err)
	}
	if err := unix.Mkfifo(marker, 0600); err != nil {
		t.Fatal(err)
	}
	denied() // nonblocking open, never wait for a writer
}

func TestOBDClientCoreXDG(t *testing.T) {
	if runtime.GOOS != "linux" {
		t.Skip("Linux XDG profile")
	}
	home, fallback := obdTestProfile(t)
	f := newOBDCoreFixture(t)
	config := filepath.Join(home, "配置")
	dir := filepath.Join(config, "OpenBear Desktop")
	t.Setenv("XDG_CONFIG_HOME", config)
	if err := os.MkdirAll(dir, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, obdCoreMarker), obdFixtureJSON(t, f.identity), 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := f.inbox.prepare(context.Background(), home); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(dir, obdCoreTarget)); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(fallback); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("fell back to the default profile", err)
	}
	for _, bad := range []string{"relative", t.TempDir(), filepath.Dir(home)} {
		t.Setenv("XDG_CONFIG_HOME", bad)
		if _, err := obdCoreDir(home); !errors.Is(err, obdDenied) {
			t.Fatal("did not reject a non-profile XDG path", err)
		}
	}
}
