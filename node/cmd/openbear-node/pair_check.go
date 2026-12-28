package main

import (
	"crypto/ed25519"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"flag"
	"io"
	"os"
	"regexp"

	"openbear/node"
)

// Read-only: no enrollment, network, SecureConfig (which can rewrite files) or
// generic signing. An installed node never prints either key, only an OBd
// challenge proof. A new, not-yet-enrolled key also supplies its public half
// over the installer's private pipe, just as enroll would send to the owner.
func pairCheck(args []string, out io.Writer) error {
	fs := flag.NewFlagSet("pair-check", flag.ContinueOnError)
	config := fs.String("config", node.DefaultConfigPath, "config to check")
	pending := fs.String("pending", "", "OBd staging config, only during first install")
	origin := fs.String("origin", "", "expected staging origin")
	challenge := fs.String("challenge", "", "OBd challenge")
	fingerprint := fs.String("fingerprint", "", "controller fingerprint")
	hex32 := regexp.MustCompile(`^[a-f0-9]{64}$`)
	invalid := errors.New("invalid local node identity")
	if fs.Parse(args) != nil || fs.NArg() != 0 || !hex32.MatchString(*challenge) || !hex32.MatchString(*fingerprint) {
		return invalid
	}
	load := func(path string) (node.Config, error) {
		info, err := os.Lstat(path)
		if err != nil || !info.Mode().IsRegular() || info.Size() > 65536 {
			return node.Config{}, invalid
		}
		return node.LoadConfig(path)
	}
	c, err := load(*config)
	if err != nil || !regexp.MustCompile(`^[A-Za-z0-9_-]{1,128}$`).MatchString(c.NodeID) {
		return invalid
	}
	controller, _ := c.Controller()
	sum := sha256.Sum256(controller)
	if hex.EncodeToString(sum[:]) != *fingerprint {
		return json.NewEncoder(out).Encode(map[string]string{"error": "other_controller"})
	}
	fresh := *pending != "" && *pending == *config
	if fresh != (c.NodeID == "obd-pending") {
		return invalid
	}
	if *pending != "" {
		saved, err := load(*pending)
		if err != nil || saved.NodeID != "obd-pending" || saved.PrivateKey != c.PrivateKey ||
			saved.ControllerKey != c.ControllerKey || saved.URL != *origin || c.URL != *origin {
			return invalid
		}
	}
	key, _ := c.Key()
	message := "openbear-obd-v1/node\n" + *challenge + "\n" + *fingerprint + "\n" + c.NodeID
	proof := map[string]any{"nodeId": c.NodeID, "signature": base64.StdEncoding.EncodeToString(ed25519.Sign(key, []byte(message)))}
	if fresh {
		proof["publicKey"] = base64.StdEncoding.EncodeToString(key.Public().(ed25519.PublicKey))
		proof["info"] = node.NewCollector().Info()
		proof["version"], proof["protocol"], proof["protocolMin"] = node.Version, node.ProtocolVersion, node.ProtocolMin
	}
	return json.NewEncoder(out).Encode(proof)
}
