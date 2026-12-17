package node

import (
	"bytes"
	"os"
	"regexp"
	"sort"
)

// Credentials the controller hands a command as environment variables. Their
// values are masked in what the command prints, and never written to disk.

var envName = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]{0,63}$`)

const envMax = 16

func validEnv(env map[string]string) bool {
	if len(env) > envMax {
		return false
	}
	for k := range env {
		if !envName.MatchString(k) {
			return false
		}
	}
	return true
}

func envNames(env map[string]string) []string {
	names := make([]string, 0, len(env))
	for k := range env {
		names = append(names, k)
	}
	sort.Strings(names)
	return names
}

// withEnv adds env to base, or to this process's environment when base is nil
// (exec uses the last value of a repeated key).
func withEnv(base []string, env map[string]string) []string {
	if len(env) == 0 {
		return base
	}
	if base == nil {
		base = os.Environ()
	}
	out := append([]string(nil), base...)
	for _, k := range envNames(env) {
		out = append(out, k+"="+env[k])
	}
	return out
}

type secretMask struct {
	pairs   [][2][]byte
	carry   []byte
	covered int
}

// newSecretMask is nil when env has no nonempty values.
func newSecretMask(env map[string]string) *secretMask {
	m := &secretMask{}
	for _, k := range envNames(env) {
		if v := env[k]; v != "" {
			m.pairs = append(m.pairs, [2][]byte{[]byte(v), []byte("[凭据:" + k + "]")})
		}
	}
	if len(m.pairs) == 0 {
		return nil
	}
	sort.SliceStable(m.pairs, func(i, j int) bool { return len(m.pairs[i][0]) > len(m.pairs[j][0]) })
	return m
}

// Match the original bytes, including overlaps inside an already covered range.
func (m *secretMask) scan(data []byte, limit, covered int) ([]byte, int) {
	var result []byte
	for i := 0; i < limit; i++ {
		for _, pr := range m.pairs {
			end := i + len(pr[0])
			if end <= covered {
				break
			}
			if !bytes.HasPrefix(data[i:], pr[0]) {
				continue
			}
			if i > covered {
				result = append(result, data[covered:i]...)
			}
			result = append(result, pr[1]...)
			covered = end
			break
		}
	}
	if result == nil && covered == 0 {
		return data[:limit], 0
	}
	if covered < limit {
		result = append(result, data[covered:limit]...)
	}
	return result, max(0, covered-limit)
}

func (m *secretMask) String(s string) string {
	if m == nil || s == "" {
		return s
	}
	data, _ := m.scan([]byte(s), len(s), 0)
	return string(data)
}

func (m *secretMask) feed(p []byte) []byte {
	data := append(m.carry, p...)
	limit := max(0, len(data)-len(m.pairs[0][0])+1)
	out, covered := m.scan(data, limit, m.covered)
	m.carry = bytes.Clone(data[limit:])
	m.covered = covered
	return out
}

func (m *secretMask) drain() []byte {
	out, _ := m.scan(m.carry, len(m.carry), m.covered)
	m.carry = nil
	m.covered = 0
	return out
}
