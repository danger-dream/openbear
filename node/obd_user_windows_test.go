package node

import (
	"golang.org/x/sys/windows"
	"slices"
	"testing"
)

func TestObdShellLiteralArgs(t *testing.T) {
	for first, want := range map[string]string{
		`你好 "1"`:        `"你好 \"1\"" next`,
		`D:\Two Words\`: `"D:\Two Words\\" next`,
		"":              `"" next`,
		"--new-window":  `--new-window next`,
	} {
		if got := obdShellParams([]string{first, "next"}); got != want {
			t.Errorf("got %q, want %q", got, want)
		}
	}
}

func TestObdWindowsHandlerArguments(t *testing.T) {
	// A fake association, no access to the real registry, shell or desktop.
	const editor = `C:\Fixture App\open.exe`
	args := []string{`你好 "1"`, `D:\Two Words\`, "", "--new-window"}
	for _, test := range []struct {
		target, association string
		protocol            bool
	}{{`C:\Data\file.txt`, ".txt", false}, {"ob-demo:hello?x=1&y=2", "ob-demo", true}, {"https://example.invalid/download.exe", "https", true}} {
		for _, command := range [][]string{{editor, "-open", "%1", "%*"}, {editor, "-open", "%L"}} {
			found := false
			name, argv, err := obdWindowsTarget(obdOperation{App: test.target, Args: args}, func(assoc string, protocol bool) []string {
				found = true
				if assoc != test.association || protocol != test.protocol {
					t.Fatal(assoc, protocol)
				}
				return command
			})
			want := append([]string{"-open", test.target}, args...)
			if !found || err != nil || name != editor || !slices.Equal(argv, want) {
				t.Fatal(name, argv, err)
			}
			round, err := windows.DecomposeCommandLine(`"` + name + `" ` + obdShellParams(argv))
			if err != nil || !slices.Equal(round, append([]string{editor}, want...)) {
				t.Fatal(round, err)
			}
		}
	}
	for _, target := range []string{`D:\Apps\run.cmd`, `C:\Apps\run.bat`, `C:\Apps\open.lnk`, "Editor"} {
		items := []string{"--option", "a b"}
		name, got, err := obdWindowsTarget(obdOperation{App: target, Args: items}, nil)
		if name != target || !slices.Equal(items, got) || err != nil {
			t.Fatal(name, got, err)
		}
	}
	for _, command := range [][]string{nil, {editor, "--single-argument", "%1"}, {editor, "/fixed"}, {editor, "--open=%1"}, {`C:\Windows\System32\cmd.exe`, "/c", "%1"}} {
		if _, _, err := obdWindowsTarget(obdOperation{App: "note.txt", Args: args}, func(string, bool) []string { return command }); err != obdUnsupportedArgs {
			t.Fatal(command, err)
		}
	}
	if _, _, err := obdWindowsTarget(obdOperation{App: "test.cmd", Args: []string{"%USERPROFILE%"}}, nil); err != obdUnsupportedArgs {
		t.Fatal(err)
	}
	if name, argv, err := obdWindowsTarget(obdOperation{App: "note.txt"}, nil); err != nil || name != "note.txt" || argv != nil {
		t.Fatal(name, argv, err)
	}
}
