package windesk

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
)

type sasBackup struct {
	Existed bool   `json:"existed"`
	Value   uint32 `json:"value"`
}

func readSASBackup(dir string) (sasBackup, error) {
	raw, err := os.ReadFile(filepath.Join(dir, "sas_backup.json"))
	if err != nil {
		return sasBackup{}, err
	}
	var b struct {
		Existed *bool
		Value   *uint32
	}
	if err := json.Unmarshal(raw, &b); err != nil || b.Existed == nil || b.Value == nil {
		return sasBackup{}, errors.New("原系统设置备份损坏")
	}
	return sasBackup{*b.Existed, *b.Value}, nil
}

func restoreSASBackup(dir string, apply func(sasBackup) error) error {
	b, err := readSASBackup(dir)
	if err != nil {
		return err
	}
	return apply(b)
}
