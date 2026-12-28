package node

import (
	"bufio"
	"context"
	"encoding/binary"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"testing"

	"golang.org/x/net/dns/dnsmessage"
)

func TestNetHTTPv2HeadersBodyAndAutoFamily(t *testing.T) {
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("cf-mitigated", "challenge")
		w.Header().Set("X-DD-B", "1")
		w.Header().Set("X-Ignored", "secret")
		w.WriteHeader(http.StatusForbidden)
		w.Write([]byte("0123456789abcdef"))
	}))
	defer srv.Close()
	oldDial, oldTLS := httpProbeDial, httpProbeTLS
	defer func() { httpProbeDial, httpProbeTLS = oldDial, oldTLS }()
	httpProbeDial = func(string, string, syscall.RawConn) error { return nil }
	httpProbeTLS = srv.Client().Transport.(*http.Transport).TLSClientConfig

	a := &Agent{}
	results, err := probeOnce(t, a, map[string]any{
		"family": 0,
		"requests": []any{map[string]any{
			"id":              "waf",
			"url":             srv.URL + "/check",
			"responseHeaders": []string{"cf-mitigated", "x-dd-b", "x-missing"},
			"bodyLimit":       10,
		}},
	})
	if err != nil {
		t.Fatal(err)
	}
	r := results[0]
	if r.Status != 403 || r.Body != "0123456789" || r.Size != 16 {
		t.Fatalf("unexpected body/status: %+v", r)
	}
	if r.Headers["cf-mitigated"] != "challenge" || r.Headers["x-dd-b"] != "1" || r.Headers["x-ignored"] != "" {
		t.Fatalf("unexpected headers: %+v", r.Headers)
	}
	if _, err := probeOnce(t, a, map[string]any{
		"family":   4,
		"requests": []any{map[string]any{"id": "big", "url": srv.URL, "bodyLimit": httpProbeMaxReturnBody + 1}},
	}); err == nil || err.Error() != "invalid_params" {
		t.Fatalf("expected invalid_params for oversized bodyLimit, got %v", err)
	}
}

func startMockDNS(t *testing.T, handler func(q dnsmessage.Question, tcp bool) (dnsmessage.RCode, bool, []dnsmessage.Resource)) (string, func()) {
	t.Helper()
	udpConn, err := net.ListenPacket("udp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	port := udpConn.LocalAddr().(*net.UDPAddr).Port
	tcpLn, err := net.Listen("tcp4", udpConn.LocalAddr().String())
	if err != nil {
		udpConn.Close()
		t.Fatal(err)
	}
	buildReply := func(req []byte, tcp bool) []byte {
		var p dnsmessage.Parser
		hdr, err := p.Start(req)
		if err != nil {
			return nil
		}
		q, err := p.Question()
		if err != nil {
			return nil
		}
		rcode, tc, answers := handler(q, tcp)
		msg := dnsmessage.Message{
			Header: dnsmessage.Header{
				ID:               hdr.ID,
				Response:         true,
				RecursionDesired: hdr.RecursionDesired,
				Truncated:        tc,
				RCode:            rcode,
			},
			Questions: []dnsmessage.Question{q},
			Answers:   answers,
		}
		out, _ := msg.Pack()
		return out
	}
	go func() {
		buf := make([]byte, 2048)
		for {
			n, addr, err := udpConn.ReadFrom(buf)
			if err != nil {
				return
			}
			if reply := buildReply(buf[:n], false); reply != nil {
				_, _ = udpConn.WriteTo(reply, addr)
			}
		}
	}()
	go func() {
		for {
			c, err := tcpLn.Accept()
			if err != nil {
				return
			}
			go func(c net.Conn) {
				defer c.Close()
				var lenBuf [2]byte
				if _, err := io.ReadFull(c, lenBuf[:]); err != nil {
					return
				}
				n := int(binary.BigEndian.Uint16(lenBuf[:]))
				req := make([]byte, n)
				if _, err := io.ReadFull(c, req); err != nil {
					return
				}
				if reply := buildReply(req, true); reply != nil {
					pkt := make([]byte, 2+len(reply))
					binary.BigEndian.PutUint16(pkt[:2], uint16(len(reply)))
					copy(pkt[2:], reply)
					_, _ = c.Write(pkt)
				}
			}(c)
		}
	}()
	addr := net.JoinHostPort("127.0.0.1", strconv.Itoa(port))
	return addr, func() {
		udpConn.Close()
		tcpLn.Close()
	}
}

func TestNetDNSRepliesCNAMEHostsAndTCPFallback(t *testing.T) {
	var tcpHits int
	var mu sync.Mutex
	addr, closeSrv := startMockDNS(t, func(q dnsmessage.Question, tcp bool) (dnsmessage.RCode, bool, []dnsmessage.Resource) {
		if tcp {
			mu.Lock()
			tcpHits++
			mu.Unlock()
		}
		name := strings.TrimSuffix(q.Name.String(), ".")
		switch name {
		case "listed.example.test":
			if !tcp {
				return dnsmessage.RCodeSuccess, true, nil
			}
			return dnsmessage.RCodeSuccess, false, []dnsmessage.Resource{{
				Header: dnsmessage.ResourceHeader{Name: q.Name, Type: dnsmessage.TypeA, Class: dnsmessage.ClassINET, TTL: 60},
				Body:   &dnsmessage.AResource{A: [4]byte{127, 0, 0, 2}},
			}}
		case "www.netflix.test":
			target, _ := dnsmessage.NewName("edge.netflix.test.")
			return dnsmessage.RCodeSuccess, false, []dnsmessage.Resource{
				{
					Header: dnsmessage.ResourceHeader{Name: q.Name, Type: dnsmessage.TypeCNAME, Class: dnsmessage.ClassINET, TTL: 60},
					Body:   &dnsmessage.CNAMEResource{CNAME: target},
				},
				{
					Header: dnsmessage.ResourceHeader{Name: target, Type: dnsmessage.TypeA, Class: dnsmessage.ClassINET, TTL: 60},
					Body:   &dnsmessage.AResource{A: [4]byte{198, 51, 100, 10}},
				},
			}
		case "clean.example.test":
			return dnsmessage.RCodeNameError, false, nil
		default:
			return dnsmessage.RCodeRefused, false, nil
		}
	})
	defer closeSrv()

	hostsFile := filepath.Join(t.TempDir(), "hosts")
	if err := os.WriteFile(hostsFile, []byte("127.0.0.1 localhost\n203.0.113.5 www.netflix.test\n"), 0644); err != nil {
		t.Fatal(err)
	}
	oldDial, oldHosts := dnsProbeDial, dnsProbeHostsPath
	defer func() { dnsProbeDial, dnsProbeHostsPath = oldDial, oldHosts }()
	dnsProbeHostsPath = hostsFile

	a := &Agent{}
	// Real publicDestination refuses loopback custom server.
	raw, _ := json.Marshal(map[string]any{"queries": []any{map[string]any{"id": "blk", "name": "clean.example.test", "server": addr}}})
	out, err := a.netDNS(context.Background(), raw)
	if err != nil {
		t.Fatal(err)
	}
	res := out.(map[string]any)["results"].([]dnsProbeResult)
	if res[0].Error != "not_public" {
		t.Fatalf("expected not_public for loopback server, got %+v", res[0])
	}

	// Allow loopback mock server in test.
	dnsProbeDial = func(string, string, syscall.RawConn) error { return nil }
	raw, _ = json.Marshal(map[string]any{"queries": []any{
		map[string]any{"id": "tcp", "name": "listed.example.test", "type": "A", "server": addr},
		map[string]any{"id": "cname", "name": "www.netflix.test", "type": "A", "server": addr, "checkHosts": true},
		map[string]any{"id": "nx", "name": "clean.example.test", "type": "A", "server": addr},
		map[string]any{"id": "ref", "name": "refused.example.test", "type": "A", "server": addr},
	}})
	out, err = a.netDNS(context.Background(), raw)
	if err != nil {
		t.Fatal(err)
	}
	res = out.(map[string]any)["results"].([]dnsProbeResult)
	if res[0].Rcode != "NOERROR" || len(res[0].Answers) != 1 || res[0].Answers[0] != "127.0.0.2" {
		t.Fatalf("tcp fallback failed: %+v", res[0])
	}
	mu.Lock()
	hits := tcpHits
	mu.Unlock()
	if hits != 1 {
		t.Fatalf("expected 1 TCP retry on truncation, got %d", hits)
	}
	if !res[1].HasCNAME || !res[1].FromHosts || len(res[1].Answers) != 1 || res[1].Answers[0] != "198.51.100.10" {
		t.Fatalf("cname/hosts check failed: %+v", res[1])
	}
	if res[2].Rcode != "NXDOMAIN" || res[3].Rcode != "REFUSED" {
		t.Fatalf("rcodes wrong: %+v %+v", res[2], res[3])
	}
}

func TestNetSMTPBannerReadsCodeAndSendsOnlyQuit(t *testing.T) {
	gotCmd := make(chan string, 1)
	ln, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			go func(c net.Conn) {
				defer c.Close()
				_, _ = c.Write([]byte("220-mx.example.test ESMTP\r\n220 Ready\r\n"))
				line, _ := bufio.NewReader(c).ReadString('\n')
				select {
				case gotCmd <- strings.TrimSpace(line):
				default:
				}
			}(c)
		}
	}()

	a := &Agent{}
	port := ln.Addr().(*net.TCPAddr).Port
	// Non-25 port rejected by default.
	raw, _ := json.Marshal(map[string]any{"family": 4, "targets": []any{map[string]any{"id": "p", "host": "127.0.0.1", "port": port}}})
	if _, err := a.netSMTPBanner(context.Background(), raw); err == nil || err.Error() != "invalid_params" {
		t.Fatalf("expected invalid_params for port %d, got %v", port, err)
	}

	oldDial, oldPorts := smtpProbeDial, smtpProbeAllowPorts
	defer func() { smtpProbeDial, smtpProbeAllowPorts = oldDial, oldPorts }()
	smtpProbeAllowPorts = true

	// Loopback still refused by publicDestination.
	out, err := a.netSMTPBanner(context.Background(), raw)
	if err != nil {
		t.Fatal(err)
	}
	res := out.(map[string]any)["results"].([]smtpBannerResult)
	if res[0].Error != "not_public" {
		t.Fatalf("expected not_public for loopback smtp, got %+v", res[0])
	}

	smtpProbeDial = func(string, string, syscall.RawConn) error { return nil }
	out, err = a.netSMTPBanner(context.Background(), raw)
	if err != nil {
		t.Fatal(err)
	}
	res = out.(map[string]any)["results"].([]smtpBannerResult)
	if res[0].Code != 220 || !strings.Contains(res[0].Banner, "220-mx.example.test") || res[0].Error != "" {
		t.Fatalf("unexpected smtp result: %+v", res[0])
	}
	cmd := <-gotCmd
	if cmd != "QUIT" {
		t.Fatalf("expected only QUIT command, got %q", cmd)
	}
}

func TestNetDNSUsesBypassUpstreamsWhenProxyBypassActive(t *testing.T) {
	addr, closeSrv := startMockDNS(t, func(q dnsmessage.Question, _ bool) (dnsmessage.RCode, bool, []dnsmessage.Resource) {
		return dnsmessage.RCodeSuccess, false, []dnsmessage.Resource{{
			Header: dnsmessage.ResourceHeader{Name: q.Name, Type: dnsmessage.TypeA, Class: dnsmessage.ClassINET, TTL: 60},
			Body:   &dnsmessage.AResource{A: [4]byte{52, 84, 10, 1}},
		}}
	})
	defer closeSrv()

	badResolv := filepath.Join(t.TempDir(), "resolv.conf")
	if err := os.WriteFile(badResolv, []byte("nameserver 198.18.0.2\n"), 0644); err != nil {
		t.Fatal(err)
	}
	oldResolv, oldActive, oldUp := dnsProbeResolvConf, dnsProbeBypassActive, dnsProbeBypassUpstreams
	defer func() {
		dnsProbeResolvConf, dnsProbeBypassActive, dnsProbeBypassUpstreams = oldResolv, oldActive, oldUp
	}()
	dnsProbeResolvConf = badResolv
	dnsProbeBypassActive = func() bool { return true }
	dnsProbeBypassUpstreams = func() []string { return []string{addr} }

	a := &Agent{}
	raw, _ := json.Marshal(map[string]any{"queries": []any{map[string]any{"id": "sys", "name": "www.netflix.test", "type": "A"}}})
	out, err := a.netDNS(context.Background(), raw)
	if err != nil {
		t.Fatal(err)
	}
	res := out.(map[string]any)["results"].([]dnsProbeResult)
	if res[0].Error != "" || len(res[0].Answers) != 1 || res[0].Answers[0] != "52.84.10.1" {
		t.Fatalf("expected bypass upstream answer, got %+v", res[0])
	}
}
