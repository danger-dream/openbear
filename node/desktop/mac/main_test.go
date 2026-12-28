//go:build darwin || linux

package macdesk

import (
	"context"
	"fmt"
	"net"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"openbear/node/desktop/transport"
)

func TestMacDisplayHasSeparateIdentityAndPath(t *testing.T) {
	dir := t.TempDir()
	if err := unpack(dir); err != nil {
		t.Fatal(err)
	}
	info, err := os.ReadFile(filepath.Join(dir, "Contents", "Info.plist"))
	if err != nil || !strings.Contains(string(info), "<key>CFBundleIdentifier</key><string>"+macAgentLabel+"</string>") {
		t.Fatalf("unexpected display bundle ID: %v", err)
	}
	old := resourceDir + "/OpenBear Desktop.app"
	if macAppPath == old || !strings.Contains(agentPlistContent(), macAppExecPath) {
		t.Fatal("the embedded display still uses the path registered for the old bundle identity")
	}
	previous := strings.Replace(agentPlistContent(), macAppPath, old, 1)
	unrelated := strings.Replace(previous, macAgentLabel, "another.agent", 1)
	if !managesOldDisplay([]byte(previous)) || managesOldDisplay([]byte(agentPlistContent())) || managesOldDisplay([]byte(unrelated)) || managesOldDisplay(nil) {
		t.Fatal("only the previous node-managed app should be retired")
	}
	if st := status(macPermCheck{}, true, true); !strings.Contains(st.Detail, macAppPath) {
		t.Fatal(st.Detail)
	}
}

func TestMacPlistsAndSocketHub(t *testing.T) {
	ap := agentPlistContent()
	if !strings.Contains(ap, macAgentLabel) || !strings.Contains(ap, "Aqua") || !strings.Contains(ap, "LoginWindow") || !strings.Contains(ap, macSockPath) {
		t.Fatalf("unexpected agent plist:\n%s", ap)
	}

	sock := filepath.Join(t.TempDir(), "openbear-desktop.sock")
	hub, err := transport.NewSocketHub(sock, 0600, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer hub.Close()

	if hub.Connected() {
		t.Fatal("hub should not be connected before agent dials")
	}
	client, err := net.Dial("unix", sock)
	if err != nil {
		t.Fatal(err)
	}
	defer client.Close()

	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	ws, err := hub.Acquire(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer ws.Finish()

	if _, err := ws.In.Write([]byte("ping\n")); err != nil {
		t.Fatal(err)
	}
	buf := make([]byte, 5)
	if _, err := client.Read(buf); err != nil || string(buf) != "ping\n" {
		t.Fatalf("unexpected agent read: %q err=%v", string(buf), err)
	}
}

func TestMacAgentHealthFileFreshnessAndLiveness(t *testing.T) {
	p := filepath.Join(t.TempDir(), "agent.json")
	now := time.Now()
	// Fresh entry from current live PID is accepted.
	fresh := fmt.Sprintf(`{"screen":true,"control":true,"unlocked":true,"pid":%d,"at":%d}`, os.Getpid(), now.Unix())
	if err := os.WriteFile(p, []byte(fresh), 0644); err != nil {
		t.Fatal(err)
	}
	got, ok := readAgentHealthFile(p, now)
	if !ok || !got.Screen || !got.Control || !got.Unlocked {
		t.Fatalf("expected fresh health ok, got ok=%v %+v", ok, got)
	}
	// Stale entry (>15s) is rejected so fallback runs.
	if _, ok := readAgentHealthFile(p, now.Add(20*time.Second)); ok {
		t.Fatal("stale agent health file must be rejected")
	}
}

func TestGuideTargetsOnlyTheUnlockedConsoleAgent(t *testing.T) {
	visible := false
	missing := macPermCheck{PID: 81, Guide: &visible, Unlocked: true}
	for _, tt := range []struct {
		uid  string
		p    macPermCheck
		want bool
	}{
		{"", missing, false}, {"0", missing, false},
		{"501", macPermCheck{Unlocked: true}, false},
		{"501", macPermCheck{Guide: &visible}, false},
		{"501", macPermCheck{Guide: &visible, Unlocked: true, Screen: true, Control: true}, false},
		{"501", missing, true},
		{"502", macPermCheck{Guide: &visible, Unlocked: true, Screen: true}, true},
		{"503", macPermCheck{Guide: &visible, Unlocked: true, Control: true}, true},
	} {
		calls := 0
		sent, err := showGuide(context.Background(), tt.uid, tt.p, func(_ context.Context, target string) error {
			calls++
			if target != "gui/"+tt.uid+"/de.openbear.node.display" {
				t.Fatal(target)
			}
			return nil
		})
		if err != nil || sent != tt.want || (calls == 1) != tt.want {
			t.Fatalf("guide request %+v: sent=%t calls=%d err=%v", tt, sent, calls, err)
		}
	}
}

func TestPermissions(t *testing.T) {
	if st := status(macPermCheck{}, true, true); st.Ready || st.State != "missing_permissions" {
		t.Fatal(st)
	}
	if st := status(macPermCheck{Screen: true}, true, true); !st.Ready || st.Permissions["control"] {
		t.Fatal(st)
	}
	if st := status(macPermCheck{Screen: true}, false, true); st.Ready {
		t.Fatal(st)
	}
}
