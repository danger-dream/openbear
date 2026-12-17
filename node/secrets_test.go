package node

import (
	"strings"
	"testing"
)

func TestSecretMaskHoldsAPossibleStartUntilTheNextChunk(t *testing.T) {
	m := newSecretMask(map[string]string{"TOKEN": "s3cr3t-value", "PORT": "22"})
	got := string(m.feed([]byte("abc s3cr"))) + string(m.feed([]byte("3t-value def s3"))) + string(m.drain())
	if got != "abc [凭据:TOKEN] def s3" {
		t.Fatalf("masked stream: %q", got)
	}
	if s := m.String("port 22, s3cr3t-value"); s != "port [凭据:PORT], [凭据:TOKEN]" {
		t.Fatalf("masked text: %q", s)
	}
	if newSecretMask(map[string]string{"PORT": "22"}) == nil {
		t.Fatal("even short values must be masked")
	}
}

func TestEnvNamesAreChecked(t *testing.T) {
	if !validEnv(map[string]string{"GITEA_PW": "x", "_a1": "y"}) || validEnv(map[string]string{"1BAD": "x"}) || validEnv(map[string]string{"A-B": "x"}) {
		t.Fatal("environment names are not checked")
	}
	if env := withEnv([]string{"A=1"}, map[string]string{"B": "2"}); len(env) != 2 || env[1] != "B=2" {
		t.Fatalf("withEnv: %v", env)
	}
}

func TestSecretMaskOverlaps(t *testing.T) {
	env := map[string]string{"A": "abcd", "B": "abcdefgh", "C": "ghijk", "D": "22"}
	raw := []byte("x abcdefghijk 22 abcd")
	for i := 0; i <= len(raw); i++ {
		m := newSecretMask(env)
		if got := string(m.feed(raw[:i])) + string(m.feed(raw[i:])) + string(m.drain()); got != "x [凭据:B][凭据:C] [凭据:D] [凭据:A]" {
			t.Fatalf("cut %d: %q", i, got)
		}
	}
}

func TestMaskBeforeCapping(t *testing.T) {
	c := capped{mask: newSecretMask(map[string]string{"KEY": "no_part_visible"})}
	c.Write([]byte(strings.Repeat(".", execOutputHead-8) + "no_part_"))
	c.Write([]byte("visible" + strings.Repeat("!", execOutputLimit)))
	c.finish()
	if !c.truncated() || strings.Contains(c.String(), "no_part") {
		t.Fatal("clipping exposed an unmasked fragment")
	}
}
