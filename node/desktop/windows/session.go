package windesk

import (
	"context"
	"errors"
	"strings"
	"time"

	"openbear/node/desktop/transport"
)

const retrySoftware = "_retrySoftware"

var (
	errRetrySoftware  = errors.New("硬件采集未能停止，需要切换到软件采集")
	errCaptureTimeout = errors.New("桌面采集无响应，请检查显示器或显卡驱动后重新连接")
)

// A single event loop owns configuration, key/button state and the active
// stream generations. Live IDR and bitrate changes take effect without restarting the encoder.
type session struct {
	monitors    []monitor
	software    bool
	hold, adopt func()
	resize      func(monitor, transport.Viewport, func()) ([]monitor, monitor)
	in          inputs
	mode        func(bool)
	metrics     func(videoSpec, [5]string)
	clipboard   func(context.Context, message) (string, error)
	video       func(context.Context, videoSpec, bool, chan<- videoFrame)
	forceIDR    func()
	audio       func(context.Context, bool, chan<- audioEvent)
	// cursor reads the system pointer on a monitor for the viewer; hide
	// takes the system's own pointer out of sight while the viewer drives a
	// desktop whose captured image carries it (embedded, pointer.go).
	cursor   func(monitor) (pointer, bool)
	hide     func(bool)
	embedded func() bool
}

func (s *session) run(ctx context.Context, stop context.CancelCauseFunc, commands <-chan message, out *output) {
	var spec videoSpec
	var viewport transport.Viewport
	var mode *captureMode
	var index int
	var video chan videoFrame
	var videoDone chan struct{}
	var audio chan audioEvent
	var vctx, actx context.Context
	var cancelVideo, cancelAudio context.CancelFunc
	var encoder string
	var control, screenReady, audioOn, audioCap, audioProbed, paused bool
	var lastInputError, lastProgress, requested time.Time
	var lastPointer pointer
	var pointerSent, hidden bool
	tick := time.NewTicker(cursorEvery)
	defer tick.Stop()
	defer func() {
		if hidden {
			s.hide(false)
		}
		if cancelVideo != nil {
			cancelVideo()
		}
		s.in.release()
		if cancelAudio != nil {
			cancelAudio()
		}
	}()
	send := func(p packet) { out.send(p, stop) }
	display := func() {
		if encoder == "" {
			return
		}
		send(status(vctx, object{"t": "display", "monitors": s.monitors, "monitor": index,
			"width": spec.width, "height": spec.height, "encoder": encoder, "audio": audioCap, "control": true, "viewport": s.resize != nil}))
	}
	stopVideo := func() {
		if cancelVideo != nil {
			cancelVideo()
		}
		if videoDone != nil {
			// Ensure previous DXGI OutputDuplication & MF MFT fully release before re-acquiring.
			select {
			case <-videoDone:
			case <-time.After(1500 * time.Millisecond):
				// A native driver call cannot be cancelled. Let the service replace
				// this worker rather than accumulating blocked encoder threads.
				if s.software {
					stop(errCaptureTimeout)
				} else {
					stop(errRetrySoftware)
				}
			}
		}
		videoDone = nil
		video = nil
		encoder = ""
	}
	startVideo := func(software bool) {
		s.in.release()
		screenReady, pointerSent = false, false
		stopVideo()
		if paused || ctx.Err() != nil {
			return
		}
		vctx, cancelVideo = context.WithCancel(ctx)
		video = make(chan videoFrame, 1)
		doneCh := make(chan struct{})
		videoDone = doneCh
		encoder = ""
		localSpec := spec
		s.software = software
		localCh, localCtx := video, vctx
		lastProgress, requested = time.Now(), time.Time{}
		mode.verified.Store(false)
		go func() {
			defer close(doneCh)
			s.video(localCtx, localSpec, software, localCh)
		}()
	}
	requestFrame := func() {
		if video != nil && s.forceIDR != nil {
			if requested.IsZero() && screenReady {
				requested = time.Now()
			}
			s.forceIDR()
		}
	}
	startAudio := func(enabled bool) {
		if s.audio == nil {
			return
		}
		if cancelAudio != nil {
			cancelAudio()
		}
		audioOn = enabled
		audio = nil
		if paused {
			return
		}
		actx, cancelAudio = context.WithCancel(ctx)
		audioProbed = false
		audio = make(chan audioEvent, 4)
		go s.audio(actx, audioOn, audio)
	}
	for ctx.Err() == nil {
		select {
		case <-ctx.Done():
			return
		case now := <-tick.C:
			if video != nil {
				if screenReady && mode.verified.Swap(false) {
					lastProgress = now
				}
				switch {
				case !requested.IsZero() && now.Sub(requested) >= 1500*time.Millisecond,
					!screenReady && now.Sub(lastProgress) >= 5*time.Second:
					if s.software {
						s.in.release()
						stop(errCaptureTimeout)
						return
					}
					startVideo(true)
					continue
				case screenReady && requested.IsZero() && now.Sub(lastProgress) >= 2*time.Second:
					requestFrame()
				}
			}
			if s.hide != nil && s.embedded != nil {
				if want := control && screenReady && s.embedded(); want != hidden {
					s.hide(want)
					hidden = want
				}
			}
			if s.cursor == nil || encoder == "" {
				continue
			}
			p, ok := s.cursor(spec.monitor)
			// Watching, GDI draws the pointer into the image, and so does the
			// system where it has no hardware cursor.
			p.Drawn = !control && (strings.HasPrefix(encoder, "GDI") || (s.embedded != nil && s.embedded()))
			if ok && (!pointerSent || p != lastPointer) {
				if out.trySend(cursorPacket(vctx, p, lastPointer, !pointerSent)) {
					lastPointer, pointerSent = p, true
				}
			}
		case m := <-commands:
			if ctx.Err() != nil {
				return
			}
			switch m.Type {
			case "disconnect":
				if s.hold != nil {
					s.hold()
				}
				send(status(ctx, object{"t": "disconnectAck"}))
			case "pause":
				if m.Paused == nil || paused == *m.Paused {
					continue
				}
				paused = *m.Paused
				screenReady, pointerSent = false, false
				s.in.release()
				if mode != nil {
					startAudio(audioOn)
					startVideo(s.software)
				}
			case "metrics":
				if s.metrics != nil && video != nil {
					s.metrics(spec, m.Metrics)
				}
			case "config":
				if !m.validConfig() || *m.Monitor >= len(s.monitors) {
					stop(errors.New("共享参数或屏幕编号无效，请重新选择屏幕、清晰度和帧率"))
					return
				}
				idx := *m.Monitor
				target := m.Viewport
				if !*m.Control || !target.Valid() {
					target = transport.Viewport{}
				}
				first := mode == nil && s.adopt != nil
				if first {
					s.adopt()
				}
				if s.resize != nil && (first || target != viewport || idx != index && target.Valid()) {
					viewport = target
					selected := s.monitors[idx]
					list, virtual := s.resize(selected, target, func() {
						if video == nil {
							return
						}
						s.in.release()
						stopVideo()
						video = nil
					})
					if len(list) != 0 && virtual.Width > 0 && virtual.Height > 0 {
						s.monitors, s.in.virtual = list, virtual
						idx = 0
						for i, mon := range list {
							if mon.Name == selected.Name {
								idx = i
								break
							}
						}
					}
				}
				next := newVideoSpec(s.monitors[idx], m)
				newScreen := video == nil || index != idx
				geomOrFpsChanged := newScreen || next.width != spec.width || next.height != spec.height || next.fps != spec.fps
				if geomOrFpsChanged {
					mode = new(captureMode)
				}
				next.mode = mode
				mode.control.Store(*m.Control)
				mode.kbps.Store(int32(next.kbps))
				if geomOrFpsChanged || !*m.Control {
					s.in.release()
				}
				control = *m.Control
				if s.mode != nil {
					s.mode(control)
				}
				index, spec = idx, next
				if s.metrics != nil {
					s.metrics(spec, m.Metrics)
				}
				if actx == nil || audioOn != *m.Audio || (audio == nil && (audioOn || !audioCap)) {
					startAudio(*m.Audio)
				}
				if geomOrFpsChanged {
					if newScreen {
						screenReady = false
					}
					startVideo(s.software)
				} else {
					display()
				}
			case "release":
				s.in.release()
			case "idr":
				requestFrame()
			default:
				if !control || !screenReady {
					continue
				}
				if !m.validInput() {
					if m.Type == "clipSet" || m.Type == "text" {
						send(failure(ctx, "请发送 64 KiB 以内且不含 NUL 的 UTF-8 文本"))
					}
					continue
				}
				if m.Type == "clipGet" || m.Type == "clipSet" {
					if s.clipboard == nil {
						send(failure(ctx, "当前桌面不支持剪贴板"))
						continue
					}
					text, err := s.clipboard(ctx, m)
					if err != nil && m.Type == "clipGet" && m.ClipID != 0 {
						send(status(ctx, object{"t": "clip", "message": err.Error(), "clipId": m.ClipID}))
					} else if err != nil {
						send(failure(ctx, err.Error()))
					} else if m.Type == "clipGet" {
						send(status(ctx, object{"t": "clip", "text": text, "clipId": m.ClipID}))
					}
				} else if !s.in.inject(m, spec.monitor) && time.Since(lastInputError) > time.Second {
					lastInputError = time.Now()
					send(failure(ctx, "输入未送达，请检查按键支持或目标窗口权限"))
				}
			}
		case f, ok := <-video:
			if !ok {
				stop(errors.New("桌面采集或 Media Foundation H.264 编码失败，请降低分辨率或帧率后重试"))
				return
			}
			screenReady = true
			lastProgress, requested = time.Now(), time.Time{}
			if encoder != f.encoder {
				encoder = f.encoder
				display()
			}
			send(packet{videoKind, f.data, vctx})
		case event, ok := <-audio:
			if !ok {
				audio = nil
				if audioCap && (audioOn || !audioProbed) {
					audioCap = false
					display()
				}
			} else if event.err != nil {
				if audioOn {
					send(failure(actx, event.err.Error()))
				}
			} else if event.pcm == nil {
				audioProbed = true
				if !audioCap {
					audioCap = true
					display()
				}
			} else if audioOn && encoder != "" {
				send(packet{audioKind, event.pcm, actx})
			}
		}
	}
}
