package main

import (
	"log"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestRotatingLogRotatesAndBoundsSize(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "node.log")
	r, err := openRotatingLog(path, 64)
	if err != nil {
		t.Fatal(err)
	}
	defer r.Close()

	line := strings.Repeat("a", 39) + "\n" // 40 bytes
	if _, err := r.Write([]byte(line)); err != nil {
		t.Fatal(err)
	}
	// Second 40-byte write exceeds 64-byte limit and triggers rotation.
	line2 := strings.Repeat("b", 39) + "\n"
	if _, err := r.Write([]byte(line2)); err != nil {
		t.Fatal(err)
	}
	if err := r.Close(); err != nil {
		t.Fatal(err)
	}
	cur, err := os.ReadFile(path)
	if err != nil || string(cur) != line2 {
		t.Fatalf("current=%q err=%v, want %q", string(cur), err, line2)
	}
	bak, err := os.ReadFile(path + ".1")
	if err != nil || string(bak) != line {
		t.Fatalf("backup=%q err=%v, want %q", string(bak), err, line)
	}
}

func TestAttachNodeLogCapturesBothAgentAndDefaultLog(t *testing.T) {
	dir := t.TempDir()
	cfg := filepath.Join(dir, "config.json")
	logger := log.New(os.Stderr, "", log.LstdFlags)
	closeLog := attachNodeLog(cfg, logger, false)
	logger.Print("agent-line")
	log.Print("desktop: session over relay ended after 5s: controller link: EOF")
	closeLog()

	raw, err := os.ReadFile(filepath.Join(dir, "node.log"))
	if err != nil {
		t.Fatal(err)
	}
	text := string(raw)
	if !strings.Contains(text, "agent-line") || !strings.Contains(text, "desktop: session over relay ended") {
		t.Fatalf("node.log missing expected entries:\n%s", text)
	}
}
