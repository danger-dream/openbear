package windesk

import (
	"errors"
	"os"
	"path/filepath"
	"testing"
)

func TestDesktopRestoreKeepsOriginalSettingsOnFailure(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "sas_backup.json")
	for _, value := range []string{`{}`, `{`, `{"existed":false}`} {
		if err := os.WriteFile(path, []byte(value), 0600); err != nil {
			t.Fatal(err)
		}
		if err := restoreSASBackup(dir, func(sasBackup) error { t.Fatal("applied incomplete backup"); return nil }); err == nil {
			t.Fatal("bad backup accepted")
		}
	}
	original := `{"existed":true,"value":2}`
	if err := os.WriteFile(path, []byte(original), 0600); err != nil {
		t.Fatal(err)
	}
	denied := errors.New("registry change refused")
	if err := restoreSASBackup(dir, func(sasBackup) error { return denied }); !errors.Is(err, denied) {
		t.Fatal(err)
	}
	if b, err := os.ReadFile(path); err != nil || string(b) != original {
		t.Fatal("lost backup")
	}
	if err := restoreSASBackup(dir, func(b sasBackup) error {
		if !b.Existed || b.Value != 2 {
			t.Fatal(b)
		}
		return nil
	}); err != nil {
		t.Fatal(err)
	}
}
