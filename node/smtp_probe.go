package node

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/netip"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"openbear/node/mesh/bypass"
)

// net.smtp_banner: non-intrusive outbound TCP port 25 greeting probe. Connects over
// one IP family, reads the initial three-digit SMTP status banner, and immediately
// sends QUIT without EHLO/HELO or MAIL FROM.

const (
	smtpProbeMaxTargets = 16
	smtpProbeWorkers    = 8
	smtpProbeMaxBanner  = 4096
)

var (
	// Tests override smtpProbeDial to allow a local loopback mock SMTP server.
	smtpProbeDial       = publicDestination
	smtpProbeAllowPorts = false
)

type smtpBannerTarget struct {
	ID        string `json:"id"`
	Host      string `json:"host"`
	Port      int    `json:"port"`
	TimeoutMs int    `json:"timeoutMs"`
}

type smtpBannerResult struct {
	ID     string `json:"id"`
	Code   int    `json:"code,omitempty"`
	Banner string `json:"banner,omitempty"`
	Error  string `json:"error,omitempty"`
}

func (a *Agent) netSMTPBanner(ctx context.Context, raw json.RawMessage) (any, error) {
	var p struct {
		Family  int                `json:"family"`
		Targets []smtpBannerTarget `json:"targets"`
	}
	if json.Unmarshal(raw, &p) != nil || (p.Family != 4 && p.Family != 6) || len(p.Targets) == 0 || len(p.Targets) > smtpProbeMaxTargets {
		return nil, errors.New("invalid_params")
	}
	for i := range p.Targets {
		t := &p.Targets[i]
		t.Host = strings.TrimSpace(t.Host)
		if t.Port == 0 {
			t.Port = 25
		}
		if t.Host == "" || len(t.Host) > 253 || (!smtpProbeAllowPorts && t.Port != 25) || t.Port < 1 || t.Port > 65535 {
			return nil, errors.New("invalid_params")
		}
		if _, err := netip.ParseAddr(t.Host); err != nil && !validDNSName(t.Host) {
			return nil, errors.New("invalid_params")
		}
	}
	network := map[int]string{4: "tcp4", 6: "tcp6"}[p.Family]
	results := make([]smtpBannerResult, len(p.Targets))
	var wg sync.WaitGroup
	gate := make(chan struct{}, smtpProbeWorkers)
	for i, t := range p.Targets {
		wg.Add(1)
		go func(i int, t smtpBannerTarget) {
			defer wg.Done()
			gate <- struct{}{}
			defer func() { <-gate }()
			results[i] = runSMTPBanner(ctx, network, p.Family, t)
		}(i, t)
	}
	wg.Wait()
	return map[string]any{"family": p.Family, "results": results}, nil
}

func runSMTPBanner(ctx context.Context, network string, family int, t smtpBannerTarget) smtpBannerResult {
	res := smtpBannerResult{ID: t.ID}
	timeout := time.Duration(t.TimeoutMs) * time.Millisecond
	if timeout <= 0 || timeout > 15*time.Second {
		timeout = 5 * time.Second
	}
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()

	targetIP, err := resolveForFamily(ctx, t.Host, family)
	if err != nil {
		res.Error = err.Error()
		return res
	}
	addr := net.JoinHostPort(targetIP.String(), strconv.Itoa(t.Port))
	dialer := &net.Dialer{
		Timeout: timeout,
		Control: func(netName, address string, c syscall.RawConn) error {
			if smtpProbeDial != nil {
				if err := smtpProbeDial(netName, address, c); err != nil {
					return err
				}
			}
			return bypass.Control(netName, address, c)
		},
	}
	conn, err := bypass.DialContext(ctx, dialer, network, addr)
	if err != nil {
		res.Error = probeError(err)
		return res
	}
	defer conn.Close()
	if dl, ok := ctx.Deadline(); ok {
		_ = conn.SetDeadline(dl)
	}

	code, banner, err := readSMTPGreeting(conn)
	// Always disconnect politely without sending EHLO/HELO or MAIL FROM.
	_, _ = conn.Write([]byte("QUIT\r\n"))
	if err != nil {
		res.Error = probeError(err)
		return res
	}
	res.Code = code
	if len(banner) > 160 {
		banner = banner[:160]
	}
	res.Banner = banner
	return res
}

func resolveForFamily(ctx context.Context, host string, family int) (netip.Addr, error) {
	if ip, err := netip.ParseAddr(host); err == nil {
		ip = ip.Unmap()
		if (family == 4 && ip.Is4()) || (family == 6 && ip.Is6()) {
			return ip, nil
		}
		return netip.Addr{}, errors.New("no_address")
	}
	netType := "ip4"
	if family == 6 {
		netType = "ip6"
	}
	ips, err := bypass.Resolver().LookupIP(ctx, netType, host)
	if err != nil {
		var dnsErr *net.DNSError
		if errors.As(err, &dnsErr) && dnsErr.IsNotFound {
			return netip.Addr{}, errors.New("no_address")
		}
		if errors.Is(err, context.DeadlineExceeded) {
			return netip.Addr{}, errors.New("timeout")
		}
		return netip.Addr{}, errors.New("dns")
	}
	for _, raw := range ips {
		if ip, ok := netip.AddrFromSlice(raw); ok {
			ip = ip.Unmap()
			if (family == 4 && ip.Is4()) || (family == 6 && ip.Is6()) {
				return ip, nil
			}
		}
	}
	return netip.Addr{}, errors.New("no_address")
}

func readSMTPGreeting(r io.Reader) (int, string, error) {
	br := bufio.NewReader(io.LimitReader(r, smtpProbeMaxBanner))
	var firstLine string
	for lines := 0; lines < 16; lines++ {
		line, err := br.ReadString('\n')
		line = strings.TrimRight(line, "\r\n")
		if firstLine == "" && line != "" {
			firstLine = line
		}
		if len(line) >= 3 && isASCII3Digits(line[:3]) {
			code, _ := strconv.Atoi(line[:3])
			// RFC 5321 multiline reply uses '-' after the code; space or EOL terminates it.
			if len(line) == 3 || line[3] == ' ' {
				return code, firstLine, nil
			}
		}
		if err != nil {
			return 0, firstLine, err
		}
	}
	return 0, firstLine, errors.New("invalid_banner")
}

func isASCII3Digits(s string) bool {
	return len(s) == 3 && s[0] >= '0' && s[0] <= '9' && s[1] >= '0' && s[1] <= '9' && s[2] >= '0' && s[2] <= '9'
}
