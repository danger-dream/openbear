package node

import (
	"context"
	"encoding/binary"
	"errors"
	"io"
	"net"
	"openbear/node/desktop/transport"
	"os"
	"path/filepath"
	"testing"
)

func TestDesktopGreetingAndStructuredStatus(t *testing.T) {
	for _, data := range []string{"OBDesk/1\n", "OBDesk/2\n", "", "other"} {
		l, err := net.Listen("tcp4", "127.0.0.1:0")
		if err != nil {
			t.Fatal(err)
		}
		go func() {
			c, e := l.Accept()
			if e == nil {
				defer c.Close()
				_, _ = c.Write([]byte(data))
			}
		}()
		ok := desktopGreeting(l.Addr().String())
		l.Close()
		if ok != (data == "OBDesk/1\n") {
			t.Errorf("wrong detection for %q: %v", data, ok)
		}
	}

	// Structured {"t":"status"} response (e.g. macOS missing_permissions).
	l, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer l.Close()
	go func() {
		c, e := l.Accept()
		if e != nil {
			return
		}
		defer c.Close()
		_, _ = c.Write([]byte(desktopPreface))
		var hdr [5]byte
		if _, err := io.ReadFull(c, hdr[:]); err != nil {
			return
		}
		n := binary.BigEndian.Uint32(hdr[1:])
		req := make([]byte, n)
		if _, err := io.ReadFull(c, req); err != nil {
			return
		}
		resp := []byte(`{"t":"status","state":"missing_permissions","installed":true,"running":true,"version":"1.0.0-dev.1","reason":"missing_screen_recording","detail":"请授权录屏","permissions":{"screen":false,"control":true}}`)
		hdr[0] = 1
		binary.BigEndian.PutUint32(hdr[1:], uint32(len(resp)))
		_, _ = c.Write(append(hdr[:], resp...))
	}()
	st, ok := probeDesktopEndpoint(l.Addr().String())
	if !ok || st["state"] != "missing_permissions" || st["version"] != "1.0.0-dev.1" || st["reason"] != "missing_screen_recording" {
		t.Fatalf("unexpected structured status: ok=%v st=%v", ok, st)
	}
	perms, _ := st["permissions"].(map[string]bool)
	if perms["screen"] || !perms["control"] {
		t.Fatalf("unexpected permissions: %v", st["permissions"])
	}
}

func TestDesktopStatusRequiresRealReadiness(t *testing.T) {
	for _, reply := range []map[string]any{{}, {"state": "ready", "ready": false}, {"state": "ready", "running": false}} {
		if s := normalizeDesktopStatus(reply); s["state"] == "ready" {
			t.Fatalf("false positive: %v", s)
		}
	}
	if s := normalizeDesktopStatus(map[string]any{"state": "ready", "busy": true}); s["busy"] != true {
		t.Fatal("session activity lost")
	}
}

func TestDesktopRemovalKeepsNodeOnIncompleteCleanup(t *testing.T) {
	bin := filepath.Join(t.TempDir(), "desktop")
	if err := os.WriteFile(bin, []byte("fixture"), 0600); err != nil {
		t.Fatal(err)
	}
	m := &desktopManager{installedBin: bin, endpointAddr: "127.0.0.1:1"}
	called := false
	m.uninstallHook = func(context.Context) error { called = true; return nil }
	if err := m.cleanupForNode(context.Background(), "custom.json"); err != nil || called {
		t.Fatal("other configuration removed desktop")
	}
	if err := m.cleanupForNode(context.Background(), DefaultConfigPath); err == nil || !called {
		t.Fatal("cleanup reported success while executable still exists")
	}
}

func TestDesktopGuideIsSeparateFromStatusAndSessions(t *testing.T) {
	a := &Agent{ConfigPath: filepath.Join(t.TempDir(), "node.json")}
	m := a.desktopMgr()
	st := transport.StatusReport{State: "missing_permissions"}
	m.options.Status = func(context.Context) transport.StatusReport { return st }
	calls := 0
	m.options.PermissionGuide = func(context.Context) (bool, error) { calls++; return true, nil }
	check := func(method string, sent bool) {
		t.Helper()
		before := calls
		reply, err := a.desktopCall(context.Background(), method, []byte(`{"guide":true}`))
		if err != nil || (calls-before == 1) != sent || (reply.(map[string]any)["sent"] == true) != sent || m.host.Busy() {
			t.Fatal(method, sent, calls, err, reply)
		}
	}
	check("desktop.status", false)
	check("desktop.guide", true)
	check("desktop.status", false)
	m.connections++
	check("desktop.guide", false)
	m.connections--
	st.State, st.Ready = "ready", true
	check("desktop.guide", false)
}

func TestBuiltinTunnelAndMigration(t *testing.T) {
	bin := filepath.Join(t.TempDir(), "legacy")
	if err := os.WriteFile(bin, []byte("old"), 0600); err != nil {
		t.Fatal(err)
	}
	live := false
	opts := transport.ServeOptions{Status: func(context.Context) transport.StatusReport {
		if !live {
			return transport.StatusReport{State: "no_display"}
		}
		return transport.StatusReport{State: "ready", Ready: true}
	}, OpenSession: func(context.Context, bool) (*transport.WorkerSession, bool, error) {
		return nil, false, errors.New("denied")
	}}
	m := desktopManager{options: opts, host: transport.NewHost(opts), config: DefaultConfigPath, installedBin: bin, endpointAddr: "127.0.0.1:1"}
	calls := 0
	m.migrate = func(context.Context, string) error { calls++; return nil }
	if st := m.reportStatus(true); st["state"] != "no_display" || calls != 0 {
		t.Fatal(st, calls)
	}
	live = true
	if st := m.reportStatus(true); st["state"] != "ready" || calls != 1 {
		t.Fatal(st, calls)
	}
	c, err := m.connect(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	var b [len(desktopPreface)]byte
	if _, err := io.ReadFull(c, b[:]); err != nil || string(b[:]) != desktopPreface {
		t.Fatal(err)
	}
	if m.reportStatus(true)["busy"] != true || calls != 1 {
		t.Fatal("migration ran during a session")
	}
	c.Hangup()
	c.Wait()
	if _, err := new(Agent).desktopCall(context.Background(), "desktop.install", nil); err == nil {
		t.Fatal("independent download accepted")
	}
}

func TestBuiltinDesktopDuringLegacySession(t *testing.T) {
	bin := filepath.Join(t.TempDir(), "legacy")
	if err := os.WriteFile(bin, []byte("legacy"), 0600); err != nil {
		t.Fatal(err)
	}
	listener, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()
	go func() {
		for _, busy := range []bool{true, false, false} {
			conn, err := listener.Accept()
			if err != nil {
				return
			}
			io.WriteString(conn, desktopPreface)
			var hdr [5]byte
			if _, err := io.ReadFull(conn, hdr[:]); err != nil {
				conn.Close()
				return
			}
			io.CopyN(io.Discard, conn, int64(binary.BigEndian.Uint32(hdr[1:])))
			body := transport.JSONBytes(transport.Envelope{"state": "ready", "busy": busy, "version": "old"})
			hdr[0] = 1
			binary.BigEndian.PutUint32(hdr[1:], uint32(len(body)))
			conn.Write(append(hdr[:], body...))
			conn.Close()
		}
	}()
	opts := transport.ServeOptions{Status: func(context.Context) transport.StatusReport {
		return transport.StatusReport{State: "ready", Ready: true}
	}}
	calls := 0
	m := desktopManager{options: opts, host: transport.NewHost(opts), config: DefaultConfigPath, installedBin: bin, endpointAddr: listener.Addr().String(), migrate: func(context.Context, string) error { calls++; return errors.New("rollback") }}
	if got := m.reportStatus(true); calls != 0 || got["busy"] != true || !m.legacy {
		t.Fatal(got, calls)
	}
	if got := m.reportStatus(true); calls != 1 || got["version"] != "old" || !m.legacy {
		t.Fatal(got, calls)
	}
}

func TestInputReservationDoesNotBlockIdleShares(t *testing.T) {
	m := &desktopManager{host: transport.NewHost(transport.ServeOptions{}), connections: 1}
	for _, test := range []struct {
		legacy      bool
		connections int
		checkState  bool
	}{{false, 1, false}, {true, 1, true}, {true, 0, false}} {
		m.legacy, m.connections = test.legacy, test.connections
		release, check, err := m.waitInput(t.Context(), false, nil)
		if err != nil || release == nil || check != test.checkState {
			t.Fatal(test, check, err)
		}
		release()
	}
	tries := 0
	err := obdWaitIdle(t.Context(), func() (bool, error) { tries++; return tries > 2, nil })
	if err != nil || tries != 3 {
		t.Fatal("did not wait out legacy drag", tries, err)
	}
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if obdWaitIdle(ctx, func() (bool, error) { return true, nil }) == nil {
		t.Fatal("late action after cancellation")
	}
}
