package node

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
)

// Only the shared file cleanup, never the host's uninstall/service commands.
func TestUninstallOnlyMatchingOBDPending(t *testing.T) {
	key := func(n byte) string { return base64.StdEncoding.EncodeToString(bytes.Repeat([]byte{n}, 32)) }
	for _, scenario := range []string{"matched", "controller", "seed", "origin", "not-pending", "not-installed", "custom", "malformed", "missing", "symlink"} {
		t.Run(scenario, func(t *testing.T) {
			dir := t.TempDir()
			config, marker := filepath.Join(dir, "config.json"), filepath.Join(dir, ".obd-pending")
			installed := config
			active := Config{URL: "https://fixture.invalid", NodeID: "paired", ControllerKey: key(1), PrivateKey: key(2)}
			pending := active
			pending.NodeID = "obd-pending"
			switch scenario {
			case "controller":
				pending.ControllerKey = key(3)
			case "seed":
				pending.PrivateKey = key(3)
			case "origin":
				pending.URL = "https://other.invalid"
			case "not-pending":
				pending.NodeID = "other"
			case "not-installed":
				active.NodeID = pending.NodeID
			case "custom":
				installed = filepath.Join(dir, "elsewhere", "config.json")
			}
			write := func(path string, value Config) {
				data, err := json.Marshal(value)
				if err != nil {
					t.Fatal(err)
				}
				if scenario == "malformed" && path == marker {
					data = append(data, '!')
				}
				if err = os.WriteFile(path, data, 0600); err != nil {
					t.Fatal(err)
				}
			}
			if scenario != "missing" {
				write(config, active)
			}
			if scenario == "symlink" {
				write(marker+".other", pending)
				if err := os.Symlink(marker+".other", marker); err != nil {
					t.Skip(err)
				}
			} else {
				write(marker, pending)
			}
			if err := removeNodeConfig(config, installed); err != nil && !os.IsNotExist(err) {
				t.Fatal(err)
			}
			if _, err := os.Lstat(config); !os.IsNotExist(err) {
				t.Fatal("active config left behind")
			}
			if _, err := os.Lstat(marker); os.IsNotExist(err) != (scenario == "matched") {
				t.Fatal("wrong pending file cleanup", err)
			}
		})
	}
}
