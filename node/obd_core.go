package node

// desktop.clientCore is a deposit, not installation or activation. Only the
// normal desktop-user worker reads the association and writes the inbox. The
// launcher must verify it again against its own embedded keys at next start.
import (
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"unicode/utf8"
)

const (
	obdCoreMax     = 8 << 20
	obdCoreRPCMax  = 12 << 20 // base64, signed manifest and pipe framing; below maxMessage
	obdManifestMax = 4096     // immutable runtime's manifest and identity limits
	obdMarkerMax   = 16 << 10
	obdCoreMarker  = "client-identity.json"
	obdCoreTarget  = "core-inbox.json"
)

var (
	obdCoreServer      = regexp.MustCompile(`^[A-Za-z0-9_-]{1,128}$`)
	obdCoreInstall     = regexp.MustCompile(`^[0-9a-f]{32}$`)
	obdCoreDigest      = regexp.MustCompile(`^[0-9a-f]{64}$`)
	obdCoreVersion     = regexp.MustCompile(`^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(?:-(dev|beta|rc)\.([1-9][0-9]*))?$`)
	obdUnpaired        = errors.New("client_not_associated")
	obdInvalidCore     = errors.New("client_core_invalid")
	obdRuntimeMismatch = errors.New("client_runtime_mismatch")
	obdNotNewer        = errors.New("client_version_not_newer")
)

// These are the only fields written. Neither the worker session nor any paths,
// keys, commands or channel choices are supplied to the launcher by the RPC.
type obdCoreInbox struct {
	ServerID     string `json:"serverId"`
	EnrolledAtMs int64  `json:"enrolledAtMs"`
	InstallID    string `json:"installId"`
	Manifest     string `json:"manifest"`
	Signature    string `json:"signature"`
	Core         string `json:"core"`
}

type obdCorePrepared struct {
	Prepared bool   `json:"prepared"`
	Version  string `json:"version"`
	SHA256   string `json:"sha256"`
}

type obdCoreManifest struct {
	Version, RuntimeHash, RuntimeVersion, SHA256, KeyID string
	Runtime                                             int64
	Schema, Bytes                                       int
	target                                              obdVersion
}

func (m obdCoreManifest) prepared() obdCorePrepared {
	return obdCorePrepared{Prepared: true, Version: m.Version, SHA256: m.SHA256}
}

// encoding/json's normal struct decoding accepts case aliases and repeated
// keys. Require each exact field once, of its declared type, with no tail.
func obdCoreObject(raw []byte, fields map[string]any) bool {
	if !utf8.Valid(raw) {
		return false
	}
	d := json.NewDecoder(bytes.NewReader(raw))
	if token, err := d.Token(); err != nil || token != json.Delim('{') {
		return false
	}
	for d.More() {
		token, err := d.Token()
		key, ok := token.(string)
		if err != nil || !ok || fields[key] == nil || d.Decode(fields[key]) != nil {
			return false
		}
		delete(fields, key)
	}
	if token, err := d.Token(); err != nil || token != json.Delim('}') || len(fields) != 0 {
		return false
	}
	_, err := d.Token()
	return err == io.EOF
}

func (p *obdCoreInbox) parseRPC(raw []byte, session *string) bool {
	if len(raw) > obdCoreRPCMax || !obdCoreObject(raw, map[string]any{
		"session": session, "serverId": &p.ServerID, "enrolledAtMs": &p.EnrolledAtMs, "installId": &p.InstallID,
		"manifest": &p.Manifest, "signature": &p.Signature, "core": &p.Core,
	}) || *session == "" || len(*session) > 256 {
		return false
	}
	_, ok := p.manifest()
	return ok
}

// Canonical package versions, in app/versioning.py order, not semver order.
type obdVersion []string // major, minor, patch, stage, number

func parseOBDVersion(s string) obdVersion {
	if len(s) > 64 {
		return nil
	}
	v := obdCoreVersion.FindStringSubmatch(s)
	if v == nil {
		return nil
	}
	return v[1:]
}

func (v obdVersion) compare(w obdVersion) int {
	for i, a := range v {
		b := w[i]
		if a == b {
			continue
		}
		if i == 3 {
			rank := map[string]int{"dev": 0, "beta": 1, "rc": 2, "": 3}
			return rank[a] - rank[b]
		}
		// No leading zeros. Length then digits works even beyond uint64.
		if len(a) != len(b) {
			return len(a) - len(b)
		}
		return strings.Compare(a, b)
	}
	return 0
}

func (p *obdCoreInbox) manifest() (obdCoreManifest, bool) {
	var m obdCoreManifest
	ok := obdCoreServer.MatchString(p.ServerID) && p.EnrolledAtMs > 0 && p.EnrolledAtMs < 1<<53 &&
		obdCoreInstall.MatchString(p.InstallID) && len(p.Manifest) <= obdManifestMax &&
		obdCoreObject([]byte(p.Manifest), map[string]any{
			"schema": &m.Schema, "version": &m.Version, "runtime": &m.Runtime, "runtimeHash": &m.RuntimeHash,
			"runtimeVersion": &m.RuntimeVersion, "sha256": &m.SHA256, "bytes": &m.Bytes, "keyId": &m.KeyID,
		}) && m.Schema == 1 && m.Runtime > 0 && m.Runtime < 1<<31 && m.Bytes > 0 && m.Bytes <= obdCoreMax &&
		obdCoreDigest.MatchString(m.RuntimeHash) && obdCoreDigest.MatchString(m.SHA256) && obdCoreDigest.MatchString(m.KeyID) &&
		len(p.Signature) == base64.StdEncoding.EncodedLen(ed25519.SignatureSize) && len(p.Core) == base64.StdEncoding.EncodedLen(m.Bytes)
	if !ok {
		return m, false
	}
	m.target = parseOBDVersion(m.Version)
	baseline := parseOBDVersion(m.RuntimeVersion)
	return m, m.target != nil && baseline != nil && m.target.compare(baseline) >= 0 &&
		(m.target[3] == "dev" || baseline[3] != "dev")
}

func obdCoreBase64(s string, size int) []byte {
	// Strict() alone still ignores CR/LF. Check both lengths, including
	// padding, before using any material as a key, signature or payload.
	if len(s) != base64.StdEncoding.EncodedLen(size) {
		return nil
	}
	b, err := base64.StdEncoding.Strict().DecodeString(s)
	if err != nil || len(b) != size {
		return nil
	}
	return b
}

func obdCoreHash(data []byte) string {
	h := sha256.Sum256(data)
	return hex.EncodeToString(h[:])
}

func (p *obdCoreInbox) verify(marker []byte) (obdCoreManifest, error) {
	m, ok := p.manifest()
	if !ok {
		return m, obdBadRequest
	}
	var id struct {
		ServerID, InstallID, Version, SHA256, RuntimeHash string
		EnrolledAtMs                                      int64
		Runtime                                           int64
		Dev                                               *bool
		Keys                                              []string
	}
	// The paired serverId can differ from the nodeId retained after a
	// takeover. Match the user's verified association, not a machine name.
	if !obdCoreObject(marker, map[string]any{
		"serverId": &id.ServerID, "enrolledAtMs": &id.EnrolledAtMs, "installId": &id.InstallID,
		"version": &id.Version, "sha256": &id.SHA256, "runtime": &id.Runtime, "runtimeHash": &id.RuntimeHash,
		"dev": &id.Dev, "keys": &id.Keys,
	}) || id.ServerID != p.ServerID || id.EnrolledAtMs != p.EnrolledAtMs || id.InstallID != p.InstallID ||
		!obdCoreDigest.MatchString(id.SHA256) || id.Dev == nil || len(id.Keys) < 1 || len(id.Keys) > 2 {
		return m, obdUnpaired
	}
	if id.Runtime != m.Runtime || id.RuntimeHash != m.RuntimeHash {
		return m, obdRuntimeMismatch
	}
	current := parseOBDVersion(id.Version)
	if current == nil {
		return m, obdUnpaired
	}
	// A signed rebuild can repair a fingerprint mismatch at the same
	// version. Never downgrade or re-stage the very same installation.
	if cmp := m.target.compare(current); cmp < 0 || cmp == 0 && id.SHA256 == m.SHA256 {
		return m, obdNotNewer
	}

	// Slots are roles, not a bag of interchangeable keys: releases (including
	// beta/rc) use only key 0; dev requires both local opt-in and key 1.
	pub := obdCoreBase64(id.Keys[0], ed25519.PublicKeySize)
	if pub == nil {
		return m, obdInvalidCore
	}
	var dev []byte
	if len(id.Keys) == 2 {
		dev = obdCoreBase64(id.Keys[1], ed25519.PublicKeySize)
		if dev == nil || bytes.Equal(pub, dev) {
			return m, obdInvalidCore
		}
	}
	if m.target[3] == "dev" {
		if !*id.Dev || dev == nil {
			return m, obdInvalidCore
		}
		pub = dev
	}
	sig := obdCoreBase64(p.Signature, ed25519.SignatureSize)
	if m.KeyID != obdCoreHash(pub) || !ed25519.Verify(pub, []byte(p.Manifest), sig) {
		return m, obdInvalidCore
	}
	if data := obdCoreBase64(p.Core, m.Bytes); data == nil || obdCoreHash(data) != m.SHA256 {
		return m, obdInvalidCore
	}
	return m, nil
}

// os.UserConfigDir maps to XDG_CONFIG_HOME (default ~/.config),
// ~/Library/Application Support or APPDATA in the worker's own environment.
// No service-side lookup, search, directory creation or out-of-profile fallback.
func obdCoreDir(home string) (*os.File, error) {
	config, err := os.UserConfigDir()
	if err != nil || !filepath.IsAbs(home) || filepath.Dir(home) == home || !filepath.IsAbs(config) {
		return nil, obdDenied
	}
	rel, err := filepath.Rel(home, config)
	if err != nil || !filepath.IsLocal(rel) {
		return nil, obdDenied
	}
	return openOBDCoreFile(nil, filepath.Join(config, "OpenBear Desktop"))
}

func readOBDMarker(dir *os.File) ([]byte, error) {
	f, err := openOBDCoreFile(dir, obdCoreMarker)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	b, err := io.ReadAll(io.LimitReader(f, obdMarkerMax+1))
	if err != nil || len(b) > obdMarkerMax {
		return nil, obdDenied
	}
	return b, nil
}

func (p *obdCoreInbox) prepare(ctx context.Context, home string) (*obdCorePrepared, error) {
	dir, err := obdCoreDir(home)
	if err != nil {
		return nil, coreProfileError(err)
	}
	defer dir.Close()
	marker, err := readOBDMarker(dir)
	if err != nil {
		return nil, coreProfileError(err)
	}
	m, err := p.verify(marker)
	if err != nil {
		return nil, err
	}
	if ctx.Err() != nil {
		return nil, obdLost
	}
	stage, err := newOBDCoreStage(dir)
	if err != nil {
		return nil, obdDenied
	}
	defer stage.close()
	if json.NewEncoder(stage.file).Encode(p) != nil || stage.file.Sync() != nil {
		return nil, obdDenied
	}
	// Recheck after the large write: logout, re-pairing or revoking dev
	// during preparation must not publish the stale request.
	if latest, err := readOBDMarker(dir); err != nil || !bytes.Equal(latest, marker) {
		return nil, obdUnpaired
	}
	if prior, err := openOBDCoreFile(dir, obdCoreTarget); err == nil {
		prior.Close()
	} else if !errors.Is(err, os.ErrNotExist) {
		return nil, obdDenied
	}
	if ctx.Err() != nil {
		return nil, obdLost
	}
	if stage.publish(false) != nil {
		return nil, obdDenied
	}
	prepared := m.prepared()
	return &prepared, nil
}

// Never disclose a local path (or an OS error containing one) over RPC.
func coreProfileError(err error) error {
	if errors.Is(err, os.ErrNotExist) {
		return obdUnpaired
	}
	return obdDenied
}
