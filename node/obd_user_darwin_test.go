package node

import (
	"slices"
	"testing"
)

func TestObdMacOpenHandlerArguments(t *testing.T) {
	for _, target := range []string{"/tmp/测试 文档.txt", "ob-fixture:note", "https://example.invalid/1", "/Applications/Fixture.app"} {
		args := []string{"--flag", `a "b"`, ""}
		if got := obdOpenArgs(target, args); !slices.Equal(got, append([]string{"-n", target, "--args"}, args...)) {
			t.Error(got)
		}
		if got := obdOpenArgs(target, nil); !slices.Equal(got, []string{target}) {
			t.Error(got)
		}
	}
	if got := obdOpenArgs("Demo", []string{"-a"}, "-a"); !slices.Equal(got, []string{"-n", "-a", "Demo", "--args", "-a"}) {
		t.Error(got)
	}
}
