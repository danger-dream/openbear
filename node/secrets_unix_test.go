//go:build unix

package node

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestExecGivesSecretsToTheCommandAndMasksThem(t *testing.T) {
	raw, _ := json.Marshal(map[string]any{"command": `printf '%s\n' "$OB_SECRET"; printf '%s' "$OB_SECRET" | rev; echo; echo "$OB_SECRET" >&2`,
		"env": map[string]string{"OB_SECRET": "s3cr3t-value"}})
	r, err := Exec(context.Background(), raw)
	if err != nil {
		t.Fatal(err)
	}
	if r.Stdout != "[凭据:OB_SECRET]\neulav-t3rc3s\n" || r.Stderr != "[凭据:OB_SECRET]\n" {
		t.Fatalf("stdout %q stderr %q", r.Stdout, r.Stderr)
	}
	bad, _ := json.Marshal(map[string]any{"command": "true", "env": map[string]string{"1BAD": "x"}})
	if _, err := Exec(context.Background(), bad); err == nil || err.Error() != "invalid_params" {
		t.Fatalf("a bad name must be refused: %v", err)
	}
}

func TestJobGetsSecretsWithoutWritingThemToDisk(t *testing.T) {
	s := testStore(t)
	job := jobCall(t, s, "job.start", map[string]any{"command": `echo "token=$OB_SECRET"; echo end`, "env": map[string]string{"OB_SECRET": "s3cr3t-value"}})
	id := job["id"].(string)
	r := waitJob(t, s, id)
	if log := r["log"].(map[string]any); log["data"] != "token=[凭据:OB_SECRET]\nend\n" {
		t.Fatalf("log: %v", log)
	}
	filepath.WalkDir(filepath.Join(s.dir, id), func(path string, d os.DirEntry, err error) error {
		if err == nil && !d.IsDir() {
			if b, _ := os.ReadFile(path); strings.Contains(string(b), "s3cr3t-value") {
				t.Errorf("%s holds the secret value", filepath.Base(path))
			}
		}
		return nil
	})
	spec, _ := os.ReadFile(filepath.Join(s.dir, id, "job.json"))
	if !strings.Contains(string(spec), `"secrets":["OB_SECRET"]`) {
		t.Fatalf("job.json: %s", spec)
	}
}
