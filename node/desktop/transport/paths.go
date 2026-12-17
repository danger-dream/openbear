package transport

import (
	"context"
	"crypto/tls"
	"encoding/binary"
	"errors"
	"io"
	"net"
	"net/http"
	"net/netip"
	"sync/atomic"
	"time"

	"github.com/pion/webrtc/v4"
	"github.com/quic-go/quic-go/http3"
	wt "github.com/quic-go/webtransport-go"
)

type sendFunc func([]byte) error

type packet struct {
	via   string
	body  []byte
	write sendFunc
}

type call struct {
	ctx        context.Context
	cancel     context.CancelFunc
	ws         *endpoint
	control    bool
	origin     string
	rx, tx     *Box
	in         chan packet
	route      atomic.Value
	pc         *webrtc.PeerConnection
	lastOffer  time.Time
	rtcAttempt atomic.Uint64
	opts       ServeOptions
}

func (s *call) accept(v packet) {
	if directRoute(v.via) && string(v.body) == pathProbe {
		if route := s.route.Load(); route == "relay" || route == "" {
			_ = v.write(v.body)
		}
		return
	}
	select {
	case s.in <- v:
	case <-s.ctx.Done():
	}
}

func (s *call) failed(path string) {
	if s.route.Load() == path {
		s.cancel()
	}
}

func (s *call) direct(host, via string, subnet netip.Prefix) (Envelope, func(), error) {
	if !PrivateAddr(host) {
		return nil, nil, errors.New("not a private IP")
	}
	addr := &net.UDPAddr{IP: net.ParseIP(host)}
	cert, e := MakeCert(host, 48*time.Hour)
	if e != nil {
		return nil, nil, e
	}

	socket, e := net.ListenUDP("udp4", addr)
	if e != nil {
		return nil, nil, e
	}
	mux := http.NewServeMux()
	server := wt.Server{
		H3: http3.Server{TLSConfig: &tls.Config{Certificates: []tls.Certificate{cert}, NextProtos: []string{"h3"}}, Handler: mux},
		CheckOrigin: func(r *http.Request) bool {
			if r.Header.Get("Origin") != s.origin {
				return false
			}
			if via == "mesh" {
				return true
			}
			peer, err := netip.ParseAddrPort(r.RemoteAddr)
			return err == nil && subnet.Contains(peer.Addr().Unmap())
		},
	}
	path := "/desk/" + RandomID()
	info := Envelope{"url": "https://" + socket.LocalAddr().String() + path, "pin": Hash(cert.Certificate[0])}
	var connected atomic.Bool
	mux.HandleFunc(path, func(w http.ResponseWriter, r *http.Request) {
		if !connected.CompareAndSwap(false, true) {
			http.Error(w, "busy", 409)
			return
		}
		defer connected.Store(false)
		link, err := server.Upgrade(w, r)
		if err != nil {
			return
		}
		defer link.CloseWithError(0, "closed")
		ctx, end := context.WithTimeout(s.ctx, 6*time.Second)
		defer end()
		stream, err := link.AcceptStream(ctx)
		if err != nil {
			return
		}
		// Another interface may have won while this stream was only probing.
		var committed bool
		defer func() {
			if committed {
				s.failed(via)
			}
		}()
		defer stream.Close()
		write := func(b []byte) error {
			stream.SetWriteDeadline(time.Now().Add(3 * time.Second))
			hdr := make([]byte, 4)
			binary.BigEndian.PutUint32(hdr, uint32(len(b)))
			if _, err := stream.Write(hdr); err != nil {
				return err
			}
			_, err := stream.Write(b)
			return err
		}
		for {
			var hdr [4]byte
			stream.SetReadDeadline(time.Now().Add(12 * time.Second))
			if _, err := io.ReadFull(stream, hdr[:]); err != nil {
				return
			}
			n := binary.BigEndian.Uint32(hdr[:])
			if n < 29 || n > 130<<10 {
				return
			}
			p := make([]byte, n)
			if _, err := io.ReadFull(stream, p); err != nil {
				return
			}
			if string(p) != pathProbe {
				committed = true
			}
			s.accept(packet{via, p, write})
		}
	})
	go func() { _ = server.Serve(socket) }()
	return info, func() { socket.Close(); server.Close() }, nil
}

func (s *call) rtc(offer string, attempt uint64) error {
	seq := s.rtcAttempt.Add(1)
	if s.pc != nil {
		s.pc.Close()
	}
	s.lastOffer = time.Now()
	failed := func() {
		if s.rtcAttempt.Load() == seq {
			s.failed("rtc")
		}
	}
	var dataChannel atomic.Bool
	cfg := webrtc.Configuration{}
	se := webrtc.SettingEngine{}
	se.SetNetworkTypes([]webrtc.NetworkType{webrtc.NetworkTypeUDP4, webrtc.NetworkTypeUDP6})
	api := webrtc.NewAPI(webrtc.WithSettingEngine(se))
	pc, e := api.NewPeerConnection(cfg)
	if e != nil {
		return e
	}
	s.pc = pc
	pc.OnConnectionStateChange(func(st webrtc.PeerConnectionState) {
		if st == webrtc.PeerConnectionStateFailed || st == webrtc.PeerConnectionStateClosed {
			failed()
		}
	})
	pc.OnDataChannel(func(ch *webrtc.DataChannel) {
		if ch.Label() != "desk" || !dataChannel.CompareAndSwap(false, true) || s.rtcAttempt.Load() != seq {
			ch.Close()
			return
		}
		ch.OnClose(failed)
		write := func(b []byte) error {
			deadline := time.Now().Add(3 * time.Second)
			for len(b) > 0 {
				for ch.BufferedAmount() > 256<<10 {
					if time.Now().After(deadline) || s.ctx.Err() != nil {
						return io.ErrClosedPipe
					}
					time.Sleep(time.Millisecond * 3)
				}
				n := min(16000, len(b))
				frag := make([]byte, n+1)
				if n == len(b) {
					frag[0] = 1
				}
				copy(frag[1:], b[:n])
				if e := ch.Send(frag); e != nil {
					return e
				}
				b = b[n:]
			}
			return nil
		}
		var pending []byte
		ch.OnMessage(func(m webrtc.DataChannelMessage) {
			if s.rtcAttempt.Load() != seq {
				return
			}
			if len(m.Data) < 2 || len(pending)+len(m.Data) > 130<<10 {
				ch.Close()
				return
			}
			pending = append(pending, m.Data[1:]...)
			if m.Data[0] == 1 {
				s.accept(packet{"rtc", pending, write})
				pending = nil
			}
		})
	})
	if e = pc.SetRemoteDescription(webrtc.SessionDescription{Type: webrtc.SDPTypeOffer, SDP: offer}); e != nil {
		return e
	}
	answer, e := pc.CreateAnswer(nil)
	if e != nil {
		return e
	}
	done := webrtc.GatheringCompletePromise(pc)
	if e = pc.SetLocalDescription(answer); e != nil {
		return e
	}
	go func() {
		select {
		case <-s.ctx.Done():
			return
		case <-done:
		case <-time.After(2200 * time.Millisecond):
		}
		if local := pc.LocalDescription(); local != nil && s.rtcAttempt.Load() == seq {
			s.ws.msg(Envelope{"t": "answer", "sdp": local.SDP, "attempt": attempt})
		}
	}()
	return nil
}
