package transport

import (
	"context"
	"encoding/binary"
	"net/netip"
	"testing"
	"time"
)

func malformedSTUN(body []byte) []byte {
	p := make([]byte, 20)
	binary.BigEndian.PutUint16(p[0:2], stunResponse)
	binary.BigEndian.PutUint16(p[2:4], uint16(len(body)))
	binary.BigEndian.PutUint32(p[4:8], stunCookie)
	return append(p, body...)
}

func TestSTUNRejectsTruncatedPaddingWithoutConsumingWaiter(t *testing.T) {
	for _, body := range [][]byte{
		{0x80, 0x22, 0, 1, 1}, // original panic: value present, three padding bytes missing
		{0x80, 0x22, 0, 2, 1, 2},
		{0x80, 0x22, 0, 3, 1, 2, 3},
		{0x80, 0x22, 0, 5, 1, 2, 3, 4}, // aligned message, truncated value/span
	} {
		if _, err := parseSTUN(malformedSTUN(body)); err == nil {
			t.Fatal("truncation accepted", body)
		}
	}
	from := netip.MustParseAddrPort("203.0.113.1:3478")
	var tx [12]byte
	w := &stunWaiter{server: from, reply: make(chan netip.AddrPort, 1)}
	b := &Bind{stunWait: map[[12]byte]*stunWaiter{tx: w}}
	b.stunReply(malformedSTUN([]byte{0x80, 0x22, 0, 5, 1, 2, 3, 4}), from)
	if b.stunWait[tx] != w || len(w.reply) != 0 {
		t.Fatal("invalid packet consumed pending transaction")
	}
	want := netip.MustParseAddrPort("198.51.100.1:12345")
	valid := stunAnswer(tx[:], want, true)
	// A valid mapped address followed by an invalid attribute is still invalid.
	badTail := append(append([]byte{}, valid...), 0x80, 0x22, 0, 5)
	binary.BigEndian.PutUint16(badTail[2:4], uint16(len(badTail)-20))
	if _, err := parseSTUN(badTail); err == nil {
		t.Fatal("early XOR return skipped malformed tail")
	}
	if !b.stunReply(valid, from) || <-w.reply != want {
		t.Fatal("valid retry lost")
	}
}

func FuzzParseSTUNNeverPanics(f *testing.F) {
	f.Add([]byte{})
	f.Add(malformedSTUN([]byte{0x80, 0x22, 0, 1, 1}))
	f.Add(stunAnswer(make([]byte, 12), netip.MustParseAddrPort("198.51.100.1:12345"), true))
	f.Fuzz(func(t *testing.T, p []byte) { _, _ = parseSTUN(p) })
}

func TestBuildSTUNResponseIPv4AndIPv6(t *testing.T) {
	tx := [12]byte{1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12}
	v4 := netip.MustParseAddrPort("198.51.100.10:60017")
	resp4 := buildSTUNResponse(tx, v4)
	if len(resp4) != 32 || !isSTUN(resp4) {
		t.Fatalf("unexpected v4 response len=%d", len(resp4))
	}
	got4, err := parseSTUN(resp4)
	if err != nil || got4 != v4 {
		t.Fatalf("parseSTUN(v4) = %v, %v; want %v", got4, err, v4)
	}
	v6 := netip.MustParseAddrPort("[2001:db8::1234]:51999")
	resp6 := buildSTUNResponse(tx, v6)
	if len(resp6) != 44 || !isSTUN(resp6) || resp6[25] != 0x02 {
		t.Fatalf("unexpected v6 response len=%d family=%d", len(resp6), resp6[25])
	}
	port := binary.BigEndian.Uint16(resp6[26:28]) ^ uint16(stunCookie>>16)
	var mask [16]byte
	binary.BigEndian.PutUint32(mask[0:4], stunCookie)
	copy(mask[4:16], tx[:])
	var raw [16]byte
	for i := range raw {
		raw[i] = resp6[28+i] ^ mask[i]
	}
	got6 := netip.AddrPortFrom(netip.AddrFrom16(raw), port)
	if got6 != v6 {
		t.Fatalf("v6 decoded = %v, want %v", got6, v6)
	}
}

func TestSTUNServerToggleAndRateLimit(t *testing.T) {
	port := freePort(t, "udp")
	srv := newBind(t, Options{ListenUDP: port, Reflector: true, STUNServer: false})
	openBind(t, srv)
	clientPort := freePort(t, "udp")
	client := newBind(t, Options{ListenUDP: clientPort})
	openBind(t, client)
	addr := netip.MustParseAddrPort("127.0.0.1:0")
	addr = netip.AddrPortFrom(addr.Addr(), uint16(port))

	// Disabled by default: must not answer even when Reflector is on.
	ctxOff, cancelOff := context.WithTimeout(context.Background(), 200*time.Millisecond)
	defer cancelOff()
	if got, err := client.STUN(ctxOff, addr); err == nil {
		t.Fatalf("STUN answered while disabled: %v", got)
	}

	// Reconfigure live to turn STUNServer on.
	if err := srv.Reconfigure(Options{ListenUDP: port, Reflector: true, STUNServer: true}); err != nil {
		t.Fatal(err)
	}
	for i := range reflectPerSource {
		ctx, cancel := context.WithTimeout(context.Background(), time.Second)
		got, err := client.STUN(ctx, addr)
		cancel()
		if err != nil || got.Addr() != netip.MustParseAddr("127.0.0.1") || int(got.Port()) != clientPort {
			t.Fatalf("attempt %d: got %v, %v; want 127.0.0.1:%d", i, got, err, clientPort)
		}
	}
	// Exceeding reflectPerSource within the same second is rate-limited.
	ctxLim, cancelLim := context.WithTimeout(context.Background(), 180*time.Millisecond)
	defer cancelLim()
	if got, err := client.STUN(ctxLim, addr); err == nil {
		t.Fatalf("rate limit did not apply: %v", got)
	}

	// Turning it back off stops answering.
	if err := srv.Reconfigure(Options{ListenUDP: port, Reflector: true, STUNServer: false}); err != nil {
		t.Fatal(err)
	}
	time.Sleep(1100 * time.Millisecond)
	ctxOff2, cancelOff2 := context.WithTimeout(context.Background(), 200*time.Millisecond)
	defer cancelOff2()
	if got, err := client.STUN(ctxOff2, addr); err == nil {
		t.Fatalf("STUN still answered after turning off: %v", got)
	}
}
