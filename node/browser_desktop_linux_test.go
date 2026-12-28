//go:build linux

package node

import (
	"net"
	"os"
	"os/user"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"testing"
)

func browserSeatFixture(t *testing.T) (*obdLoginSession, string) {
	t.Helper()
	run := t.TempDir()
	uid, gid := os.Geteuid(), os.Getegid()
	if uid == 0 {
		needChown(t)
		uid, gid = 65534, 65534
		if err := os.Chown(run, uid, gid); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.Chmod(run, 0o700); err != nil {
		t.Fatal(err)
	}
	return &obdLoginSession{obdUser: obdUser{Kind: "x11", Home: "/fixture"},
		account: &user.User{Uid: strconv.Itoa(uid), Gid: strconv.Itoa(gid)}, display: ":2"}, run
}

func TestLinuxBrowserWindowUsesSeparateProfileAndPrivatePipe(t *testing.T) {
	s, run := browserSeatFixture(t)
	t.Setenv("DISPLAY", "otherhost:10")
	t.Setenv("OB_SERVICE_ONLY", "fixture")
	d := browserDisplay(s, run)
	if d == nil || !slices.Contains(d.env, "DISPLAY=:2") || !slices.Contains(d.env, "XAUTHORITY=/fixture/.Xauthority") {
		t.Fatalf("missing X11 seat: %v", d)
	}
	dir := t.TempDir()
	cmd, downloads, err := linuxBrowserCommand("/not-run", dir, d)
	if err != nil {
		t.Fatal(err)
	}
	prefix := filepath.Join(dir, "desktop-"+s.account.Uid+"-")
	if cmd.Dir != prefix+"home" || downloads != prefix+"downloads" || !slices.Contains(cmd.Env, "HOME="+cmd.Dir) ||
		slices.Contains(cmd.Env, "DISPLAY=otherhost:10") || slices.Contains(cmd.Env, "OB_SERVICE_ONLY=fixture") {
		t.Fatalf("wrong environment: %v", cmd.Env)
	}
	for _, arg := range []string{"--user-data-dir=" + prefix + "profile", "--remote-debugging-pipe", "--ozone-platform=x11", "--new-window"} {
		if !slices.Contains(cmd.Args, arg) {
			t.Fatalf("missing %s in %v", arg, cmd.Args)
		}
	}
	for _, arg := range []string{"--no-sandbox", "--remote-debugging-port", "headless", "--keep-alive-for-test"} {
		if strings.Contains(strings.Join(cmd.Args, " "), arg) {
			t.Fatalf("unexpected argument %s", arg)
		}
	}
	if os.Geteuid() == 0 {
		if c := cmd.SysProcAttr.Credential; c == nil || c.Uid != 65534 || c.NoSetGroups || len(c.Groups) > 0 {
			t.Fatal("must drop service credentials")
		}
		for _, path := range []string{cmd.Dir, downloads, prefix + "profile"} {
			if owner(t, path) != 65534 {
				t.Fatal("wrong owner for", path)
			}
		}
	}
}

func TestLinuxBrowserDisplayRejectsUnusableSeat(t *testing.T) {
	s, run := browserSeatFixture(t)
	s.Locked = true
	if browserDisplay(s, run) != nil || browserDisplay(nil, run) != nil {
		t.Fatal("missing or locked seat")
	}
	s.Locked = false
	s.display = "otherhost:0"
	if browserDisplay(s, run) != nil {
		t.Fatal("remote display")
	}
	s.Kind = "wayland"
	if browserDisplay(s, run) != nil {
		t.Fatal("missing compositor")
	}
	for _, name := range []string{"wayland-1", "wayland-0"} {
		path := filepath.Join(run, name)
		sock, err := net.Listen("unix", path)
		if err != nil {
			t.Fatal(err)
		}
		defer sock.Close()
		if os.Geteuid() == 0 {
			if err := os.Chown(path, 65534, 65534); err != nil {
				t.Fatal(err)
			}
		}
		d := browserDisplay(s, run)
		if name == "wayland-1" && (d == nil || !slices.Contains(d.env, "WAYLAND_DISPLAY="+name) || d.platform != "wayland") {
			t.Fatal("Wayland seat not selected")
		}
		if name == "wayland-0" && d != nil {
			t.Fatal("ambiguous compositor")
		}
	}
}

func TestLinuxBrowserServerKeepsHeadlessProfile(t *testing.T) {
	if os.Geteuid() == 0 {
		needChown(t)
		if _, err := user.Lookup("nobody"); err != nil {
			t.Skip("no test service account")
		}
		t.Setenv("OPENBEAR_BROWSER_USER", "nobody") // never create a service account in a test
	}
	dir := filepath.Join(t.TempDir(), "browser")
	if err := os.Mkdir(dir, 0o711); err != nil {
		t.Fatal(err)
	}
	cmd, downloads, err := linuxBrowserCommand("/not-run", dir, nil)
	if err != nil {
		t.Fatal(err)
	}
	if !slices.Contains(cmd.Args, "--ozone-platform=headless") || !slices.Contains(cmd.Args, "--remote-debugging-pipe") ||
		!slices.Contains(cmd.Args, "--user-data-dir="+filepath.Join(dir, "profile")) || downloads != filepath.Join(dir, "downloads") {
		t.Fatalf("headless behavior changed: %v", cmd.Args)
	}
}
