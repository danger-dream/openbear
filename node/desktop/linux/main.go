//go:build linux

package linuxdesk

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"strings"
	"sync/atomic"
	"syscall"
	"time"

	"openbear/node/desktop/transport"
)

const (
	legacyConfig    = "/etc/openbear-desktop/config.json"
	containerWorker = "/tmp/openbear-node-desktop"
)

type linuxConfig struct {
	Display         string `json:"display,omitempty"`
	XAuthority      string `json:"xauthority,omitempty"`
	DockerContainer string `json:"dockerContainer,omitempty"`
	DockerUser      string `json:"dockerUser,omitempty"`
}

func loadLinuxConfig(path string) (linuxConfig, error) {
	var cfg linuxConfig
	raw, err := os.ReadFile(path)
	if errors.Is(err, os.ErrNotExist) {
		raw, err = os.ReadFile(legacyConfig)
	}
	if errors.Is(err, os.ErrNotExist) {
		return cfg, nil
	}
	if err != nil {
		return cfg, err
	}
	err = json.Unmarshal(raw, &cfg)
	return cfg, err
}

func Worker(args []string) error {
	if len(args) == 1 && args[0] == "--viewport" {
		return guardDisplay()
	}
	flags := flag.NewFlagSet("desktop-worker", flag.ContinueOnError)
	display := flags.String("display", "", "X11 display")
	authority := flags.String("xauthority", "", "X11 authority file")
	probe := flags.Bool("check-display", false, "Check display access")
	encoder := flags.Bool("check-encoder", false, "Check the bundled encoder")
	if err := flags.Parse(args); err != nil {
		return err
	}
	if *display != "" {
		if err := os.Setenv("DISPLAY", *display); err != nil {
			return err
		}
	}
	if *authority != "" {
		if err := os.Setenv("XAUTHORITY", *authority); err != nil {
			return err
		}
	}
	if *probe {
		if !canReadScreen() {
			return errors.New("无法读取 X11 桌面")
		}
		return nil
	}
	encoderPath, cleanup, err := extractEncoder(compressedEncoder)
	if err != nil {
		return err
	}
	defer cleanup()
	if *encoder {
		return checkEncoder(context.Background(), encoderPath)
	}
	runLinuxWorker(encoderPath)
	return nil
}

func detectHostX11Display() string {
	if d := os.Getenv("DISPLAY"); d != "" {
		return d
	}
	entries, err := os.ReadDir("/tmp/.X11-unix")
	if err == nil {
		for _, e := range entries {
			if strings.HasPrefix(e.Name(), "X") {
				return ":" + strings.TrimPrefix(e.Name(), "X")
			}
		}
	}
	return ""
}

func detectHostXAuthority() string {
	if p := os.Getenv("XAUTHORITY"); p != "" {
		if _, err := os.Stat(p); err == nil {
			return p
		}
	}
	patterns := []string{
		"/run/user/*/gdm/Xauthority",
		"/run/user/*/xauth_*",
		"/home/*/.Xauthority",
		"/root/.Xauthority",
	}
	for _, pat := range patterns {
		matches, _ := filepath.Glob(pat)
		for _, m := range matches {
			if st, err := os.Stat(m); err == nil && !st.IsDir() {
				return m
			}
		}
	}
	return ""
}

func dockerProbe(ctx context.Context, args ...string) ([]byte, error) {
	cmd := exec.CommandContext(ctx, "docker", args...)
	cmd.WaitDelay = 150 * time.Millisecond
	return cmd.Output()
}

func dockerContainerRunning(ctx context.Context, name string) bool {
	if name == "" {
		return false
	}
	out, err := dockerProbe(ctx, "inspect", "-f", "{{.State.Running}}", name)
	return err == nil && strings.TrimSpace(string(out)) == "true"
}

func dockerContainerHasX11(ctx context.Context, name string) bool {
	if !dockerContainerRunning(ctx, name) {
		return false
	}
	out, err := dockerProbe(ctx, "exec", name, "sh", "-c", "ls /tmp/.X11-unix/X* 2>/dev/null | head -n 1")
	return err == nil && strings.TrimSpace(string(out)) != ""
}

func autoDetectX11Container(ctx context.Context) (container, user string) {
	if _, err := exec.LookPath("docker"); err != nil {
		return "", ""
	}
	out, err := dockerProbe(ctx, "ps", "--filter", "label=openbear.desktop=true", "--format", "{{.Names}}")
	if err != nil {
		return "", ""
	}
	for _, name := range strings.Fields(string(out)) {
		if dockerContainerHasX11(ctx, name) {
			uOut, uErr := dockerProbe(ctx, "exec", name, "sh", "-c", "stat -c '%U' /tmp/.X11-unix/X* 2>/dev/null | head -n 1")
			u := "root"
			if uErr == nil && strings.TrimSpace(string(uOut)) != "" {
				u = strings.TrimSpace(string(uOut))
			}
			return name, u
		}
	}
	return "", ""
}

func resolveLinuxTarget(ctx context.Context, cfg linuxConfig) (display, xauth, container, user string, ok bool, detail string) {
	if cfg.DockerContainer != "" {
		u := cfg.DockerUser
		if u == "" {
			u = "lab"
		}
		if dockerContainerHasX11(ctx, cfg.DockerContainer) {
			return "", "", cfg.DockerContainer, u, true, "隔离 X11 容器 (" + cfg.DockerContainer + ")"
		}
		return "", "", cfg.DockerContainer, u, false, "X11 容器 " + cfg.DockerContainer + " 未运行或无 X11 会话"
	}
	d := cfg.Display
	if d == "" {
		d = detectHostX11Display()
	}
	if d != "" {
		xa := cfg.XAuthority
		if xa == "" {
			xa = detectHostXAuthority()
		}
		return d, xa, "", "", true, "宿主机 X11 (" + d + ")"
	}
	if c, u := autoDetectX11Container(ctx); c != "" {
		return "", "", c, u, true, "隔离 X11 容器 (" + c + ")"
	}
	return "", "", "", "", false, "未检测到宿主机或容器中的 X11 桌面"
}

func ensureContainerWorker(ctx context.Context, exe, container string) error {
	contents, err := os.ReadFile(exe)
	if err != nil {
		return err
	}
	sum := fmt.Sprintf("%x", sha256.Sum256(contents))
	const check = `test ! -L "$1" && test -f "$1" && test "$(stat -c %u:%a "$1")" = 0:755 && sha256sum "$1"`
	out, err := dockerProbe(ctx, "exec", container, "sh", "-c", check, "sh", containerWorker)
	if err == nil && strings.HasPrefix(string(out), sum+" ") {
		return nil
	}
	// Only manage the files as container root. Never chmod a shared /tmp path in place.
	const install = `tmp=$(mktemp "$1.XXXXXXXXXX")
trap 'rm -f "$tmp"' EXIT
cat > "$tmp"
hash=$(sha256sum "$tmp")
test "${hash%% *}" = "$2"
chmod 755 "$tmp"
mv -fT "$tmp" "$1"`
	cmd := exec.CommandContext(ctx, "docker", "exec", "-i", "-u", "0", container, "sh", "-ec", install, "sh", containerWorker, sum)
	cmd.WaitDelay = 150 * time.Millisecond
	cmd.Stdin = bytes.NewReader(contents)
	if out, err := cmd.CombinedOutput(); err != nil {
		return fmt.Errorf("无法将桌面组件复制到容器: %w (%s)", err, strings.TrimSpace(string(out)))
	}
	return nil
}

// Use a short-lived process: X11 reads can block, and DISPLAY/XAUTHORITY
// must be identical to the worker's without changing the daemon's environment.
func workerDisplay(ctx context.Context, exe, display, xauth, container, user string) bool {
	if container != "" {
		return exec.CommandContext(ctx, "docker", "exec", "-u", user, container, containerWorker, "desktop-worker", "--check-display").Run() == nil
	}
	return exec.CommandContext(ctx, exe, "desktop-worker", "--check-display", "--display", display, "--xauthority", xauth).Run() == nil
}

func Options(configPath string) transport.ServeOptions {
	exe, exeErr := os.Executable()
	hostName, _ := os.Hostname()
	return transport.ServeOptions{
		Status: func(sctx context.Context) transport.StatusReport {
			cfg, err := loadLinuxConfig(configPath)
			if exeErr != nil || err != nil {
				return transport.StatusReport{State: "error", Reason: "config", Detail: "无法读取桌面配置"}
			}
			d, xa, container, _, ok, detail := resolveLinuxTarget(sctx, cfg)
			if ok && container == "" && !workerDisplay(sctx, exe, d, xa, "", "") {
				ok = false
				detail = "无法读取 X11 桌面，请检查显示器和登录授权。"
			}
			if sctx.Err() != nil {
				return transport.StatusReport{State: "unavailable", Reason: "timeout", Detail: "桌面检测超时，请稍后重试"}
			}
			if !ok {
				return transport.StatusReport{State: "no_display", Reason: "no_display", Detail: detail}
			}
			return transport.StatusReport{State: "ready", Ready: true, Installed: true, Running: true, Version: transport.Version, Platform: "linux", Detail: detail}
		},
		Capabilities: func() transport.Envelope {
			env := transport.Envelope{"version": transport.Version}
			if hostName != "" {
				env["name"] = hostName
			}
			return env
		},
		OpenSession: func(wctx context.Context, wantControl bool) (*transport.WorkerSession, bool, error) {
			if exeErr != nil {
				return nil, false, exeErr
			}
			cfg, err := loadLinuxConfig(configPath)
			if err != nil {
				return nil, false, err
			}
			d, xa, container, user, ok, detail := resolveLinuxTarget(wctx, cfg)
			if !ok {
				return nil, false, errors.New(detail)
			}
			var cmd *exec.Cmd
			if container != "" {
				if err := ensureContainerWorker(wctx, exe, container); err != nil {
					return nil, false, err
				}
				if !workerDisplay(wctx, exe, d, xa, container, user) {
					return nil, false, errors.New("容器中的图形会话未就绪")
				}
				args := []string{"exec", "-i"}
				if user != "" {
					args = append(args, "-u", user)
				}
				args = append(args, container, containerWorker, "desktop-worker")
				cmd = exec.Command("docker", args...)
			} else {
				args := []string{"desktop-worker"}
				if d != "" {
					args = append(args, "--display", d)
				}
				if xa != "" {
					args = append(args, "--xauthority", xa)
				}
				cmd = exec.Command(exe, args...)
			}
			if err := wctx.Err(); err != nil {
				return nil, false, err
			}
			cmd.Stderr = os.Stderr
			in, err := cmd.StdinPipe()
			if err != nil {
				return nil, false, err
			}
			out, err := cmd.StdoutPipe()
			if err != nil {
				_ = in.Close()
				return nil, false, err
			}
			if err := cmd.Start(); err != nil {
				_ = in.Close()
				_ = out.Close()
				return nil, false, err
			}
			return &transport.WorkerSession{
				In:  in,
				Out: out,
				Finish: func() {
					_ = in.Close()
					timer := time.AfterFunc(2*time.Second, func() { _ = cmd.Process.Kill() })
					_ = cmd.Wait()
					timer.Stop()
				},
			}, wantControl, nil
		},
	}
}

// FFmpeg also restarts for quality changes on the same display. Keep
// accepting the real key/button releases while the new encoder starts.
func restartVideoInputs(reason string, ready bool, release func()) bool {
	if reason == "idr" || reason == "quality" {
		return ready
	}
	release()
	return false
}

// Allow X11's full selection timeout without blocking control or video.
// The viewer also budgets two seconds for the round trip.
type viewerClipboard struct {
	cancel context.CancelFunc
	reply  <-chan packet
}

func (c *viewerClipboard) clear() {
	if c.cancel != nil {
		c.cancel()
	}
	*c = viewerClipboard{}
}

func (c *viewerClipboard) request(ctx context.Context, id uint64, read func(context.Context) (string, error)) {
	c.clear()
	result := make(chan packet, 1)
	child, cancel := context.WithTimeout(ctx, 10*time.Second)
	c.cancel, c.reply = cancel, result
	go func() {
		defer cancel()
		text, err := read(child)
		if err != nil {
			if child.Err() == context.DeadlineExceeded {
				err = errors.New("读取 X11 剪贴板超时，请重试")
			}
			if id != 0 {
				result <- statusPacket(ctx, object{"t": "clip", "clipId": id, "message": err.Error()})
			} else {
				result <- errorPacket(ctx, err.Error())
			}
			return
		}
		result <- statusPacket(ctx, object{"t": "clip", "text": text, "clipId": id})
	}()
}

func runLinuxWorker(encoderPath string) {
	ctx, stop := context.WithCancelCause(context.Background())
	out := startWireOut(ctx, stop, os.Stdout)
	cmds := make(chan message, 8)
	go readMessages(ctx, stop, os.Stdin, cmds)

	sigCh := make(chan os.Signal, 2)
	signal.Notify(sigCh, os.Interrupt, syscall.SIGTERM)
	go func() {
		select {
		case <-sigCh:
			stop(io.EOF)
		case <-ctx.Done():
		}
	}()

	display := os.Getenv("DISPLAY")
	if display == "" {
		display = detectHostX11Display()
		if display != "" {
			_ = os.Setenv("DISPLAY", display)
		}
	}
	x, err := openX11(display)
	if err != nil {
		stop(err)
		<-out.done
		return
	}
	defer x.Close()

	monitors := x.Monitors()
	if len(monitors) == 0 {
		stop(errors.New("没有可用的 X11 显示器"))
		<-out.done
		return
	}

	var frameSeq atomic.Uint64
	var vctx, actx context.Context
	var cancelVideo, cancelAudio context.CancelFunc
	var videoCh chan videoEvent
	var audioCh chan []byte
	var card *statsCard
	var monIdx, outW, outH, curFPS, curKbps int
	var guard sizeGuard
	defer guard.close()
	var control, audioOn, screenReady, paused bool
	var clipboard viewerClipboard
	defer clipboard.clear()
	var encoder string
	audioCap := audioAvailable()
	cursors := newCursorWatch(x)
	var lastPointer pointer
	var pointerSent bool
	drawMouse := true
	tick := time.NewTicker(cursorEvery)
	defer tick.Stop()

	defer func() {
		if cancelVideo != nil {
			cancelVideo()
		}
		if cancelAudio != nil {
			cancelAudio()
		}
		x.ReleaseAll()
	}()

	sendDisplay := func() {
		if encoder == "" {
			return
		}
		out.send(statusPacket(vctx, object{
			"t":        "display",
			"monitors": monitors,
			"monitor":  monIdx,
			"width":    outW,
			"height":   outH,
			"encoder":  encoder,
			"audio":    audioCap,
			"control":  x.hasXTest,
			"viewport": monitors[monIdx].output != 0,
		}), stop)
	}

	startVideo := func(reason string) {
		screenReady = restartVideoInputs(reason, screenReady, x.ReleaseAll)
		if cancelVideo != nil {
			cancelVideo()
		}
		videoCh = nil
		encoder = ""
		if paused {
			return
		}
		vctx, cancelVideo = context.WithCancel(ctx)
		videoCh = make(chan videoEvent, 1)
		go captureLinuxVideo(vctx, encoderPath, x, monitors[monIdx], outW, outH, curFPS, curKbps, drawMouse, &frameSeq, videoCh)
	}

	startAudio := func(enable bool) {
		if cancelAudio != nil {
			cancelAudio()
			cancelAudio = nil
		}
		audioCh = nil
		audioOn = enable
		if enable && audioCap && !paused {
			actx, cancelAudio = context.WithCancel(ctx)
			audioCh = make(chan []byte, 4)
			go captureLinuxAudio(actx, audioCh)
		}
	}

	for ctx.Err() == nil {
		select {
		case <-ctx.Done():
			break
		case reply := <-clipboard.reply:
			clipboard.clear()
			if control && !paused {
				out.send(reply, stop)
			}
		case <-x.stopSharing:
			stop(errors.New("本机已停止共享"))
		case <-tick.C:
			if cursors == nil || encoder == "" {
				continue
			}
			p, ok := cursors.read(monitors[monIdx])
			// Only x11grab draws the pointer into the image.
			p.Drawn = drawMouse && strings.HasPrefix(encoder, "X11-SHM")
			if ok && (!pointerSent || p != lastPointer) && out.trySend(cursorPacket(vctx, p, lastPointer, !pointerSent)) {
				lastPointer, pointerSent = p, true
			}
		case m := <-cmds:
			switch m.Type {
			case "disconnect":
				guard.hold()
				out.send(statusPacket(ctx, object{"t": "disconnectAck"}), stop)
			case "pause":
				if m.Paused == nil || paused == *m.Paused {
					continue
				}
				paused = *m.Paused
				clipboard.clear()
				pointerSent = false
				if curFPS != 0 {
					startAudio(audioOn)
					startVideo(m.Type)
				}
			case "metrics":
				if card != nil {
					card.draw(x.conn, monitors[monIdx], m.Metrics, outW, outH)
				}
			case "config":
				if !m.validConfig() || *m.Monitor >= len(monitors) {
					stop(errors.New("配置参数无效"))
					continue
				}
				idx := *m.Monitor
				nextControl := *m.Control && x.hasXTest
				selected := monitors[idx].output
				req := sizeRequest{}
				if nextControl {
					req = sizeRequest{Output: selected, Viewport: m.Viewport}
				}
				resized := guard.update(req)
				if resized {
					monitors = x.Monitors()
					idx = 0
					for i, mon := range monitors {
						if mon.output == selected {
							idx = i
							break
						}
					}
				}
				w, h := monitors[idx].scaledSize(m.Height)
				// The image shows the pointer only to a viewer watching.
				targetChanged := resized || videoCh == nil || idx != monIdx || w != outW || h != outH || drawMouse == nextControl
				changed := targetChanged || m.FPS != curFPS || m.Kbps != curKbps
				if !changed && !*m.Control {
					x.ReleaseAll()
				}
				monIdx, outW, outH, curFPS, curKbps = idx, w, h, m.FPS, m.Kbps
				if card == nil {
					card, err = x.newCard()
					if err != nil {
						stop(fmt.Errorf("无法显示会话统计：%w", err))
						continue
					}
				}
				card.draw(x.conn, monitors[idx], m.Metrics, w, h)
				control = nextControl
				if !control {
					clipboard.clear()
				}
				drawMouse = !control
				if *m.Audio != audioOn {
					startAudio(*m.Audio)
				}
				if changed && !targetChanged && control {
					startVideo("quality")
				} else if changed {
					startVideo(m.Type)
				} else {
					sendDisplay()
				}
			case "release":
				x.ReleaseAll()
			case "idr":
				if videoCh != nil && screenReady && encoder != "" {
					startVideo(m.Type)
				}
			default:
				if !control || !screenReady || !m.validInput() {
					continue
				}
				mon := monitors[monIdx]
				switch m.Type {
				case "move":
					x.Move(mon, *m.X, *m.Y)
				case "button":
					x.Move(mon, *m.X, *m.Y)
					x.Button(*m.Button, *m.Down)
				case "wheel":
					x.Move(mon, *m.X, *m.Y)
					x.Wheel(m.DX, m.DY)
				case "key":
					x.Key(m.Code, *m.Down)
				case "text":
					if err := x.TypeText(*m.Text); err != nil {
						out.send(errorPacket(ctx, err.Error()), stop)
					}
				case "clipSet":
					if err := x.SetClipboard(*m.Text); err != nil {
						out.send(errorPacket(ctx, err.Error()), stop)
					}
				case "clipGet":
					clipboard.request(ctx, m.ClipID, x.GetClipboard)
				}
			}
		case ev, ok := <-videoCh:
			if !ok {
				if outH > 720 || curFPS > 20 {
					outW, outH = monitors[monIdx].scaledSize(720)
					curFPS = min(curFPS, 20)
					curKbps = min(curKbps, 2800)
					out.send(errorPacket(ctx, "视频编码异常，已自动降至 720p / 20 fps 重试"), stop)
					startVideo("failure")
					continue
				}
				stop(errors.New("X11 视频采集或 libx264 编码失败，请检查 DISPLAY 与 ffmpeg"))
				continue
			}
			screenReady = true
			if encoder != ev.encoder {
				encoder = ev.encoder
				sendDisplay()
			}
			out.send(packet{kind: videoKind, data: ev.data, ctx: vctx}, stop)
		case pcm, ok := <-audioCh:
			if !ok {
				audioCh = nil
				continue
			}
			if audioOn && encoder != "" {
				out.send(packet{kind: audioKind, data: pcm, ctx: actx}, stop)
			}
		}
	}
	<-out.done
}
