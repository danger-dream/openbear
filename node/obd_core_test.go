package node

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"testing"
)

// Synthetic keys, opaque bytes and a temporary profile only. These tests do
// not select a real login, start a worker or open any installed application.
type obdCoreFixture struct {
	inbox              obdCoreInbox
	identity, manifest map[string]any
	keys               [2]ed25519.PrivateKey
}

func obdFixtureJSON(t *testing.T, v any) []byte {
	t.Helper()
	b, err := json.Marshal(v)
	if err != nil {
		t.Fatal(err)
	}
	return b
}

func newOBDCoreFixture(t *testing.T) *obdCoreFixture {
	t.Helper()
	f := &obdCoreFixture{}
	var trusted []string
	for i := range f.keys {
		pub, key, err := ed25519.GenerateKey(rand.Reader)
		if err != nil {
			t.Fatal(err)
		}
		trusted = append(trusted, base64.StdEncoding.EncodeToString(pub))
		f.keys[i] = key
	}
	body := []byte{0, 1, 2, 3, 4}
	f.inbox = obdCoreInbox{ServerID: "server-1", EnrolledAtMs: 1730000000001, InstallID: strings.Repeat("ab", 16), Core: base64.StdEncoding.EncodeToString(body)}
	f.identity = map[string]any{"serverId": f.inbox.ServerID, "enrolledAtMs": f.inbox.EnrolledAtMs, "installId": f.inbox.InstallID,
		"version": "1.0.0", "sha256": strings.Repeat("a", 64), "runtime": 1, "runtimeHash": strings.Repeat("b", 64), "dev": false, "keys": trusted}
	f.manifest = map[string]any{"schema": 1, "version": "1.0.1", "runtime": 1, "runtimeHash": f.identity["runtimeHash"], "runtimeVersion": "1.0.0",
		"sha256": fmt.Sprintf("%x", sha256.Sum256(body)), "bytes": len(body)}
	f.sign(t, 0)
	return f
}

func (f *obdCoreFixture) sign(t *testing.T, slot int) {
	t.Helper()
	key := f.keys[slot]
	f.manifest["keyId"] = fmt.Sprintf("%x", sha256.Sum256(key.Public().(ed25519.PublicKey)))
	f.inbox.Manifest = string(obdFixtureJSON(t, f.manifest)) + "\n"
	f.inbox.Signature = base64.StdEncoding.EncodeToString(ed25519.Sign(key, []byte(f.inbox.Manifest)))
}

func TestOBDClientCoreGates(t *testing.T) {
	if !slices.Contains(Features, "client.core") || !slices.Contains(Features, "desktop.user") {
		t.Fatal("missing desktop worker feature")
	}
	a := &Agent{busy: make(chan struct{}, 1)}
	call := envelope{Method: "desktop.clientCore", Params: json.RawMessage(`{}`)}
	check := func(want string) {
		t.Helper()
		if result, next, err := a.dispatch(context.Background(), call); err == nil || err.Error() != want || result != nil || next != nil {
			t.Fatalf("want %s, got %v %v %v", want, result, next, err)
		}
	}
	check("capability_disabled")
	a.Config.Capabilities.Exec = true
	a.busy <- struct{}{}
	check("node_busy")
	<-a.busy
	a.clientCoreBusy.Store(true)
	check("desktop_busy")
	a.clientCoreBusy.Store(false)
	a.desktopAction.Store(true)
	check("invalid_params")
	if a.clientCoreBusy.Load() || !a.desktopAction.Load() {
		t.Fatal("wrong lock released")
	}
	job := obdJob{Method: call.Method, User: obdUser{Username: "", Home: t.TempDir(), Session: "not-a-login"}, Core: &newOBDCoreFixture(t).inbox}
	if _, err := job.perform(context.Background()); !errors.Is(err, obdDenied) {
		t.Fatal("worker accepted an unverified OS identity", err)
	}
}

func TestOBDClientCoreOnlyExactParams(t *testing.T) {
	f := newOBDCoreFixture(t)
	params := string(obdFixtureJSON(t, struct {
		Session string `json:"session"`
		obdCoreInbox
	}{"instance:seat", f.inbox}))
	var p obdCoreInbox
	var session string
	if !p.parseRPC([]byte(params), &session) || session != "instance:seat" || p != f.inbox {
		t.Fatal("valid fixed request did not round-trip")
	}
	bad := []string{`null`, `{}`, `[]`, params + ` {}`, strings.Replace(params, `"session":"instance:seat",`, "", 1),
		strings.Replace(params, `"session"`, `"Session"`, 1), strings.Replace(params, "instance:seat", "", 1),
		strings.Replace(params, "server-1", "../other", 1), strings.Replace(params, f.inbox.InstallID, strings.ToUpper(f.inbox.InstallID), 1),
		strings.Replace(params, "1730000000001", "0", 1), strings.Replace(params, "1730000000001", "1.1", 1),
		strings.Replace(params, "1730000000001", `"1730000000001"`, 1), strings.Replace(params, "1730000000001", "9007199254740992", 1),
		strings.Replace(params, `"core"`, `"co\u0072e":"duplicate","core"`, 1)}
	for _, extra := range []string{"path", "command", "cwd", "env", "timeout", "op", "app", "args", "dev", "keys", "session", "user", "method"} {
		bad = append(bad, params[:len(params)-1]+`,"`+extra+`":null}`)
	}
	for i, raw := range bad {
		if new(obdCoreInbox).parseRPC([]byte(raw), new(string)) {
			t.Errorf("accepted invalid parameter set %d", i)
		}
	}
}

func TestOBDClientCoreChannelAndKeyRoles(t *testing.T) {
	for _, tc := range []struct {
		name, version string
		signer, slots int
		dev, want     bool
	}{
		{"release-only", "1.0.1", 0, 1, false, true},
		{"beta", "1.0.1-beta.2", 0, 2, false, true},
		{"rc", "1.0.1-rc.2", 0, 2, false, true},
		{"dev", "1.0.1-dev.2", 1, 2, true, true},
		{"opted-out", "1.0.1-dev.2", 1, 2, false, false},
		{"missing-dev-key", "1.0.1-dev.2", 1, 1, true, false},
		{"release-not-dev", "1.0.1-dev.2", 0, 1, true, false},
		{"release-not-dev-even-with-both", "1.0.1-dev.2", 0, 2, true, false},
		{"dev-not-release", "1.0.1", 1, 2, true, false},
		{"dev-not-beta", "1.0.1-beta.1", 1, 2, true, false},
		{"same-version-different-build", "1.0.0", 0, 2, false, true},
		{"older", "1.0.0-rc.99", 0, 1, false, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := newOBDCoreFixture(t)
			f.identity["dev"] = tc.dev
			f.identity["keys"] = f.identity["keys"].([]string)[:tc.slots]
			f.manifest["version"], f.manifest["runtimeVersion"] = tc.version, tc.version
			f.sign(t, tc.signer)
			if _, err := f.inbox.verify(obdFixtureJSON(t, f.identity)); (err == nil) != tc.want {
				t.Fatal("wrong channel decision", err)
			}
		})
	}
	var prev obdVersion
	for _, v := range []string{"0.9.9", "0.9.10-dev.1", "0.9.10-dev.11", "0.9.10-beta.1", "0.9.10-rc.1", "0.9.10", "0.10.0-dev.1", "1.0.0", "18446744073709551616.0.0"} {
		key := parseOBDVersion(v)
		if key == nil || prev != nil && key.compare(prev) <= 0 {
			t.Fatalf("wrong project ordering at %q", v)
		}
		prev = key
	}
	for _, v := range []string{"", "1.2", "1.02.0", "1.2.3-dev.0", "1.2.3-beta.01", "v1.2.3", "1.2.3-rc", "1.2.3\n", "1.2.3-alpha.1", strings.Repeat("1", 61) + ".0.0"} {
		if parseOBDVersion(v) != nil {
			t.Errorf("accepted noncanonical version %q", v)
		}
	}
}

func TestOBDClientCoreSameVersionRebuild(t *testing.T) {
	f := newOBDCoreFixture(t)
	f.identity["version"] = f.manifest["version"]
	marker := obdFixtureJSON(t, f.identity)
	if _, err := f.inbox.verify(marker); err != nil {
		t.Fatal("trusted build repair rejected", err)
	}
	bad := f.inbox
	bad.Manifest = strings.TrimSpace(bad.Manifest)
	if _, err := bad.verify(marker); !errors.Is(err, obdInvalidCore) {
		t.Fatal("repair bypassed signature check", err)
	}
	f.identity["sha256"] = f.manifest["sha256"]
	if _, err := f.inbox.verify(obdFixtureJSON(t, f.identity)); !errors.Is(err, obdNotNewer) {
		t.Fatal("identical build was re-staged", err)
	}
	f.identity["version"], f.identity["sha256"] = "1.0.2-dev.1", strings.Repeat("c", 64)
	if _, err := f.inbox.verify(obdFixtureJSON(t, f.identity)); !errors.Is(err, obdNotNewer) {
		t.Fatal("fingerprint change allowed downgrade", err)
	}
}

func TestOBDClientCoreAuthenticatesEverything(t *testing.T) {
	f := newOBDCoreFixture(t)
	keys := f.identity["keys"].([]string)
	for field, wrong := range map[string]any{
		"serverId": "server-2", "enrolledAtMs": f.inbox.EnrolledAtMs + 1, "installId": strings.Repeat("f", 32),
		"runtime": 2, "runtimeHash": strings.Repeat("8", 64), "version": "unknown", "sha256": "bad", "dev": nil, "path": "other",
	} {
		id := maps.Clone(f.identity)
		id[field] = wrong
		if _, err := f.inbox.verify(obdFixtureJSON(t, id)); err == nil {
			t.Errorf("accepted wrong marker.%s", field)
		}
	}
	for _, bad := range [][]string{nil, {}, {"bad"}, {keys[0], ""}, {keys[0], keys[0]}, {keys[0], keys[1], keys[0]}, {keys[1], keys[0]}} {
		f.identity["keys"] = bad
		if _, err := f.inbox.verify(obdFixtureJSON(t, f.identity)); err == nil {
			t.Error("accepted missing, ambiguous or reordered keys")
		}
	}
	f.identity["keys"] = keys
	marker := obdFixtureJSON(t, f.identity)
	for field, wrong := range map[string]any{
		"schema": 2, "runtime": 0, "runtimeHash": strings.Repeat("B", 64), "runtimeVersion": "1.0.2", "version": "1.0.2-dev.0",
		"sha256": strings.Repeat("f", 64), "bytes": 6, "url": "file", "notes": "extra",
	} {
		bad := *f
		bad.manifest = maps.Clone(f.manifest)
		bad.manifest[field] = wrong
		bad.sign(t, 0) // even a valid signature cannot authorize invalid metadata
		if _, err := bad.inbox.verify(marker); err == nil {
			t.Errorf("accepted wrong manifest.%s", field)
		}
	}
	for _, change := range []func(*obdCoreInbox){
		func(p *obdCoreInbox) { p.Manifest = strings.TrimSpace(p.Manifest) },
		func(p *obdCoreInbox) {
			p.Manifest = strings.Replace(p.Manifest, `"schema":1`, `"schema":1,"schema":1`, 1)
			p.Signature = base64.StdEncoding.EncodeToString(ed25519.Sign(f.keys[0], []byte(p.Manifest)))
		},
		func(p *obdCoreInbox) {
			p.Manifest = strings.Replace(p.Manifest, f.manifest["keyId"].(string), strings.Repeat("0", 64), 1)
			p.Signature = base64.StdEncoding.EncodeToString(ed25519.Sign(f.keys[0], []byte(p.Manifest)))
		},
		func(p *obdCoreInbox) {
			p.Signature = base64.StdEncoding.EncodeToString(ed25519.Sign(f.keys[1], []byte(p.Manifest)))
		},
		func(p *obdCoreInbox) { p.Signature += "\n" },
		func(p *obdCoreInbox) { p.Core = "AAECAwU=" },
		func(p *obdCoreInbox) { p.Core = "AAECAwR=" }, // non-zero padding bits
		func(p *obdCoreInbox) { p.Core = p.Core[1:] },
	} {
		p := f.inbox
		change(&p)
		if _, err := p.verify(marker); err == nil {
			t.Error("accepted tampered or noncanonical package")
		}
	}
}

func TestOBDClientCorePipeAndPinnedSession(t *testing.T) {
	home := t.TempDir()
	u := obdUser{Username: "fixture", Home: home, Session: "1001:seat", Kind: "x11", Desktop: filepath.Join(home, "Desktop"), Downloads: filepath.Join(home, "Downloads")}
	// The existing userInfo worker reply still carries its nested user object.
	data := obdFixtureJSON(t, obdReply{User: &u})
	var info obdReply
	if !bytes.Contains(data, []byte(`"user":`)) || json.Unmarshal(data, &info) != nil || info.User == nil || *info.User != u {
		t.Fatal("desktop.userInfo pipe fields did not round-trip")
	}
	value, err := (obdJob{Method: "desktop.userInfo", User: u}).result(info)
	if err != nil || value.(*obdUser).Session != obdInstance+":"+u.Session {
		t.Fatal("wrong service session", err)
	}
	f := newOBDCoreFixture(t)
	job := obdJob{Method: "desktop.clientCore", User: u, Core: &f.inbox}
	for _, stale := range []string{"", u.Session, "previous:" + u.Session, obdInstance + ":other"} {
		job.Params.Session = stale
		if !errors.Is(job.pinSession(), obdChanged) {
			t.Fatal("accepted a stale or unbound login")
		}
	}
	job.Params.Session = value.(*obdUser).Session
	if err := job.pinSession(); err != nil {
		t.Fatal(err)
	}
	worker, err := readOBDJob(bytes.NewReader(obdFixtureJSON(t, job)))
	if err != nil || worker.User != u || worker.Params.Session != u.Session || worker.Core == nil || *worker.Core != f.inbox {
		t.Fatal("worker lost the pinned user or signed payload", err)
	}
	m, err := worker.Core.verify(obdFixtureJSON(t, f.identity))
	if err != nil {
		t.Fatal(err)
	}
	receipt := m.prepared()
	var reply obdReply
	if err := json.Unmarshal(obdFixtureJSON(t, obdReply{Prepared: &receipt}), &reply); err != nil {
		t.Fatal(err)
	}
	got, err := job.result(reply)
	if err != nil || !bytes.Equal(obdFixtureJSON(t, got), obdFixtureJSON(t, receipt)) {
		t.Fatal("worker reply must be unwrapped into the three-field RPC receipt", err)
	}
	reply.Prepared.SHA256 = strings.Repeat("0", 64)
	if _, err := job.result(reply); !errors.Is(err, obdLost) {
		t.Fatal("accepted receipt for another core")
	}
	if _, err := job.result(info); !errors.Is(err, obdLost) {
		t.Fatal("accepted a userInfo response in place of preparation")
	}
	if _, err := job.result(obdReply{Error: home}); !errors.Is(err, obdLost) {
		t.Fatal("worker leaked profile details")
	}
	if _, err := job.result(obdReply{Error: obdUnpaired.Error()}); !errors.Is(err, obdUnpaired) {
		t.Fatal("worker lost a fixed error code")
	}
}

func TestOBDClientCoreSizeAndPipe(t *testing.T) {
	f := newOBDCoreFixture(t)
	oversized := f.inbox
	oversized.Manifest += strings.Repeat(" ", 4097-len(oversized.Manifest))
	if _, ok := oversized.manifest(); ok {
		t.Fatal("accepted a manifest beyond the launcher's limit")
	}
	body := make([]byte, 8<<20)
	f.manifest["bytes"] = len(body)
	f.manifest["sha256"] = fmt.Sprintf("%x", sha256.Sum256(body))
	f.inbox.Core = base64.StdEncoding.EncodeToString(body)
	f.sign(t, 0)
	wire := obdFixtureJSON(t, obdJob{Method: "desktop.clientCore", Core: &f.inbox})
	if len(wire) >= maxMessage || len(wire) > obdCoreRPCMax {
		t.Fatal("8 MiB core does not fit transport")
	}
	job, err := readOBDJob(bytes.NewReader(wire))
	if err != nil || job.Core == nil {
		t.Fatal("worker pipe truncated a valid core", err)
	}
	if _, err := job.Core.verify(obdFixtureJSON(t, f.identity)); err != nil {
		t.Fatal(err)
	}
	for _, size := range []int{0, len(body) + 1} {
		f.manifest["bytes"] = size
		f.sign(t, 0)
		if _, ok := f.inbox.manifest(); ok {
			t.Fatal("accepted out-of-range size", size)
		}
	}
	// Same encoded length as 8 MiB, but one extra decoded byte.
	job.Core.Core = strings.TrimSuffix(job.Core.Core, "=") + "A"
	if _, err := job.Core.verify(obdFixtureJSON(t, f.identity)); err == nil {
		t.Fatal("accepted extra byte")
	}
	old := `{"Method":"desktop.userInfo","Params":{"command":"` + strings.Repeat("a", 2<<20) + `"}}`
	if _, err := readOBDJob(strings.NewReader(old)); !errors.Is(err, obdBadRequest) {
		t.Fatal("relaxed the legacy worker request limit")
	}
}

func obdTestProfile(t *testing.T) (home, dir string) {
	t.Helper()
	home = t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("XDG_CONFIG_HOME", "")
	t.Setenv("APPDATA", filepath.Join(home, "AppData", "Roaming"))
	config := filepath.Join(home, ".config")
	switch runtime.GOOS {
	case "windows":
		config = filepath.Join(home, "AppData", "Roaming")
	case "darwin":
		config = filepath.Join(home, "Library", "Application Support")
	}
	return home, filepath.Join(config, "OpenBear Desktop")
}

func TestOBDClientCoreAtomicInbox(t *testing.T) {
	f := newOBDCoreFixture(t)
	home, dir := obdTestProfile(t)
	ctx := context.Background()
	if _, err := f.inbox.prepare(ctx, home); !errors.Is(err, obdUnpaired) {
		t.Fatal("unregistered profile", err)
	}
	if _, err := os.Stat(dir); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("created a profile")
	}
	if err := os.MkdirAll(dir, 0700); err != nil {
		t.Fatal(err)
	}
	marker := filepath.Join(dir, "client-identity.json")
	inbox := filepath.Join(dir, "core-inbox.json")
	if err := os.WriteFile(inbox, []byte("prior"), 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := f.inbox.prepare(ctx, home); !errors.Is(err, obdUnpaired) {
		t.Fatal("no marker", err)
	}
	id := obdFixtureJSON(t, f.identity)
	if err := os.WriteFile(marker, id, 0600); err != nil {
		t.Fatal(err)
	}
	bad := f.inbox
	bad.EnrolledAtMs++
	if result, err := bad.prepare(ctx, home); err == nil || result != nil {
		t.Fatal("stale enrollment was staged")
	}
	cancelled, cancel := context.WithCancel(ctx)
	cancel()
	if _, err := f.inbox.prepare(cancelled, home); err == nil {
		t.Fatal("cancelled preparation succeeded")
	}
	if data, err := os.ReadFile(inbox); err != nil || string(data) != "prior" {
		t.Fatal("failed request disturbed the prior inbox", err)
	}
	old, err := os.Stat(inbox)
	if err != nil {
		t.Fatal(err)
	}
	result, err := f.inbox.prepare(ctx, home)
	if err != nil {
		t.Fatal(err)
	}
	var reply map[string]any
	if json.Unmarshal(obdFixtureJSON(t, result), &reply) != nil || len(reply) != 3 || reply["prepared"] != true || reply["version"] != "1.0.1" || reply["sha256"] != f.manifest["sha256"] {
		t.Fatal("unexpected RPC result", reply)
	}
	now, err := os.Stat(inbox)
	if err != nil || os.SameFile(old, now) || runtime.GOOS != "windows" && now.Mode().Perm() != 0600 {
		t.Fatal("not a private atomic replacement", err)
	}
	data, err := os.ReadFile(inbox)
	var got obdCoreInbox
	var fields map[string]any
	if err != nil || json.Unmarshal(data, &got) != nil || got != f.inbox || json.Unmarshal(data, &fields) != nil || len(fields) != 6 || fields["manifest"] != f.inbox.Manifest {
		t.Fatal("inbox contents changed", err)
	}
	if data, err = os.ReadFile(marker); err != nil || !bytes.Equal(data, id) {
		t.Fatal("association changed", err)
	}
	if entries, err := os.ReadDir(dir); err != nil || len(entries) != 2 {
		t.Fatal("unexpected files left behind", entries, err)
	}
}

func TestOBDClientCoreNoLinksOrRedirects(t *testing.T) {
	for _, attack := range []string{"profile", "marker", "inbox", "hardlink", "oversized-marker"} {
		t.Run(attack, func(t *testing.T) {
			home, dir := obdTestProfile(t)
			outside := t.TempDir()
			f := newOBDCoreFixture(t)
			id := obdFixtureJSON(t, f.identity)
			marker := filepath.Join(dir, obdCoreMarker)
			other := filepath.Join(outside, obdCoreMarker)
			if err := os.WriteFile(other, id, 0600); err != nil {
				t.Fatal(err)
			}
			if err := os.MkdirAll(filepath.Dir(dir), 0700); err != nil {
				t.Fatal(err)
			}
			if attack != "profile" {
				if err := os.Mkdir(dir, 0700); err != nil {
					t.Fatal(err)
				}
			}
			link := func(from, to string) {
				t.Helper()
				if err := os.Symlink(from, to); err != nil {
					if runtime.GOOS == "windows" {
						t.Skip("Windows symlink unavailable", err)
					}
					t.Fatal(err)
				}
			}
			switch attack {
			case "profile":
				link(outside, dir)
			case "marker":
				link(other, marker)
			case "hardlink":
				if err := os.Link(other, marker); err != nil {
					t.Fatal(err)
				}
			case "inbox":
				if err := os.WriteFile(marker, id, 0600); err != nil {
					t.Fatal(err)
				}
				link(other, filepath.Join(dir, obdCoreTarget))
			case "oversized-marker":
				if err := os.WriteFile(marker, append(id, bytes.Repeat([]byte(" "), obdMarkerMax)...), 0600); err != nil {
					t.Fatal(err)
				}
			}
			if _, err := f.inbox.prepare(context.Background(), home); err == nil || strings.Contains(err.Error(), home) {
				t.Fatal("unsafe profile accepted or path disclosed", err)
			}
			if data, err := os.ReadFile(other); err != nil || !bytes.Equal(data, id) {
				t.Fatal("outside file modified", err)
			}
			n := 1
			if attack == "inbox" {
				n++
			}
			if files, err := os.ReadDir(dir); err != nil || len(files) != n {
				t.Fatal("unexpected profile files after denial", files, err)
			}
		})
	}
}
