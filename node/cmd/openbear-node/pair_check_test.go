package main

import (
	"bytes"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"openbear/node"
)

func TestPairCheckOnlySignsPinnedNodeIdentity(t *testing.T) {
	pub, key, _ := ed25519.GenerateKey(rand.Reader)
	controller, _, _ := ed25519.GenerateKey(rand.Reader)
	config := node.Config{URL: "https://controller.invalid", NodeID: "old-alias", PrivateKey: base64.StdEncoding.EncodeToString(key.Seed()),
		ControllerKey: base64.StdEncoding.EncodeToString(controller)}
	file := filepath.Join(t.TempDir(), "config.json")
	original, _ := json.Marshal(config)
	if err := os.WriteFile(file, original, 0600); err != nil {
		t.Fatal(err)
	}
	sum := sha256.Sum256(controller)
	fingerprint, challenge := hex.EncodeToString(sum[:]), strings.Repeat("a", 64)
	args := []string{"--config", file, "--challenge", challenge, "--fingerprint", fingerprint}
	var out bytes.Buffer
	if err := pairCheck(args, &out); err != nil {
		t.Fatal(err)
	}
	var proof map[string]string
	if err := json.Unmarshal(out.Bytes(), &proof); err != nil || len(proof) != 2 || proof["nodeId"] != config.NodeID {
		t.Fatal("expected id and proof only")
	}
	sig, _ := base64.StdEncoding.DecodeString(proof["signature"])
	if !ed25519.Verify(pub, []byte("openbear-obd-v1/node\n"+challenge+"\n"+fingerprint+"\nold-alias"), sig) {
		t.Fatal("invalid identity proof")
	}
	out.Reset()
	args[5] = strings.Repeat("0", 64)
	if err := pairCheck(args, &out); err != nil || out.String() != "{\"error\":\"other_controller\"}\n" {
		t.Fatal("other controller must not receive a proof")
	}
	if got, err := os.ReadFile(file); err != nil || !bytes.Equal(got, original) {
		t.Fatal("inspection changed the config")
	}
}
