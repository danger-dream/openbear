package mesh

import (
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestFlowSnapshotRoundTripAndSafety(t *testing.T) {
	now := time.Unix(1_700_000_000, 0)
	f := newFilter([]Rule{{Proto: "tcp", Ports: [][2]uint16{{8080, 8080}}}})
	f.now = func() time.Time { return now }

	// Outbound established TCP flow (addrA -> addrB:22122).
	outReq := parsed(t, packet(addrA, addrB, protoTCP, 64, 1, 0, false, tcp(45000, 22122, tcpSYN)))
	outRep := parsed(t, packet(addrB, addrA, protoTCP, 64, 2, 0, false, tcp(22122, 45000, tcpACK)))
	f.outbound(outReq)
	if !f.inbound(outRep) {
		t.Fatal("outbound reply refused before snapshot")
	}

	// Peer-started inbound TCP flow (addrB -> addrA:8080).
	inReq := parsed(t, packet(addrB, addrA, protoTCP, 64, 3, 0, false, tcp(50000, 8080, tcpSYN)))
	inRep := parsed(t, packet(addrA, addrB, protoTCP, 64, 4, 0, false, tcp(8080, 50000, tcpACK)))
	if !f.inbound(inReq) {
		t.Fatal("inbound request refused before snapshot")
	}
	f.outbound(inRep)

	flows, incoming, ok := f.snapshot(now, false, 0)
	if !ok || len(flows) != 1 || len(incoming) != 1 {
		t.Fatalf("snapshot ok=%v flows=%d incoming=%d, want true/1/1", ok, len(flows), len(incoming))
	}
	raw := encodeFlowSnapshot(addrA, now, "boot-1", flows, incoming)

	// Restore into a new filter whose inbound rule 8080 has been revoked.
	later := now.Add(10 * time.Second)
	f2 := newFilter(nil)
	f2.now = func() time.Time { return later }
	rf, ri, remotes := f2.restore(raw, addrA, "boot-1")
	if rf != 1 || ri != 1 || len(remotes) != 1 || remotes[0] != addrB {
		t.Fatalf("restore=%d/%d remotes=%v", rf, ri, remotes)
	}
	// Outbound reply is allowed immediately without sending any new outbound packet.
	if !f2.inbound(outRep) {
		t.Fatal("restored outbound flow refused reply")
	}
	// Revoked inbound rule stays blocked, and a reply from this member must not promote it to flows.
	f2.outbound(inRep)
	if f2.inbound(inReq) {
		t.Fatal("restored incoming flow bypassed revoked inbound rule")
	}

	// Host reboot (boot_id changed) must discard snapshot.
	fBoot := newFilter(nil)
	fBoot.now = func() time.Time { return later }
	if rf, ri, _ := fBoot.restore(raw, addrA, "boot-2"); rf != 0 || ri != 0 {
		t.Fatalf("different boot_id restored %d/%d", rf, ri)
	}

	// Different self address must discard snapshot.
	fSelf := newFilter(nil)
	fSelf.now = func() time.Time { return later }
	if rf, ri, _ := fSelf.restore(raw, addrB, "boot-1"); rf != 0 || ri != 0 {
		t.Fatalf("different self restored %d/%d", rf, ri)
	}

	// Stale snapshot older than flowSnapshotMaxAge must be discarded.
	fStale := newFilter(nil)
	fStale.now = func() time.Time { return now.Add(flowSnapshotMaxAge + time.Second) }
	if rf, ri, _ := fStale.restore(raw, addrA, "boot-1"); rf != 0 || ri != 0 {
		t.Fatalf("stale snapshot restored %d/%d", rf, ri)
	}

	// Truncated/corrupt snapshot is ignored cleanly.
	fCorrupt := newFilter(nil)
	fCorrupt.now = func() time.Time { return later }
	if rf, ri, _ := fCorrupt.restore(raw[:len(raw)-5], addrA, "boot-1"); rf != 0 || ri != 0 {
		t.Fatalf("corrupt snapshot restored %d/%d", rf, ri)
	}
}

func TestFlowSnapshotDirtyAndPeriodicRefresh(t *testing.T) {
	now := time.Unix(1_700_000_000, 0)
	f := newFilter(nil)
	f.now = func() time.Time { return now }

	if _, _, ok := f.snapshot(now, false, time.Minute); ok {
		t.Fatal("clean empty filter triggered snapshot")
	}

	req := parsed(t, packet(addrA, addrB, protoTCP, 64, 1, 0, false, tcp(45001, 22122, tcpSYN)))
	rep := parsed(t, packet(addrB, addrA, protoTCP, 64, 2, 0, false, tcp(22122, 45001, tcpACK)))
	f.outbound(req)
	flows, _, ok := f.snapshot(now, false, 0)
	if !ok || len(flows) != 1 || flows[0].state.established {
		t.Fatalf("new flow snapshot ok=%v flows=%+v", ok, flows)
	}
	if _, _, ok := f.snapshot(now.Add(time.Second), false, time.Second); ok {
		t.Fatal("unchanged filter triggered second snapshot")
	}

	// Becoming established marks dirty immediately.
	now = now.Add(2 * time.Second)
	if !f.inbound(rep) {
		t.Fatal("reply refused")
	}
	flows, _, ok = f.snapshot(now, false, 2*time.Second)
	if !ok || len(flows) != 1 || !flows[0].state.established {
		t.Fatalf("established transition did not trigger dirty snapshot: ok=%v flows=%+v", ok, flows)
	}

	// Steady traffic refreshes expiry (touched only): wait until flowPeriodicSave.
	now = now.Add(5 * time.Second)
	f.outbound(req)
	if _, _, ok := f.snapshot(now, false, 5*time.Second); ok {
		t.Fatal("touched-only filter saved before periodic interval")
	}
	now = now.Add(flowPeriodicSave)
	flows, _, ok = f.snapshot(now, false, flowPeriodicSave)
	if !ok || len(flows) != 1 {
		t.Fatalf("periodic refresh did not save: ok=%v len=%d", ok, len(flows))
	}

	// Saving empty snapshot removes stale file on disk.
	dir := t.TempDir()
	path := filepath.Join(dir, "flows.bin")
	if err := saveFlowFile(path, addrA, now, "boot-1", flows, nil); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(path); err != nil {
		t.Fatalf("expected flows file: %v", err)
	}
	if err := saveFlowFile(path, addrA, now, "boot-1", nil, nil); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(path); !os.IsNotExist(err) {
		t.Fatalf("empty snapshot did not remove file: err=%v", err)
	}
}

func TestFlowsPathUsesRAMDiskOnOpenWrt(t *testing.T) {
	origRelease, origRun := OpenWrtRelease, runDir
	defer func() { OpenWrtRelease, runDir = origRelease, origRun }()

	tmp := t.TempDir()
	runDir = filepath.Join(tmp, "run")
	OpenWrtRelease = filepath.Join(tmp, "missing")
	if got := FlowsPath("/var/lib/openbear-node/mesh"); got != filepath.Join("/var/lib/openbear-node/mesh", "flows.bin") {
		t.Fatalf("non-openwrt FlowsPath = %q", got)
	}
	marker := filepath.Join(tmp, "openwrt_release")
	if err := os.WriteFile(marker, []byte("OPENWRT"), 0o644); err != nil {
		t.Fatal(err)
	}
	OpenWrtRelease = marker
	if got := FlowsPath("/var/lib/openbear-node/mesh"); got != filepath.Join(runDir, "flows.bin") {
		t.Fatalf("openwrt FlowsPath = %q", got)
	}
	if got := FlowsPath(""); got != "" {
		t.Fatalf("empty dir FlowsPath = %q", got)
	}
}

// Reproduces the Parrot SSE idle_timeout failure: A (no inbound ACL rules) opens
// a multi-hop E2E TCP connection to B:22122, goes read-only while waiting for B
// to stream responses, and restarts either gracefully or after an abrupt crash.
// B's replies must resume within seconds without being dropped by ACL.
func TestReadOnlyStreamSurvivesGracefulRestartAndCrash(t *testing.T) {
	origBoot := hostBootID
	hostBootID = func() string { return "test-boot-id" }
	defer func() { hostBootID = origBoot }()

	open22122 := []Rule{{Proto: "tcp", Ports: [][2]uint16{{22122, 22122}}}}
	l := newLab(t, twoMembers(nil, open22122))
	n := l.up()
	a, b := n["A"], n["B"]
	A, B := l.addr("A"), l.addr("B")

	// Establish outbound TCP stream A:45678 -> B:22122 over E2E (via relay R).
	send(a, packet(A, B, protoTCP, 64, 1, 0, false, tcp(45678, 22122, tcpSYN)))
	expect(t, b, "initial A->B:22122 request")
	send(b, packet(B, A, protoTCP, 64, 2, 0, false, tcp(22122, 45678, tcpACK)))
	expect(t, a, "initial B->A reply")

	// 1. Graceful restart of A (close persists flows.bin).
	a.close()
	a = l.start("A", nil)
	waitHandshakes(t, map[string]*running{"A": a})

	// B resumes streaming while A sends nothing (read-only).
	// Wait for E2E warm-up handshake to finish (much faster than the 15s peer rekey wait).
	deadline := time.Now().Add(6 * time.Second)
	var received bool
	for id := uint16(10); time.Now().Before(deadline); id++ {
		send(b, packet(B, A, protoTCP, 64, id, 0, false, tcp(22122, 45678, tcpACK)))
		if recv(a, 150*time.Millisecond) != nil {
			received = true
			break
		}
	}
	if !received {
		t.Fatalf("graceful restart: read-only stream did not resume (droppedACL=%d, e2e=%+v)", a.tun.stats.DroppedACL.Load(), a.e2e.status())
	}
	if got := a.tun.stats.DroppedACL.Load(); got != 0 {
		t.Fatalf("graceful restart: droppedACL = %d, want 0", got)
	}

	// 2. Crash recovery: open a second flow, let periodic save persist it, then
	// simulate SIGKILL by restoring the periodic snapshot over whatever close writes.
	send(a, packet(A, B, protoTCP, 64, 20, 0, false, tcp(45679, 22122, tcpSYN)))
	expect(t, b, "second A->B:22122 request")
	send(b, packet(B, A, protoTCP, 64, 21, 0, false, tcp(22122, 45679, tcpACK)))
	expect(t, a, "second B->A reply")

	// Simulate the 1s runner tick saving dirty flows before an abrupt crash.
	a.saveFlows(false)
	flowFile := FlowsPath(l.dirs["A"])
	crashSnap, err := os.ReadFile(flowFile)
	if err != nil {
		t.Fatalf("periodic flow snapshot missing: %v", err)
	}
	// Stop old engine, overwrite flows.bin with the pre-crash snapshot so the test
	// strictly exercises the crash-persisted file rather than close()'s save.
	a.close()
	if err := os.WriteFile(flowFile, crashSnap, 0o600); err != nil {
		t.Fatal(err)
	}

	a = l.start("A", nil)
	waitHandshakes(t, map[string]*running{"A": a})

	deadline = time.Now().Add(6 * time.Second)
	received = false
	for id := uint16(30); time.Now().Before(deadline); id++ {
		send(b, packet(B, A, protoTCP, 64, id, 0, false, tcp(22122, 45679, tcpACK)))
		if recv(a, 150*time.Millisecond) != nil {
			received = true
			break
		}
	}
	if !received {
		t.Fatalf("crash restart: read-only stream did not resume (droppedACL=%d, e2e=%+v)", a.tun.stats.DroppedACL.Load(), a.e2e.status())
	}
	if got := a.tun.stats.DroppedACL.Load(); got != 0 {
		t.Fatalf("crash restart: droppedACL = %d, want 0", got)
	}
}
