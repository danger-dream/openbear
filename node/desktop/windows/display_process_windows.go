//go:build windows

package windesk

import (
	"bufio"
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"log"
	"os"
	"os/exec"
	"strings"
	"sync"
	"syscall"
	"time"

	"golang.org/x/sys/windows"
)

const (
	outputAbsent   = 41
	outputPresent  = 42
	outputMultiple = 43
	displayFailed  = "临时显示器未能启动，请检查 Windows 设备管理器中的显示适配器，或改用 RDP。"
)

// SetupAPI and display drivers can block in native code. This process owns the
// device, not the desktop worker. Losing the service pipe also ends its lease.
func displayProcess(work string) error {
	result, err := stageDisplayDriver(work)
	if err != nil {
		fmt.Println(result)
		return err
	}
	fmt.Println(result)
	proceed := func() error {
		var b [1]byte
		_, err := io.ReadFull(os.Stdin, b[:])
		return err
	}
	if err = proceed(); err != nil {
		return err
	}
	closeDevice, err := openDisplayDevice()
	if err != nil {
		return err
	}
	defer closeDevice()
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	if err = plugDisplay(ctx, func() error { fmt.Println("ready"); return proceed() }); err != nil {
		return err
	}
	fmt.Println("plugged")
	_, err = io.Copy(io.Discard, os.Stdin)
	return err
}

// Session zero cannot query the interactive display topology. Never treat a
// failed or cancelled probe as proof that the desktop has no outputs.
func (ms *managedSession) probeOutput(ctx context.Context, sid uint32) (uint32, error) {
	tok, err := duplicateSystemTokenForSession(sid)
	if err != nil {
		return 0, err
	}
	defer tok.Close()
	ms.mu.Lock()
	desk := ms.desktopName
	ms.mu.Unlock()
	proc, _, err := spawnProcessInSession(tok, `winsta0\`+desk, fmt.Sprintf(`"%s" desktop-worker --probe-output`, ms.exe))
	if err != nil {
		return 0, err
	}
	defer windows.CloseHandle(proc)
	for ctx.Err() == nil {
		st, err := windows.WaitForSingleObject(proc, 100)
		if err != nil {
			return 0, err
		}
		if st == windows.WAIT_OBJECT_0 {
			var code uint32
			if err = windows.GetExitCodeProcess(proc, &code); err != nil {
				return 0, err
			}
			if code < outputAbsent || code > outputMultiple {
				return 0, fmt.Errorf("output probe: %d", code)
			}
			return code, nil
		}
	}
	_ = windows.TerminateProcess(proc, 1)
	return 0, ctx.Err()
}

func (ms *managedSession) startDisplay(ctx context.Context, sid uint32, allowed func() bool) (func(), error) {
	work, err := os.MkdirTemp(ms.dataDir, "desktop-driver-")
	if err != nil {
		log.Printf("desktop: driver directory: %v", err)
		return nil, errors.New(driverStorage)
	}
	defer os.RemoveAll(work)
	var detail bytes.Buffer
	cmd := exec.Command(ms.exe, "desktop-worker", "--session-display", work)
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true}
	cmd.Stderr = &detail
	input, err := cmd.StdinPipe()
	if err != nil {
		return nil, errors.New(displayFailed)
	}
	output, err := cmd.StdoutPipe()
	if err != nil {
		input.Close()
		return nil, errors.New(displayFailed)
	}
	if err = cmd.Start(); err != nil {
		log.Printf("desktop: driver helper: %v", err)
		return nil, errors.New(displayFailed)
	}
	lines := make(chan string, 4)
	done := make(chan struct{})
	go func() {
		defer close(done)
		defer close(lines)
		scan := bufio.NewScanner(output)
		for scan.Scan() {
			lines <- scan.Text()
		}
		if err := cmd.Wait(); err != nil {
			log.Printf("desktop: display helper: %v %s", err, strings.TrimSpace(detail.String()))
		}
	}()
	closeLease := sync.OnceFunc(func() {
		input.Close()
		select {
		case <-done:
		case <-time.After(450 * time.Millisecond):
			_ = cmd.Process.Kill()
			select {
			case <-done:
			case <-time.After(500 * time.Millisecond):
				log.Print("desktop: waiting for Windows to finish closing the display helper")
			}
		}
	})
	keep := false
	defer func() {
		if !keep {
			closeLease()
		}
	}()
	tick := time.NewTicker(100 * time.Millisecond)
	defer tick.Stop()
	for {
		select {
		case <-ctx.Done():
			return nil, ctx.Err()
		case <-tick.C:
			if !allowed() {
				return nil, nil
			}
		case line, ok := <-lines:
			if !allowed() {
				return nil, nil
			}
			if !ok {
				return nil, errors.New(displayFailed)
			}
			switch line {
			case driverInvalid, driverStorage, driverSignature, driverPolicy, driverFailed:
				return nil, errors.New(line)
			case "staged", "reused", "ready", "plugged":
			default:
				return nil, errors.New(displayFailed)
			}
			state, e := ms.probeOutput(ctx, sid)
			if e != nil {
				log.Printf("desktop: checking outputs: %v", e)
				return nil, errors.New("无法确认当前桌面的显示状态，请重新连接或改用 RDP。")
			}
			if !allowed() || state == outputMultiple {
				return nil, nil
			}
			if line == "plugged" {
				keep = true
				return closeLease, nil
			}
			if state != outputAbsent {
				return nil, nil
			}
			if line != "ready" {
				log.Printf("desktop: display driver %s", line)
				ms.sendJSON(object{"t": "displayProgress", "message": "正在启用临时显示器…"})
			}
			if _, e = input.Write([]byte{1}); e != nil {
				return nil, errors.New(displayFailed)
			}
		}
	}
}
