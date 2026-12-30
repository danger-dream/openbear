package windesk

import (
	"golang.org/x/sys/windows/registry"
	"testing"
)

// Pure policy table, never reads system state or invokes SendSAS.
func TestServiceSASPolicyValues(t *testing.T) {
	for _, v := range []uint64{0, 1, 2, 3, 4} {
		if ok := (serviceSASPolicy(v, registry.DWORD, nil) == nil); ok != (v == 1 || v == 3) {
			t.Error(v, ok)
		}
	}
	if serviceSASPolicy(1, registry.QWORD, nil) == nil || serviceSASPolicy(1, registry.DWORD, registry.ErrNotExist) == nil {
		t.Fatal("missing/incorrect policy treated as enabled")
	}
}
