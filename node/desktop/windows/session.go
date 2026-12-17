package windesk

import (
	"context"
	"errors"
	"time"
)

// A single event loop owns configuration, key/button state and the active
// stream generations. Live IDR and bitrate changes take effect without restarting the encoder.
type session struct {
	monitors   []monitor
	in         inputs
	mode       func(bool)
	metrics    func(videoSpec, [5]string)
	clipboard  func(context.Context, message) (string, error)
	video      func(context.Context, videoSpec, bool, chan<- videoFrame)
	forceIDR   func()
	setBitrate func(kbps int)
	audio      func(context.Context, bool, chan<- audioEvent)
}

func (s *session) run(ctx context.Context, stop context.CancelCauseFunc, commands <-chan message, out *output) {
	var spec videoSpec
	mode := new(captureMode)
	var index int
	var video chan videoFrame
	var videoDone chan struct{}
	var audio chan audioEvent
	var vctx, actx context.Context
	var cancelVideo, cancelAudio context.CancelFunc
	var encoder string
	var control, screenReady, audioOn, audioCap, audioProbed, software bool
	var lastInputError time.Time
	defer func() {
		if cancelVideo != nil {
			cancelVideo()
		}
		if videoDone != nil {
			<-videoDone
		}
		if cancelAudio != nil {
			cancelAudio()
		}
		s.in.release()
	}()
	send := func(p packet) { out.send(p, stop) }
	display := func() {
		if encoder == "" {
			return
		}
		send(status(vctx, object{"t": "display", "monitors": s.monitors, "monitor": index,
			"width": spec.width, "height": spec.height, "encoder": encoder, "audio": audioCap, "control": true}))
	}
	startVideo := func() {
		if cancelVideo != nil {
			cancelVideo()
		}
		if videoDone != nil {
			// Ensure previous DXGI OutputDuplication & MF MFT fully release before re-acquiring.
			select {
			case <-videoDone:
			case <-time.After(1500 * time.Millisecond):
			}
		}
		vctx, cancelVideo = context.WithCancel(ctx)
		video = make(chan videoFrame, 1)
		doneCh := make(chan struct{})
		videoDone = doneCh
		encoder = ""
		localSpec := spec
		localSoft := software
		localCh := video
		go func() {
			defer close(doneCh)
			s.video(vctx, localSpec, localSoft, localCh)
		}()
	}
	startAudio := func(enabled bool) {
		if s.audio == nil {
			return
		}
		if cancelAudio != nil {
			cancelAudio()
		}
		actx, cancelAudio = context.WithCancel(ctx)
		audioOn = enabled
		audioProbed = false
		audio = make(chan audioEvent, 4)
		go s.audio(actx, audioOn, audio)
	}
	for ctx.Err() == nil {
		select {
		case <-ctx.Done():
			return
		case m := <-commands:
			if ctx.Err() != nil {
				return
			}
			switch m.Type {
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
				next := newVideoSpec(s.monitors[idx], m)
				next.mode = mode
				mode.control.Store(*m.Control)
				newScreen := video == nil || index != idx
				geomOrFpsChanged := newScreen || next.width != spec.width || next.height != spec.height || next.fps != spec.fps
				kbpsChanged := next.kbps != spec.kbps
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
					startVideo()
				} else {
					if kbpsChanged && s.setBitrate != nil {
						s.setBitrate(next.kbps)
					}
					display()
				}
			case "release":
				s.in.release()
			case "idr":
				if encoder != "" && s.forceIDR != nil {
					s.forceIDR()
				}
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
					if err != nil {
						send(failure(ctx, err.Error()))
					} else if m.Type == "clipGet" {
						send(status(ctx, object{"t": "clip", "text": text}))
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
