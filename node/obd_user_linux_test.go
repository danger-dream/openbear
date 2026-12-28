package node

import (
	"context"
	"os"
	"os/user"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

func TestObdUserLinuxLogindFixture(t *testing.T) {
	const active = "User=1002\nClass=user\nRemote=no\nActive=yes\nState=active\nType=x11\nLockedHint=no\nDisplay=:1\n"
	if p := obdSeat(active); p["User"] != "1002" || !obdLocalDisplay.MatchString(p["Display"]) {
		t.Fatal("missing active desktop")
	}
	for _, change := range []string{"User=0", "Class=greeter", "Class=manager", "Remote=yes", "Active=no", "State=closing", "Type=tty", "Type=unspecified"} {
		if obdSeat(active+change) != nil {
			t.Errorf("accepted %s", change)
		}
	}
	if p := obdSeat(active + "Type=wayland"); p["Type"] != "wayland" {
		t.Fatal("must identify Wayland, not fall back to XWayland")
	}
	if obdLocalDisplay.MatchString("otherhost:10.0") {
		t.Fatal("nonlocal X display")
	}
}

func TestObdUserLinuxRedirectedFolders(t *testing.T) {
	u := obdUser{Home: t.TempDir()}
	config := filepath.Join(u.Home, ".config")
	if err := os.Mkdir(config, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(config, "user-dirs.dirs"), []byte(`# fixture
XDG_DESKTOP_DIR="$HOME/桌 面"
XDG_DOWNLOAD_DIR="/mnt/data/个人下载"
`), 0600); err != nil {
		t.Fatal(err)
	}
	if err := obdFolders(context.Background(), &u); err != nil || u.Desktop != filepath.Join(u.Home, "桌 面") || u.Downloads != "/mnt/data/个人下载" {
		t.Fatal(u, err)
	}
	if err := obdXDGDirs(&u, strings.NewReader(`XDG_DESKTOP_DIR="$HOME/"`)); err != nil || u.Desktop != u.Home {
		t.Fatal("disabled desktop", err)
	}
	if err := obdXDGDirs(&u, strings.NewReader(`XDG_DOWNLOAD_DIR="relative"`)); err == nil {
		t.Fatal("accepted relative folder")
	}
}

func TestObdUserLinuxServiceEnvNotInherited(t *testing.T) {
	t.Setenv("OBD_SERVICE_ONLY", "synthetic")
	t.Setenv("DISPLAY", ":999")
	s := &obdLoginSession{obdUser: obdUser{Username: "fixture", Home: "/fixture", Kind: "x11"}, account: &user.User{Username: "obd-test-fake", Uid: "923401", Gid: "923402"}, display: ":10"}
	cmd, err := s.command(context.Background(), "/not-run")
	if err != nil {
		t.Fatal(err)
	}
	if !slices.Contains(cmd.Env, "HOME=/fixture") || !slices.Contains(cmd.Env, "DISPLAY=:10") || slices.Contains(cmd.Env, "DISPLAY=:999") || slices.Contains(cmd.Env, "OBD_SERVICE_ONLY=synthetic") {
		t.Fatal("wrong worker environment")
	}
	if os.Geteuid() == 0 {
		cred := cmd.SysProcAttr.Credential
		if cred == nil || cred.Uid != 923401 || cred.Gid != 923402 || cred.NoSetGroups {
			t.Fatal("wrong service credential drop")
		}
	}
}

func TestObdLinuxLaunchReportsFailure(t *testing.T) {
	t.Chdir(t.TempDir())
	t.Setenv("DISPLAY", "")
	t.Setenv("DBUS_SESSION_BUS_ADDRESS", "")
	for _, target := range []string{"OpenBear-Nonexistent-Application-91827", t.TempDir(), "file:///nonexistent-openbear-fixture"} {
		op := obdOperation{Op: "open_app", App: target}
		if target != "OpenBear-Nonexistent-Application-91827" {
			op.Args = []string{"--unsupported"}
		}
		if err := obdLaunchLinux(t.Context(), op); err == nil {
			t.Errorf("unexpected launch success for %s", target)
		}
	}
}
