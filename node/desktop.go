package node

import (
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"io"
	"maps"
	"net"
	"os"
	"path/filepath"
	"runtime"
	"sync"
	"time"

	"openbear/node/desktop/transport"
)

const (
	desktopLocalAddr = transport.LocalAddress
	desktopPreface   = "OBDesk/1\n"
)

func init() { transport.Version = Version }

type desktopManager struct {
	refreshed                          chan struct{}
	mu                                 sync.Mutex
	host                               *transport.Host
	options                            transport.ServeOptions
	endpointAddr, installedBin, config string
	lastProbe                          time.Time
	lastStatus                         map[string]any
	checking, legacy                   bool
	connections                        int
	migrate                            func(context.Context, string) error
	uninstallHook                      func(context.Context) error
}

func (a *Agent) desktopMgr() *desktopManager {
	a.desktopOnce.Do(func() {
		cfg := filepath.Join(filepath.Dir(a.ConfigPath), "desktop.json")
		opts := desktopOptions(cfg)
		opts.LAN = func() []string {
			ifaces := meshInterfaces()
			var links []meshIface
			for _, i := range ifaces {
				if i.flags&net.FlagUp != 0 && i.flags&net.FlagPointToPoint == 0 && i.flags&net.FlagBroadcast != 0 {
					links = append(links, i)
				}
			}
			return meshLocalAddresses(links, a.meshNode().meshPrefixes())
		}
		opts.Front = func() bool { return a.config().Front }
		a.desktop = &desktopManager{options: opts, host: transport.NewHost(opts), config: a.ConfigPath, endpointAddr: desktopLocalAddr, migrate: migrateDesktop}
	})
	return a.desktop
}

func defaultDesktopBinary(platform string) string {
	switch platform {
	case "windows":
		return `C:\Program Files\OpenBear\Desktop\OpenBear-Desktop.exe`
	case "darwin":
		return `/Applications/OpenBear Desktop.app/Contents/Helpers/openbear-desktop`
	case "linux":
		return `/usr/local/bin/openbear-desktop`
	default:
		return ""
	}
}

func (m *desktopManager) binaryPath() string {
	if m.installedBin != "" {
		return m.installedBin
	}
	return defaultDesktopBinary(runtime.GOOS)
}

func desktopGreeting(address string) bool {
	_, ok := probeDesktopEndpoint(address)
	return ok
}

// probeDesktopEndpoint dials 127.0.0.1:19489, verifies OBDesk/1\n, and queries {"t":"status"}
// without consuming a desktop session slot.
func probeDesktopEndpoint(address string) (map[string]any, bool) {
	deadline := time.Now().Add(2500 * time.Millisecond)
	dialer := net.Dialer{Deadline: deadline}
	conn, err := dialer.Dial("tcp4", address)
	if err != nil {
		return nil, false
	}
	defer conn.Close()
	_ = conn.SetDeadline(deadline)
	var banner [len(desktopPreface)]byte
	if _, err := io.ReadFull(conn, banner[:]); err != nil || string(banner[:]) != desktopPreface {
		return nil, false
	}
	payload := []byte(`{"t":"status"}`)
	var hdr [5]byte
	hdr[0] = 1
	binary.BigEndian.PutUint32(hdr[1:], uint32(len(payload)))
	if _, err := conn.Write(append(hdr[:], payload...)); err != nil {
		return desktopNoStatus(), true
	}
	if _, err := io.ReadFull(conn, hdr[:]); err != nil {
		return desktopNoStatus(), true
	}
	n := binary.BigEndian.Uint32(hdr[1:])
	if hdr[0] != 1 || n == 0 || n > 16384 {
		return desktopNoStatus(), true
	}
	body := make([]byte, n)
	if _, err := io.ReadFull(conn, body); err != nil {
		return desktopNoStatus(), true
	}
	var raw map[string]any
	if json.Unmarshal(body, &raw) != nil {
		return desktopNoStatus(), true
	}
	return normalizeDesktopStatus(raw), true
}

func desktopNoStatus() map[string]any {
	return map[string]any{"state": "error", "installed": true, "running": true, "reason": "status_unavailable", "detail": "桌面服务未能返回有效状态"}
}

func normalizeDesktopStatus(raw map[string]any) map[string]any {
	out := map[string]any{}
	state, _ := raw["state"].(string)
	if state == "" || state == "ready" && (raw["ready"] == false || raw["installed"] == false || raw["running"] == false) {
		return desktopNoStatus()
	}
	out["state"] = state
	for _, k := range []string{"installed", "running", "busy"} {
		if v, ok := raw[k].(bool); ok {
			out[k] = v
		}
	}
	for _, k := range []string{"version", "reason", "detail"} {
		if v, ok := raw[k].(string); ok && v != "" {
			out[k] = v
		}
	}
	if p, ok := raw["progress"].(float64); ok && p >= 0 && p <= 100 {
		out["progress"] = int(p)
	} else if p, ok := raw["progress"].(int); ok && p >= 0 && p <= 100 {
		out["progress"] = p
	}
	if perms, ok := raw["permissions"].(map[string]any); ok && len(perms) > 0 {
		clean := map[string]bool{}
		for _, pk := range []string{"screen", "control", "unlocked"} {
			if bv, ok := perms[pk].(bool); ok {
				clean[pk] = bv
			}
		}
		if len(clean) > 0 {
			out["permissions"] = clean
		}
	}
	return out
}

// Keep the old worker usable until the built-in replacement passes its preflight.
// Only the standard node owns a machine-wide installation.
func (m *desktopManager) probe(ctx context.Context) (map[string]any, bool) {
	bin := m.binaryPath()
	_, err := os.Stat(bin)
	installed := err == nil && filepath.Clean(m.config) == filepath.Clean(DefaultConfigPath)
	var old map[string]any
	if installed {
		if st, ok := probeDesktopEndpoint(m.endpointAddr); ok {
			old = st
			if old["busy"] != false || old["reason"] == "status_unavailable" {
				return old, true
			}
		}
	}
	st := m.options.Status(ctx)
	st.Installed, st.Running, st.Version = true, true, Version
	result := normalizeDesktopStatus(st.Envelope())
	if installed {
		if !st.Ready || st.State != "ready" || (old != nil && old["state"] == "ready" && st.Permissions != nil && !st.Permissions["control"]) {
			if old != nil && old["state"] == "ready" {
				if st.State == "missing_permissions" {
					old["reason"] = "migration_permissions"
					old["detail"] = "当前仍使用旧桌面。" + st.Detail
				}
				return old, true
			}
			return result, false
		}
		if err := m.migrate(ctx, filepath.Join(filepath.Dir(m.config), "desktop.json")); err != nil {
			if old != nil {
				if live, ok := probeDesktopEndpoint(m.endpointAddr); ok {
					return live, true
				}
			}
			result["detail"] = "原生桌面可用，旧服务尚未迁移：" + err.Error()
		}
	}
	return result, false
}

func (m *desktopManager) refresh() map[string]any {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	st, legacy := m.probe(ctx)
	if !legacy && st["state"] == "ready" && m.options.LAN != nil {
		st["lan"] = m.options.LAN()
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	close(m.refreshed)
	m.lastProbe, m.lastStatus, m.legacy, m.checking = time.Now(), maps.Clone(st), legacy, false
	return st
}

func (m *desktopManager) reportStatus(force bool) map[string]any {
	m.mu.Lock()
	current := maps.Clone(m.lastStatus)
	if current == nil {
		current = map[string]any{"state": "unavailable", "installed": false, "running": true, "detail": "正在检测图形桌面"}
	}
	if m.connections > 0 || m.host.Busy() {
		current["busy"] = true
		m.mu.Unlock()
		return current
	}
	if m.checking && force {
		ready := m.refreshed
		m.mu.Unlock()
		select {
		case <-ready:
			m.mu.Lock()
			latest := maps.Clone(m.lastStatus)
			m.mu.Unlock()
			return latest
		case <-time.After(9 * time.Second):
			return current
		}
	}
	if m.checking || (!force && time.Since(m.lastProbe) < 30*time.Second) {
		m.mu.Unlock()
		return current
	}
	m.checking = true
	m.refreshed = make(chan struct{})
	m.mu.Unlock()
	if !force {
		go m.refresh()
		return current
	}
	return m.refresh()
}

type desktopConsole struct {
	tcpConsole
	release func()
}

func (c desktopConsole) Wait() { c.release() }

// Reserve only a bounded turn, before choosing the login: a queued action
// must still pass the original session pin after the wait.
func (m *desktopManager) waitInput(ctx context.Context, pointer bool, interrupt context.CancelFunc) (func(), bool, error) {
	wait, cancel := context.WithTimeout(ctx, 1200*time.Millisecond)
	defer cancel()
	release, err := m.host.WaitInput(wait, pointer, interrupt)
	if errors.Is(err, context.DeadlineExceeded) {
		return nil, false, obdInputBusy
	}
	if err != nil {
		return nil, false, err
	}
	m.mu.Lock()
	standalone := m.legacy && (m.connections != 0 || m.lastStatus["busy"] == true)
	m.mu.Unlock()
	return release, standalone, nil
}

func (m *desktopManager) connect(ctx context.Context) (console, error) {
	m.mu.Lock()
	if m.checking {
		ready := m.refreshed
		m.mu.Unlock()
		select {
		case <-ready:
		case <-ctx.Done():
			return nil, ctx.Err()
		}
		return m.connect(ctx)
	}
	legacy := m.legacy
	m.connections++
	m.mu.Unlock()
	release := sync.OnceFunc(func() { m.mu.Lock(); m.connections--; m.mu.Unlock() })
	var conn net.Conn
	var err error
	if legacy {
		conn, err = (&net.Dialer{Timeout: 2 * time.Second}).DialContext(ctx, "tcp4", m.endpointAddr)
	} else {
		conn, err = m.host.Connect(ctx)
	}
	if err != nil {
		release()
		return nil, err
	}
	return desktopConsole{tcpConsole{conn}, release}, nil
}

func (a *Agent) desktopCall(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	switch method {
	case "desktop.status":
		return map[string]any{"status": a.desktopMgr().reportStatus(true)}, nil
	case "desktop.guide":
		m := a.desktopMgr()
		st := m.reportStatus(true)
		result := map[string]any{"status": st, "sent": false}
		if m.options.PermissionGuide == nil || st["state"] != "missing_permissions" || st["busy"] == true {
			return result, nil
		}
		m.mu.Lock()
		defer m.mu.Unlock()
		if m.connections != 0 || m.legacy || m.host.Busy() || ctx.Err() != nil {
			return result, nil
		}
		sent, err := m.options.PermissionGuide(ctx)
		result["sent"] = sent
		return result, err
	default:
		return nil, errors.New("unsupported_method")
	}
}

func (m *desktopManager) cleanupForNode(ctx context.Context, configPath string) error {
	if filepath.Clean(configPath) != filepath.Clean(DefaultConfigPath) {
		return nil
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.checking || m.connections > 0 || m.host != nil && m.host.Busy() {
		return errors.New("desktop_busy")
	}
	bin := m.binaryPath()
	if _, err := os.Stat(bin); !errors.Is(err, os.ErrNotExist) {
		if err != nil {
			return err
		}
		if old, ok := probeDesktopEndpoint(m.endpointAddr); ok && old["busy"] != false {
			return errors.New("desktop_busy")
		}
		if m.uninstallHook != nil {
			err = m.uninstallHook(ctx)
		} else {
			err = removeLegacyDesktop(ctx, bin)
		}
		if err != nil {
			return err
		}
		if _, err = os.Stat(bin); !errors.Is(err, os.ErrNotExist) {
			return errors.New("desktop_uninstall_failed")
		}
	}
	return cleanupBuiltin(ctx, filepath.Join(filepath.Dir(configPath), "desktop.json"))
}
