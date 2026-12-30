package node

import (
	"context"
	"os"
	"os/user"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"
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

func TestObdLinuxRejectsLiteralArgsForDesktopIDs(t *testing.T) {
	t.Setenv("PATH", t.TempDir())
	t.Setenv("DISPLAY", "")
	t.Setenv("DBUS_SESSION_BUS_ADDRESS", "")
	err := obdLaunchLinux(t.Context(), obdOperation{App: "openbear-not-an-installed-fixture-75981.desktop", Args: []string{"--new-window"}})
	if err != obdUnsupportedArgs {
		t.Fatalf("unexpected handler: %v", err)
	}
}

func TestObdLinuxLiteralArguments(t *testing.T) {
	dir := t.TempDir()
	exe := filepath.Join(dir, "argv fixture")
	dst := filepath.Join(dir, "argv.txt")
	if err := os.WriteFile(exe, []byte("#!/bin/sh\nprintf '%s\\000' \"$@\" > \"$RESULT\"\n"), 0700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("RESULT", dst)
	args := []string{`你好 "1"`, "", `D:\Two Words\`, "--new-window"}
	if err := obdLaunchLinux(t.Context(), obdOperation{App: exe, Args: args}); err != nil {
		t.Fatal(err)
	}
	want := strings.Join(args, "\x00") + "\x00"
	deadline := time.Now().Add(time.Second)
	for {
		got, _ := os.ReadFile(dst)
		if string(got) == want {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("got %q, want %q", got, want)
		}
		time.Sleep(time.Millisecond)
	}
}

// Optional integration: use an explicitly isolated Xvfb, never the developer's session.
func TestObdLinuxDesktopIDHandler(t *testing.T) {
	if os.Getenv("OB_TEST_XVFB_DESKTOP_ID") != "1" {
		t.Skip("requires dedicated Xvfb")
	}
	dir := t.TempDir()
	t.Setenv("HOME", dir)
	t.Setenv("XDG_DATA_HOME", dir)
	t.Setenv("XDG_DATA_DIRS", dir)
	t.Setenv("GIO_USE_VFS", "local")
	t.Setenv("DBUS_SESSION_BUS_ADDRESS", "unix:path="+filepath.Join(dir, "missing"))
	dst := filepath.Join(dir, "argv")
	t.Setenv("RESULT", dst)
	if err := os.Mkdir(filepath.Join(dir, "applications"), 0700); err != nil {
		t.Fatal(err)
	}
	handler := filepath.Join(dir, "handler")
	if err := os.WriteFile(handler, []byte("#!/bin/sh\nprintf '%s\\000' \"$@\" > \"$RESULT\"\n"), 0700); err != nil {
		t.Fatal(err)
	}
	app := "org.openbear.Dummy.desktop"
	entry := filepath.Join(dir, "applications", app)
	register := func(code string) {
		if err := os.WriteFile(entry, []byte("[Desktop Entry]\nName=Dummy\nType=Application\nExec="+handler+" "+code+"\n"), 0600); err != nil {
			t.Fatal(err)
		}
	}
	register("%U")
	args := []string{filepath.Join(dir, "文 档 %1.txt"), "ob-fixture:page?name=abc&n=2"}
	if err := obdLaunchLinux(t.Context(), obdOperation{App: app, Args: args}); err != nil {
		t.Fatal(err)
	}
	want := strings.Join(args, "\x00") + "\x00"
	end := time.Now().Add(time.Second)
	for {
		got, _ := os.ReadFile(dst)
		if string(got) == want {
			break
		}
		if time.Now().After(end) {
			t.Fatalf("got %q, want %q", got, want)
		}
		time.Sleep(time.Millisecond)
	}
	register("%F")
	if err := obdLaunchLinux(t.Context(), obdOperation{App: app, Args: args}); err != obdUnsupportedArgs {
		t.Fatal("gtk would silently drop remote URI", err)
	}
}

func TestObdLinuxDesktopEntryTargets(t *testing.T) {
	dir := t.TempDir()
	t.Chdir(dir)
	t.Setenv("XDG_DATA_HOME", dir)
	t.Setenv("XDG_DATA_DIRS", dir)
	if err := os.Mkdir("applications", 0700); err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		code     string
		supports bool
	}{{"%u", true}, {"%U", true}, {"%%u", false}, {"%f", false}, {"%F", false}} {
		if err := os.WriteFile("applications/Fixture.desktop", []byte("[Desktop Entry]\nExec=example "+tc.code+"\n[Desktop Action A]\nExec=example %U\n"), 0600); err != nil {
			t.Fatal(err)
		}
		got, err := obdDesktopArgs("Fixture", []string{"/tmp/a %b#c.txt", "ob-demo:item"})
		if tc.supports {
			if err != nil || !slices.Equal(got, []string{"--", "Fixture", "file:///tmp/a%20%25b%23c.txt", "ob-demo:item"}) {
				t.Fatal(got, err)
			}
		} else if err != obdUnsupportedArgs {
			t.Error(tc, got, err)
		}
	}
	for _, item := range []string{"--flag", "", "not a local file"} {
		if _, err := obdDesktopArgs("Fixture", []string{item}); err != obdUnsupportedArgs {
			t.Error(item, err)
		}
	}
}
