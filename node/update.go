package node

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"syscall"
	"time"
)

// build is the running program's sha256, which tells two builds of one
// version apart. An update starts a new process, so it is read once.
func (a *Agent) build() string {
	a.buildOnce.Do(func() {
		exe, err := a.executable()
		if err != nil {
			return
		}
		f, err := os.Open(exe)
		if err != nil {
			return
		}
		defer f.Close()
		sum := sha256.New()
		if _, err = io.Copy(sum, f); err == nil {
			a.buildHash = hex.EncodeToString(sum.Sum(nil))
		}
	})
	return a.buildHash
}

func (a *Agent) executable() (string, error) {
	if a.exe != "" {
		return a.exe, nil
	}
	exe, err := os.Executable()
	if err != nil {
		return "", err
	}
	return filepath.EvalSymlinks(exe)
}

// BinaryName is this platform's build as the controller names it.
func BinaryName() string {
	name := "openbear-node-" + runtime.GOOS + "-" + runtime.GOARCH
	if runtime.GOOS == "windows" {
		name += ".exe"
	}
	return name
}

type updateParams struct {
	Version string `json:"version"`
	Name    string `json:"name"`
	SHA256  string `json:"sha256"`
	Size    int64  `json:"size"`
}

// update downloads the controller's build for this platform from the
// configured controller, checks its size, hash and that it runs, then
// replaces this executable. The caller restarts into it after replying.
func (a *Agent) update(ctx context.Context, raw json.RawMessage) (map[string]any, error) {
	var p updateParams
	if json.Unmarshal(raw, &p) != nil || p.Version == "" || len(p.SHA256) != 64 || p.Size <= 0 || p.Size > 64<<20 {
		return nil, errors.New("invalid_params")
	}
	if _, err := hex.DecodeString(p.SHA256); err != nil {
		return nil, errors.New("invalid_params")
	}
	if p.Name != BinaryName() {
		return nil, errors.New("wrong_platform")
	}
	if !a.updateMu.TryLock() {
		return nil, errors.New("node_busy")
	}
	defer a.updateMu.Unlock()
	if strings.EqualFold(p.SHA256, a.build()) {
		return map[string]any{"from": Version, "to": Version, "changed": false}, nil
	}
	exe, err := a.executable()
	if err != nil {
		return nil, errors.New("executable_unknown")
	}
	ctx, cancel := context.WithTimeout(ctx, 5*time.Minute)
	defer cancel()
	a.mu.Lock()
	c, onBackup := a.Config, a.backup
	a.mu.Unlock()
	first, second := c.URL, c.Backup
	if onBackup && second != "" {
		first, second = second, first
	}
	next := stagingPath(exe)
	attempt := ctx
	if second != "" && second != first {
		var stop context.CancelFunc
		attempt, stop = context.WithTimeout(ctx, 3*time.Minute)
		defer stop()
	}
	err = downloadUpdate(attempt, c, first, p, next)
	if err != nil && ctx.Err() == nil && second != "" && second != first && (err.Error() == "download_failed" || err.Error() == "checksum_mismatch") {
		retry := downloadUpdate(ctx, c, second, p, next)
		if retry == nil || err.Error() != "checksum_mismatch" || retry.Error() != "download_failed" {
			err = retry
		}
	}
	if err != nil {
		return nil, err
	}
	check, cancelCheck := context.WithTimeout(ctx, 10*time.Second)
	defer cancelCheck()
	out, err := runVersion(check, next)
	if err != nil || !strings.HasPrefix(string(out), "openbear-node "+p.Version+" ") {
		os.Remove(next)
		return nil, errors.New("new_binary_does_not_run")
	}
	if ctx.Err() != nil {
		os.Remove(next)
		return nil, ctx.Err()
	}
	if err = replaceExecutable(next, exe); err != nil {
		os.Remove(next)
		return nil, fileError(err)
	}
	a.replaced = true
	return map[string]any{"from": Version, "to": p.Version, "changed": true}, nil
}

// Only a new process whose authenticated hello the controller accepted can
// retire the previous build. A late acknowledgement to the old process cannot.
func (a *Agent) confirmBuild(build string) {
	if build == "" || build != a.build() || !a.updateMu.TryLock() {
		return
	}
	defer a.updateMu.Unlock()
	if exe, err := a.executable(); err == nil && !a.replaced {
		RemoveReplaced(exe)
	}
}

func downloadUpdate(ctx context.Context, c Config, address string, p updateParams, next string) error {
	base, err := ControllerURL(address)
	if err != nil {
		return err
	}
	req, _ := http.NewRequestWithContext(ctx, http.MethodGet, endpoint(base, "/api/server-nodes/v1/download/"+p.Name, false)+"?sha256="+strings.ToLower(p.SHA256), nil)
	req.Header.Set("User-Agent", "openbear-node/"+Version)
	transport := &http.Transport{TLSClientConfig: c.tlsFor(base), ResponseHeaderTimeout: 25 * time.Second, TLSHandshakeTimeout: 15 * time.Second}
	defer transport.CloseIdleConnections()
	client := &http.Client{Transport: transport, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	resp, err := client.Do(req)
	if err != nil {
		return errors.New("download_failed")
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return errors.New("download_failed")
	}

	f, err := os.OpenFile(next, os.O_WRONLY|os.O_CREATE|os.O_TRUNC, 0o755)
	if err != nil {
		return fileError(err)
	}
	sum := sha256.New()
	n, err := io.Copy(io.MultiWriter(f, sum), io.LimitReader(resp.Body, p.Size+1))
	if err == nil {
		err = f.Sync()
	}
	if closeErr := f.Close(); err == nil {
		err = closeErr
	}
	if err != nil {
		os.Remove(next)
		// Writing the staging file failed (disk full, read-only), or the download broke off.
		var pathErr *os.PathError
		if errors.As(err, &pathErr) {
			return fileError(err)
		}
		return errors.New("download_failed")
	}
	if n != p.Size || hex.EncodeToString(sum.Sum(nil)) != strings.ToLower(p.SHA256) {
		os.Remove(next)
		return errors.New("checksum_mismatch")
	}
	return nil
}

// runVersion asks the new binary for its version. A child another goroutine
// forked while the staging file was open for writing holds it until that
// child execs, and running the file fails with ETXTBSY in the meantime.
func runVersion(ctx context.Context, path string) ([]byte, error) {
	for wait := 10 * time.Millisecond; ; wait *= 2 {
		out, err := exec.CommandContext(ctx, path, "version").Output()
		if !errors.Is(err, syscall.ETXTBSY) || wait > time.Second {
			return out, err
		}
		select {
		case <-ctx.Done():
			return out, err
		case <-time.After(wait):
		}
	}
}
