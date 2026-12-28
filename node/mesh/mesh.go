// Package mesh is the OpenBear mesh data plane: a user-space WireGuard
// device that forwards between members on relays and filters what reaches
// this machine. openbear-node runs it as its own service ("mesh run").
package mesh

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"maps"
	"net/netip"
	"os"
	"path/filepath"
	"runtime/debug"
	"sync/atomic"
	"time"

	meshfast "openbear/node/mesh/fast"
	meshproxy "openbear/node/mesh/proxy"
)

// Run blocks until ctx ends, then removes the interface, routes and firewall
// rules it added.
func Run(ctx context.Context, dir string) error {
	started := time.Now()
	events := &eventLog{}
	r := &runner{dir: dir, started: started, events: events}
	r.forward.SetFailureLog(dir)
	r.forward.FastDial, r.forward.FastRTT = r.fast.Dial, r.fast.PathRTT
	keyRaw, err := os.ReadFile(filepath.Join(dir, "keys", "wg.key"))
	if err != nil {
		r.fail(0, err)
		return err
	}
	privateKey := string(bytes.TrimSpace(keyRaw))

	// Until a config can be brought up the service stays and reports why,
	// rather than exiting into a restart loop.
	var e *engine
	retry := time.NewTicker(time.Second)
	defer retry.Stop()
	var lastTry time.Time
	for e == nil {
		raw, info, err := r.read()
		if err == nil && (r.changed(raw, info) || time.Since(lastTry) > 10*time.Second) {
			r.remember(raw, info)
			lastTry = time.Now()
			var c *Config
			if c, err = ParseConfig(raw); err == nil {
				if e, err = bringUp(dir, c, privateKey, events); err == nil {
					r.attachFast(e)
					r.took(c)
					r.revision, r.applied, r.err = c.Revision, c.Revision, ""
					events.add("config.applied", fmt.Sprintf("revision %d", c.Revision))
					r.saveApplied(raw)
				}
			}
			if err != nil {
				r.fail(revisionOf(raw), err)
				e = r.fallback(privateKey, raw, err)
			}
		} else if err != nil && !errors.Is(err, os.ErrNotExist) {
			r.fail(0, err)
		} else if err != nil {
			r.fail(0, errors.New("waiting for config.json"))
		}
		if e != nil {
			break
		}
		select {
		case <-ctx.Done():
			return nil
		case <-retry.C:
		}
	}
	defer func() {
		r.probes.Close()
		r.fast.Close()
		r.forward.Close()
		r.proxy.Close()
		e.close()
		events.add("stop", "stopped")
		st := Status{ConfigRevision: r.revision, AppliedRevision: r.applied, ConfigStamp: r.stamp(), Error: r.err, Iface: e.name}
		r.write(st)
	}()

	tick := time.NewTicker(time.Second)
	defer tick.Stop()
	learned := map[string]string{}
	for n := 0; ; n++ {
		select {
		case <-ctx.Done():
			return nil
		case <-e.attach.Changes():
			if err := e.reroute(); err != nil {
				events.add("route.error", err.Error())
			}
			continue
		case <-tick.C:
		}
		r.reload(e)
		e.filter.expire()
		e.saveFlows(false)
		if n%5 == 0 {
			for _, fixed := range e.host.heal() {
				events.add("firewall.restored", fixed)
			}
			r.fast.Heal()
			if err := e.recheckLocal(); err != nil {
				events.add("route.error", err.Error())
			}
		}
		if n%10 == 0 {
			r.proxy.Retry()
			r.forward.Retry()
			r.fast.Retry()
			if cur := e.learnedEndpoints(); !maps.Equal(cur, learned) {
				if err := saveEndpoints(dir, cur); err == nil {
					learned = cur
				}
			}
		}
		st := e.status()
		st.ConfigRevision, st.AppliedRevision, st.ConfigStamp = r.revision, r.applied, r.stamp()
		st.Proxy = r.proxy.Status()
		st.Forward = r.forward.Status()
		st.Fast = r.fast.Status()
		st.Probes = r.probes.Status()
		if r.err != "" {
			st.Error = r.err
		}
		r.write(st)
	}
}

// runner follows config.json and writes status.json.
type runner struct {
	dir      string
	started  time.Time
	events   *eventLog
	raw      []byte
	mod      time.Time
	size     int64
	revision int64 // of the config last read
	applied  int64
	err      string
	tried    time.Time
	cpu      cpuSampler
	proxy    meshproxy.Service
	forward  meshproxy.Forwarder
	fast     meshfast.Service
	probes   ProbeService
}

func (r *runner) read() ([]byte, os.FileInfo, error) {
	path := filepath.Join(r.dir, "config.json")
	info, err := os.Stat(path)
	if err != nil {
		return nil, nil, err
	}
	if !r.changed(nil, info) {
		return r.raw, info, nil
	}
	raw, err := os.ReadFile(path)
	return raw, info, err
}

// changed with nil raw compares only the file's size and time.
func (r *runner) changed(raw []byte, info os.FileInfo) bool {
	if !info.ModTime().Equal(r.mod) || info.Size() != r.size {
		return true
	}
	return raw != nil && !bytes.Equal(raw, r.raw)
}

func (r *runner) remember(raw []byte, info os.FileInfo) {
	r.raw, r.mod, r.size = raw, info.ModTime(), info.Size()
}

func (r *runner) stamp() int64 {
	if r.mod.IsZero() {
		return 0
	}
	return r.mod.UnixNano()
}

// reload applies a changed config, keeping the old one when the new one
// fails. A rewrite with the same content reloads the TLS certificate, or,
// while that content is not applied, tries it again: the controller's retry.
func (r *runner) reload(e *engine) {
	raw, info, err := r.read()
	if err != nil {
		return
	}
	rewritten := r.changed(nil, info)
	same := bytes.Equal(raw, r.raw)
	retry := r.err != "" && time.Since(r.tried) > 30*time.Second
	if !rewritten && !retry {
		return
	}
	r.remember(raw, info)
	if same && r.err == "" {
		if err := e.reloadCertificate(); err != nil {
			r.err = "reload certificate: " + err.Error()
			r.events.add("config.error", r.err)
		}
		return
	}
	r.tried = time.Now()
	r.revision = revisionOf(raw)
	c, err := ParseConfig(raw)
	if err == nil {
		err = e.applyConfig(c)
	}
	if err != nil {
		msg := fmt.Sprintf("revision %d not applied: %v", r.revision, err)
		if msg != r.err {
			r.events.add("config.error", msg)
			log.Printf("mesh: %s", msg)
		}
		r.err = msg
		return
	}
	r.took(c)
	r.applied, r.err = c.Revision, ""
	r.events.add("config.applied", fmt.Sprintf("revision %d", c.Revision))
	r.saveApplied(raw)
}

// took follows a config the engine runs now: the memory limit for its role
// and the exit proxy's part of it.
func (r *runner) took(c *Config) {
	limitMemory(c)
	r.proxy.Apply(c.Proxy, c.Self.Address, []netip.Prefix{c.Network.Prefix, c.Network.ControlPrefix})
	// The fast ports first: a fast forward's tunnels open on them at once.
	r.fast.Apply(c.Fast, c.Self.ID, c.Self.Address, c.Network.Prefix, fastRules(c.Rules))
	r.forward.Apply(c.Forward, c.Self.Address)
	r.probes.Apply(c.Probe)
}

// appliedFile keeps the config last applied. A running data plane keeps it
// when a new revision fails (a port another program holds); after a restart
// with that revision still in config.json it is brought up instead of
// nothing, and reload keeps trying the new one.
const appliedFile = "applied.json"

func (r *runner) saveApplied(raw []byte) {
	path := filepath.Join(r.dir, appliedFile)
	if old, err := os.ReadFile(path); err == nil && bytes.Equal(old, raw) {
		return
	}
	tmp := path + ".tmp"
	if err := os.WriteFile(tmp, raw, 0o600); err != nil {
		log.Printf("mesh: %s: %v", appliedFile, err)
		return
	}
	if err := os.Rename(tmp, path); err != nil {
		os.Remove(tmp)
		log.Printf("mesh: %s: %v", appliedFile, err)
	}
}

// fallback brings up the config last applied when config.json, failed,
// cannot be; nil when there is none or it cannot either.
func (r *runner) fallback(privateKey string, failed []byte, cause error) *engine {
	raw, err := os.ReadFile(filepath.Join(r.dir, appliedFile))
	if err != nil || bytes.Equal(raw, failed) {
		return nil
	}
	c, err := ParseConfig(raw)
	if err != nil {
		return nil
	}
	e, err := bringUp(r.dir, c, privateKey, r.events)
	if err != nil {
		return nil
	}
	r.attachFast(e)
	r.took(c)
	r.applied, r.tried = c.Revision, time.Now()
	r.err = fmt.Sprintf("revision %d not applied: %v", r.revision, cause)
	r.events.add("config.applied", fmt.Sprintf("revision %d, the last applied; %s", c.Revision, r.err))
	log.Printf("mesh: running revision %d, the last applied; %s", c.Revision, r.err)
	return e
}

// memoryAlarm is the resident memory the controller alarms at, which status
// reports: a sixth of the machine's memory for members and a quarter for
// relays, within [160 MiB, 1 GiB] and [260 MiB, 2 GiB]; machines with less
// memory, or of unknown memory, keep the lower end.
func memoryAlarm(profile string, machine uint64) uint64 {
	low, high, share := uint64(160<<20), uint64(1<<30), uint64(6)
	if profile == roleRelay {
		low, high, share = 260<<20, 2<<30, 4
	}
	return min(max(machine/share, low), high)
}

// memoryLimit is the alarm level limitMemory set, for status.
var memoryLimit atomic.Uint64

// limitMemory makes the GC work harder from four fifths of the alarm on,
// before the process reaches it. GOMEMLIMIT, when set, wins, and the alarm
// follows it.
func limitMemory(c *Config) {
	if os.Getenv("GOMEMLIMIT") != "" {
		memoryLimit.Store(uint64(debug.SetMemoryLimit(-1)) / 4 * 5)
		return
	}
	alarm := memoryAlarm(resourceProfile(c), machineMemory())
	debug.SetMemoryLimit(int64(alarm / 5 * 4))
	memoryLimit.Store(alarm)
}

func (r *runner) fail(revision int64, err error) {
	if revision != 0 {
		r.revision = revision
	}
	if r.err != err.Error() {
		r.events.add("config.error", err.Error())
		log.Printf("mesh: %v", err)
	}
	r.err = err.Error()
	r.write(Status{ConfigRevision: r.revision, AppliedRevision: r.applied, ConfigStamp: r.stamp(), Error: r.err})
}

func (r *runner) write(s Status) {
	fillProcess(&s, r.started, r.events)
	used, ok := processCPU()
	s.Resources.CPUPercent = r.cpu.percent(time.Now(), used, ok)
	path := StatusPath(r.dir)
	os.MkdirAll(filepath.Dir(path), 0o700)
	if err := writeAtomic(path, s); err != nil {
		log.Printf("mesh: status: %v", err)
	}
}

func revisionOf(raw []byte) int64 {
	var head struct {
		Revision int64 `json:"revision"`
	}
	json.Unmarshal(raw, &head)
	return head.Revision
}

// bringUp creates the interface and starts the data plane on it.
func bringUp(dir string, c *Config, privateKey string, events *eventLog) (*engine, error) {
	dev, err := createTUN(dir, c.Network.MTU-e2eOverhead)
	if err != nil {
		return nil, fmt.Errorf("create interface: %w", err)
	}
	name, err := dev.Name()
	if err != nil {
		dev.Close()
		return nil, err
	}
	return startEngine(dir, c, privateKey, dev, newHost(name, dir, dev), NewAttachment(c), events)
}
