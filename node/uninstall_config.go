package node

import (
	"encoding/json"
	"io"
	"os"
	"path/filepath"
)

// A failed OBd install can leave both files in the default service directory.
// Preserve the retry seed unless this is an explicit uninstall of its own node.
func removeNodeConfig(configPath, installedPath string) error {
	if configPath == installedPath {
		marker := filepath.Join(filepath.Dir(configPath), ".obd-pending")
		if pending, ok := uninstallPairConfig(marker); ok && pending.NodeID == "obd-pending" {
			active, found := uninstallPairConfig(configPath)
			if found && active.NodeID != pending.NodeID && active.PrivateKey == pending.PrivateKey &&
				active.ControllerKey == pending.ControllerKey && active.URL == pending.URL {
				if err := os.Remove(marker); err != nil && !os.IsNotExist(err) {
					return err // keep the identity for a retry
				}
			}
		}
	}
	return os.Remove(configPath)
}

func uninstallPairConfig(path string) (Config, bool) {
	info, err := os.Lstat(path)
	if err != nil || !info.Mode().IsRegular() || info.Size() > 65536 {
		return Config{}, false
	}
	f, err := os.Open(path)
	if err != nil {
		return Config{}, false
	}
	defer f.Close()
	if current, err := f.Stat(); err != nil || !os.SameFile(info, current) {
		return Config{}, false
	}
	d := json.NewDecoder(io.LimitReader(f, 65537))
	config, err := decodeConfig(d)
	return config, err == nil && d.Decode(new(any)) == io.EOF
}
