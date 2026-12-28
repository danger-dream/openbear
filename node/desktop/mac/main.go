//go:build darwin || linux

package macdesk

import (
	"archive/zip"
	"bytes"
	"context"
	"crypto/sha256"
	_ "embed"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"time"

	"openbear/node/desktop/transport"
)

//go:embed assets/display.zip
var bundle []byte

const (
	resourceDir = "/Library/Application Support/OpenBear Node"
	// macOS privacy services may keep the bundle ID cached by path across an upgrade.
	oldMacAppPath  = resourceDir + "/OpenBear Desktop.app"
	displayDir     = resourceDir + "/Display"
	macAppPath     = displayDir + "/OpenBear Desktop.app"
	macAppExecPath = macAppPath + "/Contents/MacOS/OpenBearDesktop"
	macSockPath    = "/var/run/openbear-node-display.sock"
	macAgentLabel  = "de.openbear.node.display"
	macAgentPlist  = "/Library/LaunchAgents/" + macAgentLabel + ".plist"
)

type macPermCheck struct {
	Screen   bool  `json:"screen"`
	Control  bool  `json:"control"`
	Unlocked bool  `json:"unlocked"`
	Guide    *bool `json:"guide,omitempty"`
	PID      int   `json:"pid,omitempty"`
	At       int64 `json:"at,omitempty"`
}

func agentPlistContent() string {
	return fmt.Sprintf(`<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>%s</string>
  <key>LimitLoadToSessionType</key>
  <array>
    <string>Aqua</string>
    <string>LoginWindow</string>
  </array>
  <key>ProgramArguments</key>
  <array>
    <string>%s</string>
    <string>--agent</string>
    <string>%s</string>
  </array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ProcessType</key><string>Interactive</string>
</dict>
</plist>
`, macAgentLabel, macAppExecPath, macSockPath)
}

func consoleUID() string {
	stat, err := os.Stat("/dev/console")
	if err != nil {
		return ""
	}
	uid := stat.Sys().(*syscall.Stat_t).Uid
	if uid == 0 {
		return ""
	}
	return fmt.Sprint(uid)
}

func readAgentHealthFile(path string, now time.Time) (macPermCheck, bool) {
	info, err := os.Lstat(path)
	if err != nil || !info.Mode().IsRegular() || info.Size() > 4096 {
		return macPermCheck{}, false
	}
	raw, err := os.ReadFile(path)
	if err != nil || len(raw) == 0 {
		return macPermCheck{}, false
	}
	var p macPermCheck
	if json.Unmarshal(raw, &p) != nil {
		return macPermCheck{}, false
	}
	if p.At <= 0 || p.At > now.Unix()+1 || now.Unix()-p.At > 15 {
		return macPermCheck{}, false
	}
	if p.PID > 0 && syscall.Kill(p.PID, 0) != nil {
		return macPermCheck{}, false
	}
	return p, true
}

func unpack(dst string) error {
	r, err := zip.NewReader(bytes.NewReader(bundle), int64(len(bundle)))
	if err != nil {
		return err
	}
	for _, item := range r.File {
		name := filepath.FromSlash(item.Name)
		if !filepath.IsLocal(name) || !strings.HasPrefix(item.Name, "Contents/") {
			return errors.New("无效的桌面资源路径")
		}
		if item.FileInfo().IsDir() {
			continue
		}
		if !item.Mode().IsRegular() || item.UncompressedSize64 > 8<<20 {
			return errors.New("无效的桌面资源")
		}
		path := filepath.Join(dst, name)
		if err := os.MkdirAll(filepath.Dir(path), 0755); err != nil {
			return err
		}
		reader, err := item.Open()
		if err != nil {
			return err
		}
		raw, err := io.ReadAll(reader)
		reader.Close()
		if err != nil {
			return err
		}
		mode := os.FileMode(0644)
		if item.Name == "Contents/MacOS/OpenBearDesktop" {
			mode = 0755
		}
		if err = os.WriteFile(path, raw, mode); err != nil {
			return err
		}
	}
	return nil
}

func userDomain() string {
	if uid := consoleUID(); uid != "" {
		return "gui/" + uid
	}
	return ""
}

func bootout(domain, label string) error {
	if domain == "" {
		return nil
	}
	target := domain + "/" + label
	if exec.Command("/bin/launchctl", "print", target).Run() != nil {
		return nil
	}
	return exec.Command("/bin/launchctl", "bootout", target).Run()
}
func bootstrap(domain, path string) error {
	// With no logged-in user, launchd reads the LaunchAgent on the next login.
	if domain == "" {
		return nil
	}
	return exec.Command("/bin/launchctl", "bootstrap", domain, path).Run()
}

func managesOldDisplay(plist []byte) bool {
	return bytes.Contains(plist, []byte("<string>"+macAgentLabel+"</string>")) &&
		bytes.Contains(plist, []byte("<string>"+oldMacAppPath+"/Contents/MacOS/OpenBearDesktop</string>"))
}

func prepare(ctx context.Context) error {
	if err := os.MkdirAll(displayDir, 0755); err != nil {
		return err
	}
	stamp := resourceDir + "/display.sha256"
	sum := fmt.Sprintf("%x", sha256.Sum256(bundle))
	current, _ := os.ReadFile(stamp)
	plist, _ := os.ReadFile(macAgentPlist)
	verify := func(path string) error {
		return exec.CommandContext(ctx, "/usr/bin/codesign", "--verify", "--strict", "--deep", path).Run()
	}
	domain := userDomain()
	if string(current) == sum && string(plist) == agentPlistContent() && verify(macAppPath) == nil {
		if exec.CommandContext(ctx, "/bin/launchctl", "print", domain+"/"+macAgentLabel).Run() == nil {
			return nil
		}
		return bootstrap(domain, macAgentPlist)
	}
	files := []transport.Replacement{
		{Path: macAppPath, Write: func(dst string) error {
			if err := unpack(dst); err != nil {
				return err
			}
			return verify(dst)
		}},
		{Path: macAgentPlist, Write: func(dst string) error { return os.WriteFile(dst, []byte(agentPlistContent()), 0644) }},
		{Path: stamp, Write: func(dst string) error { return os.WriteFile(dst, []byte(sum), 0600) }},
	}
	if managesOldDisplay(plist) {
		files = append(files, transport.Replacement{Path: oldMacAppPath})
	}
	return transport.ReplaceService(files, func() error { return bootout(domain, macAgentLabel) }, func() error { return bootstrap(domain, macAgentPlist) }, func() error {
		if len(plist) > 0 {
			return bootstrap(domain, macAgentPlist)
		}
		return nil
	})
}

func Cleanup() error {
	plist, _ := os.ReadFile(macAgentPlist)
	if err := bootout(userDomain(), macAgentLabel); err != nil {
		return err
	}
	for _, p := range []string{macAgentPlist, macSockPath, resourceDir + "/display.sha256"} {
		if err := os.Remove(p); err != nil && !os.IsNotExist(err) {
			return err
		}
	}
	if err := os.RemoveAll(macAppPath); err != nil {
		return err
	}
	if managesOldDisplay(plist) {
		if err := os.RemoveAll(oldMacAppPath); err != nil {
			return err
		}
	}
	_ = os.Remove(displayDir)
	_ = os.Remove(resourceDir)
	return nil
}

func status(perm macPermCheck, valid, connected bool) transport.StatusReport {
	st := transport.StatusReport{State: "ready", Ready: true, Running: true, Installed: true, Platform: "darwin", Version: transport.Version}
	if !valid || !connected {
		st.State = "unavailable"
		st.Ready = false
		st.Detail = "正在等待图形登录会话"
		return st
	}
	st.Permissions = map[string]bool{"screen": perm.Screen, "control": perm.Control, "unlocked": perm.Unlocked}
	if !perm.Screen {
		st.State = "missing_permissions"
		st.Reason = "missing_screen_recording"
		st.Ready = false
		st.Detail = "请在系统设置的「隐私与安全性 → 屏幕与系统音频录制」中允许 " + macAppPath
	} else if !perm.Control {
		st.State = "missing_permissions"
		st.Reason = "missing_accessibility"
		st.Detail = "当前仅可查看。请在系统设置的「隐私与安全性 → 辅助功能」中允许 " + macAppPath + " 以启用控制。"
	}
	return st
}

// The health file is user-writable. Only signal the fixed LaunchAgent in the
// console session, never a PID supplied by that file.
func showGuide(ctx context.Context, uid string, p macPermCheck, signal func(context.Context, string) error) (bool, error) {
	if uid == "" || uid == "0" || p.Guide == nil || !p.Unlocked || (p.Screen && p.Control) {
		return false, nil
	}
	if err := signal(ctx, "gui/"+uid+"/"+macAgentLabel); err != nil {
		return false, err
	}
	return true, nil
}

func Options(config string, validAgent func(net.Conn) bool) transport.ServeOptions {
	var mu sync.Mutex
	var hub *transport.SocketHub
	var prepared bool
	ensure := func(ctx context.Context) (*transport.SocketHub, error) {
		mu.Lock()
		defer mu.Unlock()
		if config != "/etc/openbear-node/desktop.json" || os.Geteuid() != 0 {
			return nil, errors.New("需要由系统节点管理桌面会话")
		}
		if hub == nil {
			version, err := exec.CommandContext(ctx, "/usr/bin/sw_vers", "-productVersion").Output()
			var major int
			fmt.Sscanf(string(version), "%d", &major)
			if err != nil || major < 14 {
				return nil, errors.New("原生桌面需要 macOS 14 或更高版本")
			}
			hub, err = transport.NewSocketHub(macSockPath, 0666, validAgent)
			if err != nil {
				return nil, err
			}
		}
		if !prepared || !hub.Connected() {
			if err := prepare(ctx); err != nil {
				return nil, err
			}
			prepared = true
		}
		return hub, nil
	}
	name, _ := os.Hostname()
	return transport.ServeOptions{
		Status: func(ctx context.Context) transport.StatusReport {
			h, err := ensure(ctx)
			if err != nil {
				return transport.StatusReport{State: "error", Detail: err.Error()}
			}
			uid := consoleUID()
			if uid == "" {
				uid = "0"
			}
			p, ok := readAgentHealthFile("/var/tmp/openbear-node-display."+uid+".json", time.Now())
			return status(p, ok, h.Connected())
		},
		PermissionGuide: func(ctx context.Context) (bool, error) {
			h, err := ensure(ctx)
			if err != nil {
				return false, err
			}
			uid := consoleUID()
			if uid == "" || !h.Connected() {
				return false, nil
			}
			p, ok := readAgentHealthFile("/var/tmp/openbear-node-display."+uid+".json", time.Now())
			if !ok {
				return false, nil
			}
			return showGuide(ctx, uid, p, func(ctx context.Context, target string) error {
				return exec.CommandContext(ctx, "/bin/launchctl", "kill", "SIGUSR1", target).Run()
			})
		},
		Capabilities: func() transport.Envelope { return transport.Envelope{"name": name, "version": transport.Version} },
		OpenSession: func(ctx context.Context, want bool) (*transport.WorkerSession, bool, error) {
			h, err := ensure(ctx)
			if err != nil {
				return nil, false, err
			}
			worker, err := h.Acquire(ctx)
			return worker, want, err
		},
	}
}

func RetireLegacy(ctx context.Context) error {
	if consoleUID() == "" {
		return errors.New("等待用户登录后迁移桌面")
	}
	const daemon = "de.openbear.desktop.daemon"
	const agent = "de.openbear.desktop.agent"
	const daemonFile = "/Library/LaunchDaemons/" + daemon + ".plist"
	const agentFile = "/Library/LaunchAgents/" + agent + ".plist"
	domain := userDomain()
	running := func(d, l string) bool { return exec.Command("/bin/launchctl", "print", d+"/"+l).Run() == nil }
	wasAgent, wasDaemon := running(domain, agent), running("system", daemon)
	stop := func() error { return errors.Join(bootout(domain, agent), bootout("system", daemon)) }
	restore := func() error {
		var err error
		if wasDaemon && !running("system", daemon) {
			err = bootstrap("system", daemonFile)
		}
		if wasAgent && !running(domain, agent) {
			err = errors.Join(err, bootstrap(domain, agentFile))
		}
		return err
	}
	return transport.ReplaceService([]transport.Replacement{{Path: daemonFile}, {Path: agentFile}, {Path: "/Applications/OpenBear Desktop.app"}}, stop, func() error {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		if !running(domain, macAgentLabel) {
			return errors.New("图形会话尚未就绪")
		}
		return exec.CommandContext(ctx, "/usr/bin/codesign", "--verify", "--strict", macAppPath).Run()
	}, restore)
}
