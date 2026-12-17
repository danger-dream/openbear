//go:build windows

package windesk

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"time"

	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/registry"
	"openbear/node/desktop/transport"
)

const (
	policyRegPath = `SOFTWARE\Microsoft\Windows\CurrentVersion\Policies\System`
	sasRegName    = "SoftwareSASGeneration"
)

func runHidden(name string, args ...string) (string, error) {
	cmd := exec.Command(name, args...)
	cmd.SysProcAttr = &syscall.SysProcAttr{CreationFlags: windows.CREATE_NO_WINDOW}
	out, err := cmd.CombinedOutput()
	return strings.TrimSpace(string(out)), err
}

func restorePolicy(bak sasBackup) error {
	k, err := registry.OpenKey(registry.LOCAL_MACHINE, policyRegPath, registry.SET_VALUE)
	if err != nil {
		if !bak.Existed && errors.Is(err, registry.ErrNotExist) {
			return nil
		}
		return err
	}
	defer k.Close()
	if bak.Existed {
		return k.SetDWordValue(sasRegName, bak.Value)
	}
	if err := k.DeleteValue(sasRegName); !errors.Is(err, registry.ErrNotExist) {
		return err
	}
	return nil
}

// Keep the original policy backup until node removal. A migration must not
// broaden the machine policy or silently enable a new firewall exception.
func RetireLegacy(ctx context.Context, config string) error {
	exe, err := os.Executable()
	if err != nil {
		return err
	}
	if err := exec.CommandContext(ctx, exe, "desktop-worker", "--check").Run(); err != nil {
		return err
	}
	const sc = `C:\Windows\System32\sc.exe`
	const legacy = `C:\Program Files\OpenBear\Desktop\OpenBear-Desktop.exe`
	state, err := runHidden(sc, "query", windowsServiceName)
	running := err == nil && strings.Contains(state, "RUNNING")
	installed := err == nil
	files := []transport.Replacement{{Path: legacy}}
	bak := filepath.Join(dataDirPath, "sas_backup.json")
	if _, err := os.Stat(bak); err == nil {
		if _, err := readSASBackup(dataDirPath); err != nil {
			return err
		}
		raw, err := os.ReadFile(bak)
		if err != nil {
			return err
		}
		files = append(files, transport.Replacement{Path: filepath.Join(filepath.Dir(config), "sas_backup.json"), Write: func(dst string) error { return os.WriteFile(dst, raw, 0600) }}, transport.Replacement{Path: bak})
	} else if !os.IsNotExist(err) {
		return err
	}
	stop := func() error {
		if !running {
			return nil
		}
		_, _ = runHidden(sc, "stop", windowsServiceName)
		for n := 0; n < 24; n++ {
			out, _ := runHidden(sc, "query", windowsServiceName)
			if strings.Contains(out, "STOPPED") {
				return nil
			}
			time.Sleep(150 * time.Millisecond)
		}
		return errors.New("旧桌面服务尚未停止")
	}
	recoverService := func() error {
		if !running {
			return nil
		}
		_, err := runHidden(sc, "start", windowsServiceName)
		return err
	}
	err = transport.ReplaceService(files, stop, func() error {
		if err := exec.CommandContext(ctx, exe, "desktop-worker", "--check").Run(); err != nil {
			return err
		}
		if installed {
			_, err := runHidden(sc, "delete", windowsServiceName)
			return err
		}
		return nil
	}, recoverService)
	if err == nil {
		_, _ = runHidden(`C:\Windows\System32\netsh.exe`, "advfirewall", "firewall", "delete", "rule", "name="+firewallRuleName, "program="+legacy)
		_ = os.Remove(installDirPath)
		_ = os.Remove(dataDirPath)
	}
	return err
}
func Cleanup(config string) error {
	dir := filepath.Dir(config)
	bak := filepath.Join(dir, "sas_backup.json")
	if _, err := os.Stat(bak); os.IsNotExist(err) {
		return nil
	}
	if err := restoreSASBackup(dir, restorePolicy); err != nil {
		return err
	}
	return os.Remove(bak)
}
