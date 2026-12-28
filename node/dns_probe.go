package node

import (
	"bufio"
	"context"
	"crypto/rand"
	"encoding/binary"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/netip"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"syscall"
	"time"

	"golang.org/x/net/dns/dnsmessage"

	"openbear/node/mesh/bypass"
)

// net.dns: bounded DNS lookups for DNSBL checks and native-vs-DNS unlock verification.
// Supports the machine's own resolvers (/etc/resolv.conf, falling back to the OS resolver)
// or an explicit public resolver on port 53, with automatic UDP-to-TCP retry on truncation.

const (
	dnsProbeMaxQueries = 64
	dnsProbeWorkers    = 12
	dnsProbeMaxServers = 3
)

var (
	// Tests override these to talk to a local mock DNS server or hosts file.
	dnsProbeDial            = publicDestination
	dnsProbeResolvConf      = "/etc/resolv.conf"
	dnsProbeHostsPath       = defaultHostsPath()
	dnsProbeSystemLookup    = systemDNSLookup
	dnsProbeBypassActive    = bypass.Active
	dnsProbeBypassUpstreams = bypass.Upstreams
)

func defaultHostsPath() string {
	if runtime.GOOS == "windows" {
		root := os.Getenv("SystemRoot")
		if root == "" {
			root = `C:\Windows`
		}
		return filepath.Join(root, "System32", "drivers", "etc", "hosts")
	}
	return "/etc/hosts"
}

type dnsProbeQuery struct {
	ID         string `json:"id"`
	Name       string `json:"name"`
	Type       string `json:"type"`
	Server     string `json:"server"`
	CheckHosts bool   `json:"checkHosts"`
	TimeoutMs  int    `json:"timeoutMs"`
}

type dnsProbeResult struct {
	ID        string   `json:"id"`
	Rcode     string   `json:"rcode,omitempty"`
	Answers   []string `json:"answers,omitempty"`
	CNAMEs    []string `json:"cnames,omitempty"`
	HasCNAME  bool     `json:"hasCname,omitempty"`
	FromHosts bool     `json:"fromHosts,omitempty"`
	Error     string   `json:"error,omitempty"`
}

func (a *Agent) netDNS(ctx context.Context, raw json.RawMessage) (any, error) {
	var p struct {
		Queries []dnsProbeQuery `json:"queries"`
	}
	if json.Unmarshal(raw, &p) != nil || len(p.Queries) == 0 || len(p.Queries) > dnsProbeMaxQueries {
		return nil, errors.New("invalid_params")
	}
	for i := range p.Queries {
		q := &p.Queries[i]
		q.Name = strings.TrimSuffix(strings.TrimSpace(q.Name), ".")
		q.Type = strings.ToUpper(strings.TrimSpace(q.Type))
		if q.Type == "" {
			q.Type = "A"
		}
		if q.Name == "" || len(q.Name) > 253 || !validDNSName(q.Name) || parseDNSType(q.Type) == 0 {
			return nil, errors.New("invalid_params")
		}
		if q.Server != "" {
			if _, err := normalizeDNSServer(q.Server); err != nil {
				return nil, errors.New("invalid_params")
			}
		}
	}

	var hosts map[string]struct{}
	for _, q := range p.Queries {
		if q.CheckHosts {
			hosts = loadHostsSet(dnsProbeHostsPath)
			break
		}
	}
	sysServers := systemDNSServers()

	results := make([]dnsProbeResult, len(p.Queries))
	var wg sync.WaitGroup
	gate := make(chan struct{}, dnsProbeWorkers)
	for i, q := range p.Queries {
		wg.Add(1)
		go func(i int, q dnsProbeQuery) {
			defer wg.Done()
			gate <- struct{}{}
			defer func() { <-gate }()
			results[i] = runDNSProbe(ctx, q, sysServers, hosts)
		}(i, q)
	}
	wg.Wait()
	return map[string]any{"results": results}, nil
}

func validDNSName(name string) bool {
	if strings.HasPrefix(name, ".") || strings.Contains(name, "..") {
		return false
	}
	for _, b := range []byte(name) {
		if !((b >= 'a' && b <= 'z') || (b >= 'A' && b <= 'Z') || (b >= '0' && b <= '9') || b == '-' || b == '_' || b == '.') {
			return false
		}
	}
	return true
}

func parseDNSType(t string) dnsmessage.Type {
	switch t {
	case "A":
		return dnsmessage.TypeA
	case "AAAA":
		return dnsmessage.TypeAAAA
	case "CNAME":
		return dnsmessage.TypeCNAME
	case "PTR":
		return dnsmessage.TypePTR
	default:
		return 0
	}
}

func normalizeDNSServer(raw string) (string, error) {
	s := strings.TrimSpace(raw)
	if ip, err := netip.ParseAddr(s); err == nil {
		return net.JoinHostPort(ip.String(), "53"), nil
	}
	host, port, err := net.SplitHostPort(s)
	if err != nil {
		return "", err
	}
	if _, err := netip.ParseAddr(host); err != nil {
		return "", err
	}
	// Custom resolvers are restricted to port 53 unless tests override dnsProbeDial.
	if port != "53" && dnsProbeDial == nil {
		return "", errors.New("port_not_allowed")
	}
	return net.JoinHostPort(host, port), nil
}

func systemDNSServers() []string {
	if dnsProbeBypassActive != nil && dnsProbeBypassActive() && dnsProbeBypassUpstreams != nil {
		var out []string
		seen := map[string]bool{}
		for _, raw := range dnsProbeBypassUpstreams() {
			if len(out) >= dnsProbeMaxServers {
				break
			}
			addr, err := normalizeDNSServer(raw)
			if err != nil {
				continue
			}
			if !seen[addr] {
				seen[addr] = true
				out = append(out, addr)
			}
		}
		if len(out) > 0 {
			return out
		}
	}
	return readResolvConfServers(dnsProbeResolvConf, dnsProbeMaxServers)
}

func readResolvConfServers(path string, limit int) []string {
	f, err := os.Open(path)
	if err != nil {
		return nil
	}
	defer f.Close()
	var out []string
	seen := map[string]bool{}
	sc := bufio.NewScanner(f)
	for sc.Scan() && len(out) < limit {
		line := strings.TrimSpace(sc.Text())
		if i := strings.IndexAny(line, "#;"); i >= 0 {
			line = strings.TrimSpace(line[:i])
		}
		fields := strings.Fields(line)
		if len(fields) < 2 || fields[0] != "nameserver" {
			continue
		}
		ip, err := netip.ParseAddr(fields[1])
		if err != nil {
			continue
		}
		addr := net.JoinHostPort(ip.String(), "53")
		if !seen[addr] {
			seen[addr] = true
			out = append(out, addr)
		}
	}
	return out
}

func loadHostsSet(path string) map[string]struct{} {
	out := map[string]struct{}{}
	f, err := os.Open(path)
	if err != nil {
		return out
	}
	defer f.Close()
	sc := bufio.NewScanner(f)
	for sc.Scan() {
		line := strings.TrimSpace(sc.Text())
		if i := strings.IndexByte(line, '#'); i >= 0 {
			line = strings.TrimSpace(line[:i])
		}
		fields := strings.Fields(line)
		if len(fields) < 2 {
			continue
		}
		if _, err := netip.ParseAddr(fields[0]); err != nil {
			continue
		}
		for _, host := range fields[1:] {
			out[strings.ToLower(strings.TrimSuffix(host, "."))] = struct{}{}
		}
	}
	return out
}

func runDNSProbe(ctx context.Context, q dnsProbeQuery, sysServers []string, hosts map[string]struct{}) dnsProbeResult {
	res := dnsProbeResult{ID: q.ID}
	if q.CheckHosts && hosts != nil {
		_, res.FromHosts = hosts[strings.ToLower(q.Name)]
	}
	timeout := time.Duration(q.TimeoutMs) * time.Millisecond
	if timeout <= 0 || timeout > 10*time.Second {
		timeout = 4 * time.Second
	}
	qtype := parseDNSType(q.Type)

	if q.Server != "" {
		addr, err := normalizeDNSServer(q.Server)
		if err != nil {
			res.Error = "invalid_server"
			return res
		}
		host, port, _ := net.SplitHostPort(addr)
		if dnsProbeDial != nil {
			if err := dnsProbeDial("udp", addr, nil); err != nil {
				res.Error = "not_public"
				return res
			}
			// Keep port 53 requirement for real public endpoints (tests may swap dnsProbeDial for localhost ports).
			if port != "53" && !isLoopbackHost(host) {
				res.Error = "invalid_server"
				return res
			}
		}
		out, err := exchangeDNS(ctx, addr, q.Name, qtype, timeout, true)
		if err != nil {
			res.Error = probeError(err)
			return res
		}
		out.ID, out.FromHosts = res.ID, res.FromHosts
		return out
	}

	if len(sysServers) > 0 {
		var lastErr error
		perServer := timeout / time.Duration(len(sysServers))
		if perServer < 1500*time.Millisecond {
			perServer = timeout
		}
		for _, addr := range sysServers {
			out, err := exchangeDNS(ctx, addr, q.Name, qtype, perServer, false)
			if err == nil {
				out.ID, out.FromHosts = res.ID, res.FromHosts
				return out
			}
			lastErr = err
		}
		res.Error = probeError(lastErr)
		return res
	}

	out, err := dnsProbeSystemLookup(ctx, q.Name, q.Type, timeout)
	if err != nil {
		res.Error = probeError(err)
		return res
	}
	out.ID, out.FromHosts = res.ID, res.FromHosts
	return out
}

func isLoopbackHost(host string) bool {
	ip, err := netip.ParseAddr(host)
	return err == nil && ip.IsLoopback()
}

func systemDNSLookup(ctx context.Context, name, qtype string, timeout time.Duration) (dnsProbeResult, error) {
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	r := bypass.Resolver()
	res := dnsProbeResult{Rcode: "NOERROR"}
	switch qtype {
	case "A", "AAAA":
		network := "ip4"
		if qtype == "AAAA" {
			network = "ip6"
		}
		ips, err := r.LookupIP(ctx, network, name)
		if err != nil {
			var dnsErr *net.DNSError
			if errors.As(err, &dnsErr) && dnsErr.IsNotFound {
				res.Rcode = "NXDOMAIN"
				return res, nil
			}
			return res, err
		}
		for _, ip := range ips {
			res.Answers = append(res.Answers, ip.String())
		}
		if cname, err := r.LookupCNAME(ctx, name); err == nil {
			clean := strings.TrimSuffix(strings.ToLower(cname), ".")
			if clean != "" && clean != strings.ToLower(name) {
				res.CNAMEs = []string{clean}
				res.HasCNAME = true
			}
		}
	case "CNAME":
		cname, err := r.LookupCNAME(ctx, name)
		if err != nil {
			var dnsErr *net.DNSError
			if errors.As(err, &dnsErr) && dnsErr.IsNotFound {
				res.Rcode = "NXDOMAIN"
				return res, nil
			}
			return res, err
		}
		clean := strings.TrimSuffix(cname, ".")
		if clean != "" && !strings.EqualFold(clean, name) {
			res.CNAMEs = []string{clean}
			res.Answers = []string{clean}
			res.HasCNAME = true
		}
	case "PTR":
		names, err := r.LookupAddr(ctx, name)
		if err != nil {
			var dnsErr *net.DNSError
			if errors.As(err, &dnsErr) && dnsErr.IsNotFound {
				res.Rcode = "NXDOMAIN"
				return res, nil
			}
			return res, err
		}
		for _, n := range names {
			res.Answers = append(res.Answers, strings.TrimSuffix(n, "."))
		}
	}
	return res, nil
}

func exchangeDNS(ctx context.Context, server, name string, qtype dnsmessage.Type, timeout time.Duration, checkPublic bool) (dnsProbeResult, error) {
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	id := randomDNSID()
	wire, err := packDNSQuery(id, name, qtype)
	if err != nil {
		return dnsProbeResult{}, err
	}
	raw, err := roundTripDNS(ctx, "udp", server, wire, checkPublic)
	if err != nil {
		return dnsProbeResult{}, err
	}
	res, truncated, err := parseDNSReply(id, raw, qtype)
	if err != nil {
		return dnsProbeResult{}, err
	}
	if truncated {
		rawTCP, err := roundTripDNS(ctx, "tcp", server, wire, checkPublic)
		if err == nil {
			if tcpRes, _, perr := parseDNSReply(id, rawTCP, qtype); perr == nil {
				return tcpRes, nil
			}
		}
	}
	return res, nil
}

func randomDNSID() uint16 {
	var b [2]byte
	_, _ = rand.Read(b[:])
	return binary.BigEndian.Uint16(b[:])
}

func packDNSQuery(id uint16, name string, qtype dnsmessage.Type) ([]byte, error) {
	dn, err := dnsmessage.NewName(name + ".")
	if err != nil {
		return nil, err
	}
	msg := dnsmessage.Message{
		Header: dnsmessage.Header{ID: id, RecursionDesired: true},
		Questions: []dnsmessage.Question{{
			Name:  dn,
			Type:  qtype,
			Class: dnsmessage.ClassINET,
		}},
	}
	return msg.Pack()
}

func roundTripDNS(ctx context.Context, proto, server string, query []byte, checkPublic bool) ([]byte, error) {
	dialer := &net.Dialer{
		Timeout: 3 * time.Second,
		Control: func(network, address string, c syscall.RawConn) error {
			if checkPublic && dnsProbeDial != nil {
				if err := dnsProbeDial(network, address, c); err != nil {
					return err
				}
			}
			return bypass.Control(network, address, c)
		},
	}
	conn, err := bypass.DialContext(ctx, dialer, proto, server)
	if err != nil {
		return nil, err
	}
	defer conn.Close()
	if dl, ok := ctx.Deadline(); ok {
		_ = conn.SetDeadline(dl)
	}
	if proto == "udp" {
		if _, err := conn.Write(query); err != nil {
			return nil, err
		}
		buf := make([]byte, 4096)
		n, err := conn.Read(buf)
		if err != nil {
			return nil, err
		}
		return buf[:n], nil
	}
	// TCP DNS: 2-byte length prefix.
	pkt := make([]byte, 2+len(query))
	binary.BigEndian.PutUint16(pkt[:2], uint16(len(query)))
	copy(pkt[2:], query)
	if _, err := conn.Write(pkt); err != nil {
		return nil, err
	}
	var hdr [2]byte
	if _, err := io.ReadFull(conn, hdr[:]); err != nil {
		return nil, err
	}
	size := int(binary.BigEndian.Uint16(hdr[:]))
	if size <= 0 || size > 65535 {
		return nil, errors.New("invalid_dns_reply")
	}
	buf := make([]byte, size)
	if _, err := io.ReadFull(conn, buf); err != nil {
		return nil, err
	}
	return buf, nil
}

func parseDNSReply(wantID uint16, raw []byte, qtype dnsmessage.Type) (dnsProbeResult, bool, error) {
	var p dnsmessage.Parser
	hdr, err := p.Start(raw)
	if err != nil {
		return dnsProbeResult{}, false, err
	}
	if !hdr.Response || hdr.ID != wantID {
		return dnsProbeResult{}, false, errors.New("dns_id_mismatch")
	}
	if err := p.SkipAllQuestions(); err != nil {
		return dnsProbeResult{}, hdr.Truncated, err
	}
	res := dnsProbeResult{Rcode: dnsRcodeName(hdr.RCode)}
	for {
		rh, err := p.AnswerHeader()
		if errors.Is(err, dnsmessage.ErrSectionDone) {
			break
		}
		if err != nil {
			return res, hdr.Truncated, err
		}
		switch rh.Type {
		case dnsmessage.TypeA:
			r, err := p.AResource()
			if err != nil {
				return res, hdr.Truncated, err
			}
			if qtype == dnsmessage.TypeA {
				res.Answers = append(res.Answers, netip.AddrFrom4(r.A).String())
			}
		case dnsmessage.TypeAAAA:
			r, err := p.AAAAResource()
			if err != nil {
				return res, hdr.Truncated, err
			}
			if qtype == dnsmessage.TypeAAAA {
				res.Answers = append(res.Answers, netip.AddrFrom16(r.AAAA).String())
			}
		case dnsmessage.TypeCNAME:
			r, err := p.CNAMEResource()
			if err != nil {
				return res, hdr.Truncated, err
			}
			target := strings.TrimSuffix(r.CNAME.String(), ".")
			res.CNAMEs = append(res.CNAMEs, target)
			res.HasCNAME = true
			if qtype == dnsmessage.TypeCNAME {
				res.Answers = append(res.Answers, target)
			}
		case dnsmessage.TypePTR:
			r, err := p.PTRResource()
			if err != nil {
				return res, hdr.Truncated, err
			}
			if qtype == dnsmessage.TypePTR {
				res.Answers = append(res.Answers, strings.TrimSuffix(r.PTR.String(), "."))
			}
		default:
			if err := p.SkipAnswer(); err != nil {
				return res, hdr.Truncated, err
			}
		}
	}
	return res, hdr.Truncated, nil
}

func dnsRcodeName(rc dnsmessage.RCode) string {
	switch rc {
	case dnsmessage.RCodeSuccess:
		return "NOERROR"
	case dnsmessage.RCodeFormatError:
		return "FORMERR"
	case dnsmessage.RCodeServerFailure:
		return "SERVFAIL"
	case dnsmessage.RCodeNameError:
		return "NXDOMAIN"
	case dnsmessage.RCodeNotImplemented:
		return "NOTIMP"
	case dnsmessage.RCodeRefused:
		return "REFUSED"
	default:
		return rc.String()
	}
}
