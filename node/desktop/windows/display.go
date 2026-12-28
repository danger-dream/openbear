package windesk

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"time"
)

const releaseVirtual = "_realOutput"

var errRealOutput = errors.New("Windows 已恢复其他显示输出")

const requestDisplay = "_needDisplay"
const displayTimeout = "准备临时显示器超时。请稍后重试，重连时会先检查驱动是否已安装；也可以改用 RDP。"

var errMissingDisplay = errors.New("Windows 没有活动显示输出")

func disconnectedOutput(m monitor) bool {
	name := strings.TrimSuffix(m.Name, "（主屏）")
	return strings.EqualFold(strings.TrimPrefix(name, `\\.\`), "WinDisc")
}

func multipleOutputs(monitors []monitor) bool {
	found := false
	for _, m := range monitors {
		if m.Width < 2 || m.Height < 2 || disconnectedOutput(m) {
			continue
		}
		if found {
			return true
		}
		found = true
	}
	return false
}

// Windows can enumerate WinDisc at the last desktop size without a single
// attached target. An actual monitor always wins, even when its image is black.
func missingOutput(monitors []monitor, paths uint32, known bool) bool {
	if known && paths != 0 {
		return false
	}
	for _, m := range monitors {
		if !disconnectedOutput(m) {
			return false
		}
	}
	return known || len(monitors) > 0
}

// Only bounds the warm-up of a device we just created. A black picture is
// never evidence that a display is missing. GDI's fourth byte is padding.
func hasColor(bgra []byte) bool {
	for i := 0; i+3 < len(bgra); i += 4 {
		if bgra[i]|bgra[i+1]|bgra[i+2] != 0 {
			return true
		}
	}
	return false
}

// A transient disconnect during a resolution or desktop change isn't a reason
// to install a device. Conversely, wait for a new output to settle before using it.
func waitOutput(ctx context.Context, creating bool, missing func() bool) error {
	if !creating && !missing() {
		return nil
	}
	deadline := time.Now().Add(9 * time.Second)
	var since time.Time
	for {
		if err := ctx.Err(); err != nil {
			return err
		}
		now := time.Now()
		absent := missing()
		if !creating && !absent {
			return nil
		}
		if creating && absent {
			since = time.Time{}
		} else if since.IsZero() {
			since = now
		} else if now.Sub(since) >= 600*time.Millisecond {
			if creating {
				return nil
			}
			return errMissingDisplay
		}
		if now.After(deadline) {
			return errMissingDisplay
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(100 * time.Millisecond):
		}
	}
}

// A running temporary display is itself an active output. Look for a
// second usable one on consecutive probes, not just the loss of all outputs.
func watchOutput(ctx context.Context, stop context.CancelCauseFunc, ticks <-chan time.Time, temporary bool, probe func() (bool, bool)) {
	var hadOther bool
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticks:
			missing, multiple := probe()
			if temporary && multiple && hadOther {
				stop(errRealOutput)
				return
			}
			hadOther = multiple
			if missing {
				if err := waitOutput(ctx, false, func() bool { absent, _ := probe(); return absent }); err != nil {
					stop(err)
					return
				}
			}
		}
	}
}

// The helper already owns a live device on return. Every exit must close
// it unless the session atomically accepted responsibility under its lock.
func finishDisplay(ctx context.Context, closeDisplay func(), err error, allowed func() bool, adopt func(func()) bool) error {
	defer func() {
		if closeDisplay != nil {
			closeDisplay()
		}
	}()
	if !allowed() {
		return nil
	}
	if ctx.Err() != nil {
		return errors.New(displayTimeout)
	}
	if err != nil || closeDisplay == nil {
		return err
	}
	if adopt(closeDisplay) {
		closeDisplay = nil
	}
	return nil
}

func displayControl(config []byte) bool {
	var m message
	return json.Unmarshal(config, &m) == nil && m.Type == "config" && m.validConfig() && *m.Control
}

func primaryConfig(config []byte) []byte {
	var m map[string]json.RawMessage
	if json.Unmarshal(config, &m) != nil || m == nil {
		return config
	}
	m["monitor"] = json.RawMessage(`0`)
	b, _ := json.Marshal(m)
	return b
}
