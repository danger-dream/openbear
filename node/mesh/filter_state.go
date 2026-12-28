package mesh

import (
	"bytes"
	"encoding/binary"
	"errors"
	"log"
	"net/netip"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"time"
)

const (
	flowStateVersion      = uint16(1)
	flowStateHeaderSize   = 32
	flowStateRecordSize   = 22
	flowStateMaxBootID    = 64
	flowFlagEstablished   = 1 << 0
	flowSnapshotMaxAge    = 5 * time.Minute
	flowSnapshotClockSkew = 30 * time.Second
	flowPeriodicSave      = 30 * time.Second
)

var (
	flowStateMagic = [4]byte{'O', 'B', 'F', 'L'}
	hostBootID     = readBootID
)

type savedFlow struct {
	key     flowKey
	state   flowState
	expires time.Time
}

func readBootID() string {
	if runtime.GOOS != "linux" {
		return ""
	}
	raw, err := os.ReadFile("/proc/sys/kernel/random/boot_id")
	if err != nil {
		return ""
	}
	id := strings.TrimSpace(string(raw))
	if len(id) > flowStateMaxBootID {
		return id[:flowStateMaxBootID]
	}
	return id
}

// snapshot returns live outbound and incoming flows ordered from least to most
// recently used when a save is warranted. It returns ok=false when nothing has
// changed since the previous save and no periodic refresh is due.
func (f *filter) snapshot(now time.Time, force bool, sinceSave time.Duration) (flows, incoming []savedFlow, ok bool) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if !force && !f.dirty && !(f.touched && sinceSave >= flowPeriodicSave) {
		return nil, nil, false
	}
	f.flows.expire(now)
	f.incoming.expire(now)
	flows = collectFlows(f.flows)
	incoming = collectFlows(f.incoming)
	f.dirty = false
	f.touched = false
	return flows, incoming, true
}

func (f *filter) markDirty() {
	f.mu.Lock()
	f.dirty = true
	f.mu.Unlock()
}

func collectFlows(t *lru[flowKey, flowState]) []savedFlow {
	if t.all.n == 0 {
		return nil
	}
	out := make([]savedFlow, 0, t.all.n)
	for e := t.all.head; e != nil; e = e.links[0].next {
		out = append(out, savedFlow{key: e.key, state: e.v, expires: e.expires})
	}
	return out
}

func encodeFlowSnapshot(self netip.Addr, now time.Time, bootID string, flows, incoming []savedFlow) []byte {
	if !self.Is4() {
		return nil
	}
	if len(bootID) > flowStateMaxBootID {
		bootID = bootID[:flowStateMaxBootID]
	}
	size := flowStateHeaderSize + len(bootID) + (len(flows)+len(incoming))*flowStateRecordSize
	buf := make([]byte, size)
	copy(buf[0:4], flowStateMagic[:])
	binary.BigEndian.PutUint16(buf[4:6], flowStateVersion)
	binary.BigEndian.PutUint16(buf[6:8], 0)
	binary.BigEndian.PutUint64(buf[8:16], uint64(now.UnixNano()))
	self4 := self.As4()
	copy(buf[16:20], self4[:])
	binary.BigEndian.PutUint32(buf[20:24], uint32(len(flows)))
	binary.BigEndian.PutUint32(buf[24:28], uint32(len(incoming)))
	binary.BigEndian.PutUint32(buf[28:32], uint32(len(bootID)))
	off := flowStateHeaderSize
	copy(buf[off:off+len(bootID)], bootID)
	off += len(bootID)
	writeRec := func(sf savedFlow) {
		buf[off] = sf.key.proto
		var flags byte
		if sf.state.established {
			flags |= flowFlagEstablished
		}
		buf[off+1] = flags
		l4 := sf.key.local.As4()
		r4 := sf.key.remote.As4()
		copy(buf[off+2:off+6], l4[:])
		copy(buf[off+6:off+10], r4[:])
		binary.BigEndian.PutUint16(buf[off+10:off+12], sf.key.localPort)
		binary.BigEndian.PutUint16(buf[off+12:off+14], sf.key.remotePort)
		binary.BigEndian.PutUint64(buf[off+14:off+22], uint64(sf.expires.UnixNano()))
		off += flowStateRecordSize
	}
	for _, sf := range flows {
		writeRec(sf)
	}
	for _, sf := range incoming {
		writeRec(sf)
	}
	return buf
}

func decodeFlowSnapshot(raw []byte, self netip.Addr, now time.Time, bootID string) (flows, incoming []savedFlow, ok bool) {
	if !self.Is4() || len(raw) < flowStateHeaderSize {
		return nil, nil, false
	}
	if !bytes.Equal(raw[0:4], flowStateMagic[:]) {
		return nil, nil, false
	}
	if binary.BigEndian.Uint16(raw[4:6]) != flowStateVersion {
		return nil, nil, false
	}
	savedAt := time.Unix(0, int64(binary.BigEndian.Uint64(raw[8:16])))
	if now.Sub(savedAt) > flowSnapshotMaxAge || savedAt.Sub(now) > flowSnapshotClockSkew {
		return nil, nil, false
	}
	self4 := self.As4()
	if !bytes.Equal(raw[16:20], self4[:]) {
		return nil, nil, false
	}
	flowCount := binary.BigEndian.Uint32(raw[20:24])
	inCount := binary.BigEndian.Uint32(raw[24:28])
	bootLen := binary.BigEndian.Uint32(raw[28:32])
	if bootLen > flowStateMaxBootID || flowCount > maxFilterEntries || inCount > maxFilterEntries {
		return nil, nil, false
	}
	wantLen := uint64(flowStateHeaderSize) + uint64(bootLen) + (uint64(flowCount)+uint64(inCount))*flowStateRecordSize
	if uint64(len(raw)) != wantLen {
		return nil, nil, false
	}
	off := flowStateHeaderSize
	savedBoot := string(raw[off : off+int(bootLen)])
	off += int(bootLen)
	// A different Linux boot_id means the host rebooted and no OS sockets remain.
	if bootID != "" && savedBoot != "" && savedBoot != bootID {
		return nil, nil, false
	}
	readRec := func() savedFlow {
		proto := raw[off]
		flags := raw[off+1]
		local := netip.AddrFrom4([4]byte(raw[off+2 : off+6]))
		remote := netip.AddrFrom4([4]byte(raw[off+6 : off+10]))
		lp := binary.BigEndian.Uint16(raw[off+10 : off+12])
		rp := binary.BigEndian.Uint16(raw[off+12 : off+14])
		exp := time.Unix(0, int64(binary.BigEndian.Uint64(raw[off+14:off+22])))
		off += flowStateRecordSize
		return savedFlow{
			key:     flowKey{proto: proto, local: local, remote: remote, localPort: lp, remotePort: rp},
			state:   flowState{established: flags&flowFlagEstablished != 0},
			expires: exp,
		}
	}
	if flowCount > 0 {
		flows = make([]savedFlow, flowCount)
		for i := range flows {
			flows[i] = readRec()
		}
	}
	if inCount > 0 {
		incoming = make([]savedFlow, inCount)
		for i := range incoming {
			incoming[i] = readRec()
		}
	}
	return flows, incoming, true
}

// restore loads a validated snapshot into the filter and returns the counts of
// restored outbound/incoming entries plus distinct remote addresses from
// outbound flows ordered from most to least recently used.
func (f *filter) restore(raw []byte, self netip.Addr, bootID string) (restoredFlows, restoredIncoming int, remotes []netip.Addr) {
	now := f.now()
	flows, incoming, ok := decodeFlowSnapshot(raw, self, now, bootID)
	if !ok {
		return 0, 0, nil
	}
	validProto := func(p byte) bool {
		_, ok := flowTimeouts[p]
		return ok
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	for _, sf := range flows {
		if !validProto(sf.key.proto) || !sf.expires.After(now) {
			continue
		}
		maxExp := now.Add(f.timeout(sf.key.proto, sf.state))
		exp := sf.expires
		if exp.After(maxExp) {
			exp = maxExp
		}
		e := f.flows.add(sf.key, sf.state, now)
		e.expires = exp
		restoredFlows++
	}
	for _, sf := range incoming {
		if !validProto(sf.key.proto) || !sf.expires.After(now) {
			continue
		}
		maxExp := now.Add(f.timeout(sf.key.proto, sf.state))
		exp := sf.expires
		if exp.After(maxExp) {
			exp = maxExp
		}
		e := f.incoming.add(sf.key, sf.state, now)
		e.expires = exp
		restoredIncoming++
	}
	if f.flows.all.n > 0 {
		seen := make(map[netip.Addr]struct{})
		for e := f.flows.all.tail; e != nil; e = e.links[0].prev {
			if _, ok := seen[e.key.remote]; !ok {
				seen[e.key.remote] = struct{}{}
				remotes = append(remotes, e.key.remote)
			}
		}
	}
	return restoredFlows, restoredIncoming, remotes
}

func saveFlowFile(path string, self netip.Addr, now time.Time, bootID string, flows, incoming []savedFlow) error {
	if path == "" {
		return nil
	}
	if len(flows) == 0 && len(incoming) == 0 {
		if err := os.Remove(path); err != nil && !errors.Is(err, os.ErrNotExist) {
			return err
		}
		return nil
	}
	data := encodeFlowSnapshot(self, now, bootID, flows, incoming)
	if len(data) == 0 {
		return nil
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return err
	}
	tmp := path + ".tmp"
	if err := os.WriteFile(tmp, data, 0o600); err != nil {
		return err
	}
	if err := os.Rename(tmp, path); err != nil {
		os.Remove(tmp)
		return err
	}
	return nil
}

// saveFlows persists the active flow table when dirty, periodically refreshed,
// or forced on shutdown.
func (e *engine) saveFlows(force bool) {
	path := FlowsPath(e.dir)
	if path == "" || e.filter == nil {
		return
	}
	e.flowsMu.Lock()
	defer e.flowsMu.Unlock()
	e.mu.Lock()
	self := e.cfg.Self.Address
	e.mu.Unlock()
	if !self.Is4() {
		return
	}
	now := e.filter.now()
	if e.flowsSaved.IsZero() {
		e.flowsSaved = now
	}
	since := now.Sub(e.flowsSaved)
	flows, incoming, ok := e.filter.snapshot(now, force, since)
	if !ok {
		return
	}
	if err := saveFlowFile(path, self, now, hostBootID(), flows, incoming); err != nil {
		e.filter.markDirty()
		log.Printf("mesh: flows: %v", err)
		return
	}
	e.flowsSaved = now
}

func (e *engine) restoreFlows(dir string, self netip.Addr) (flows, incoming int, remotes []netip.Addr) {
	path := FlowsPath(dir)
	if path == "" {
		return 0, 0, nil
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		return 0, 0, nil
	}
	return e.filter.restore(raw, self, hostBootID())
}

// warmRestoredE2E triggers E2E handshakes for any restored outbound flows whose
// current route goes through a relay. Addresses without a route yet stay queued
// until applyConfig installs one.
func (e *engine) warmRestoredE2E() int {
	e.warmMu.Lock()
	pending := e.pendingWarm
	e.pendingWarm = nil
	e.warmMu.Unlock()
	if len(pending) == 0 || e.e2e == nil || e.tun == nil {
		return 0
	}
	r := e.tun.route.Load()
	if r == nil || r.nodes == nil {
		e.warmMu.Lock()
		e.pendingWarm = append(pending, e.pendingWarm...)
		e.warmMu.Unlock()
		return 0
	}
	var still []netip.Addr
	var targets []*e2eNode
	seen := map[string]struct{}{}
	for _, addr := range pending {
		z := r.nodes.owner(addr)
		if z == nil {
			continue
		}
		hop := r.hop(addr)
		if h, ok := r.pins.local(r.nodes.self, z.addr); ok {
			hop = h.nextID
		}
		if hop == "" {
			still = append(still, addr)
			continue
		}
		if hop == z.id {
			continue
		}
		if _, ok := seen[z.id]; !ok {
			seen[z.id] = struct{}{}
			targets = append(targets, z)
		}
	}
	if len(still) > 0 {
		e.warmMu.Lock()
		e.pendingWarm = append(still, e.pendingWarm...)
		e.warmMu.Unlock()
	}
	if len(targets) == 0 {
		return 0
	}
	return e.e2e.warm(targets)
}
