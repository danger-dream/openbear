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
	"strings"
	"sync/atomic"
	"time"

	"github.com/pion/webrtc/v4"
	"github.com/quic-go/quic-go"
	"github.com/quic-go/quic-go/http3"
	wt "github.com/quic-go/webtransport-go"
)

type sendFunc func([]byte) error

type packet struct {
	via   string
	body  []byte
	write sendFunc
	media sendFunc
}

type call struct {
	slot            *slot
	ctx             context.Context
	cancel          context.CancelFunc
	ws              *endpoint
	control         bool
	origin          string
	rx, tx, mediaTx *Box
	intentional     atomic.Bool
	connected       atomic.Bool
	disconnectAck   chan struct{}
	in              chan packet
	route           atomic.Value
	pc              *webrtc.PeerConnection
	lastOffer       time.Time
	rtcAttempt      atomic.Uint64
	opts            ServeOptions
	end             *endReason
	// replaced is closed when a newer session takes this one over.
	replaced chan struct{}
	// stun overrides stunServers when supplied by the controller.
	stun []string
	turn []turnServer
}

type turnServer struct {
	URLs       string
	Username   string
	Credential string
}

// stunServers let both ends of WebRTC find their public addresses, so that
// it can punch through NAT where no LAN or mesh address reaches the device.
var stunServers = []string{"stun:stun.cloudflare.com:3478", "stun:stun.l.google.com:19302"}

// iceServers are the STUN servers a session asks: the controller's, else
// stunServers; none on a front, which reaches nothing beyond its exits.
func iceServers(stun []string, front bool, relays ...turnServer) []webrtc.ICEServer {
	if front {
		return nil
	}
	if len(stun) == 0 {
		stun = stunServers
	}
	servers := []webrtc.ICEServer{{URLs: stun}}
	for _, r := range relays {
		if !strings.HasPrefix(r.URLs, "turn:") || len(r.URLs) > 320 || strings.ContainsAny(r.URLs, " \t\r\n") || r.Username == "" || r.Credential == "" {
			continue
		}
		servers = append(servers, webrtc.ICEServer{URLs: []string{r.URLs}, Username: r.Username, Credential: r.Credential})
		if len(servers) == 3 {
			break
		}
	}
	return servers
}

func cleanSTUN(raw []string) []string {
	var out []string
	for _, s := range raw {
		s = strings.TrimSpace(s)
		if len(s) > 5 && len(s) <= 256 && strings.HasPrefix(s, "stun:") && !strings.ContainsAny(s, " \t\r\n") {
			out = append(out, s)
			if len(out) >= 8 {
				break
			}
		}
	}
	return out
}

// stop ends the session for reason.
func (s *call) stop(reason string) {
	s.end.set(reason)
	s.cancel()
}

func (s *call) accept(v packet) {
	if directRoute(v.via) && (string(v.body) == pathProbe || string(v.body) == splitProbe) {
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
		s.stop(path + " path closed")
	}
}

var cgnatPrefix = netip.MustParsePrefix("100.64.0.0/10")

func directOriginAllowed(origin, expected, via, remoteAddr string, subnet netip.Prefix) bool {
	if origin != expected {
		return false
	}
	if via == "mesh" {
		return true
	}
	peer, err := netip.ParseAddrPort(remoteAddr)
	if err != nil {
		return false
	}
	ip := peer.Addr().Unmap()
	return subnet.Contains(ip) || ip.IsPrivate() || cgnatPrefix.Contains(ip) || ip.IsLoopback()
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
		// Datagrams start at QUIC's least, which any path it runs on carries,
		// not quic-go's 1280: a LAN or mesh interface may take less than the
		// 1308 bytes those need, and they go with DF.
		H3: http3.Server{TLSConfig: &tls.Config{Certificates: []tls.Certificate{cert}, NextProtos: []string{"h3"}}, Handler: mux,
			QUICConfig: &quic.Config{Allow0RTT: true, InitialPacketSize: 1200}},
		CheckOrigin: func(r *http.Request) bool {
			return directOriginAllowed(r.Header.Get("Origin"), s.origin, via, r.RemoteAddr, subnet)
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
		write := streamWriter(stream)
		var media sendFunc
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
			if string(p) == splitProbe && media == nil && !committed {
				uni, err := link.OpenUniStream()
				if err != nil {
					return
				}
				defer uni.Close()
				media = streamWriter(uni)
			} else if string(p) != pathProbe {
				committed = true
			}
			s.accept(packet{via, p, write, media})
		}
	})
	go func() { _ = server.Serve(socket) }()
	return info, func() { socket.Close(); server.Close() }, nil
}

func streamWriter(stream interface {
	io.Writer
	SetWriteDeadline(time.Time) error
}) sendFunc {
	return func(b []byte) error {
		_ = stream.SetWriteDeadline(time.Now().Add(3 * time.Second))
		var hdr [4]byte
		binary.BigEndian.PutUint32(hdr[:], uint32(len(b)))
		if _, err := stream.Write(hdr[:]); err != nil {
			return err
		}
		_, err := stream.Write(b)
		return err
	}
}

// Keep little unsent media ahead of a key or a pong in the shared SCTP
// association. Ordered delivery and fragment reassembly are per channel.
func rtcWriter(ctx context.Context, ch *webrtc.DataChannel, media *webrtc.PeerConnection) sendFunc {
	low := make(chan struct{}, 1)
	limit := uint64(256 << 10)
	var sampled time.Time
	ch.SetBufferedAmountLowThreshold(limit / 2)
	ch.OnBufferedAmountLow(func() {
		select {
		case low <- struct{}{}:
		default:
		}
	})
	return func(b []byte) error {
		var timer *time.Timer
		for len(b) > 0 {
			// BufferedAmount includes in-flight bytes: a fixed tiny threshold
			// throttles a healthy long path. Admit about one congestion window.
			if media != nil && time.Since(sampled) >= 150*time.Millisecond {
				for _, stat := range media.GetStats() {
					if st, ok := stat.(webrtc.SCTPTransportStats); ok {
						limit = min(256<<10, max(16<<10, uint64(st.CongestionWindow)*5/4))
						break
					}
				}
				sampled = time.Now()
				ch.SetBufferedAmountLowThreshold(limit * 3 / 4)
			}
			for ch.BufferedAmount() > limit {
				if timer == nil {
					timer = time.NewTimer(3 * time.Second)
					defer timer.Stop()
				}
				select {
				case <-ctx.Done():
					return ctx.Err()
				case <-timer.C:
					return io.ErrClosedPipe
				case <-low:
				}
			}
			n := min(16000, len(b))
			frag := make([]byte, n+1)
			if n == len(b) {
				frag[0] = 1
			}
			copy(frag[1:], b[:n])
			if err := ch.Send(frag); err != nil {
				return err
			}
			b = b[n:]
		}
		return nil
	}
}

func (s *call) rtc(offer string, attempt uint64, trickle, split bool) error {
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
	cfg := webrtc.Configuration{ICEServers: iceServers(s.stun, s.opts.Front != nil && s.opts.Front(), s.turn...)}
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
	var media sendFunc
	var haveMedia atomic.Bool
	mediaReady := make(chan struct{})
	pc.OnDataChannel(func(ch *webrtc.DataChannel) {
		if s.rtcAttempt.Load() != seq {
			ch.Close()
			return
		}
		if split && ch.Label() == "media" {
			if !haveMedia.CompareAndSwap(false, true) {
				ch.Close()
				return
			}
			media = rtcWriter(s.ctx, ch, pc)
			ch.OnOpen(func() { close(mediaReady) })
			ch.OnClose(failed)
			return
		}
		if ch.Label() != "desk" || !dataChannel.CompareAndSwap(false, true) {
			ch.Close()
			return
		}
		ch.OnClose(failed)
		write := rtcWriter(s.ctx, ch, nil)
		var pending []byte
		var mediaWrite sendFunc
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
				if split && mediaWrite == nil {
					// Chrome may send its probe before Pion has dispatched the second
					// channel's open event. Only the first message needs the barrier.
					select {
					case <-mediaReady:
					case <-s.ctx.Done():
						return
					case <-time.After(3 * time.Second):
						ch.Close()
						return
					}
					mediaWrite = media
				}
				s.accept(packet{"rtc", pending, write, mediaWrite})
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
	var done <-chan struct{}
	candidates := make(chan string, 65)
	if trickle {
		pc.OnICECandidate(func(c *webrtc.ICECandidate) {
			var text string
			if c != nil {
				text = c.ToJSON().Candidate
			}
			select {
			case candidates <- text:
			default:
			}
		})
	} else {
		done = webrtc.GatheringCompletePromise(pc)
	}
	if e = pc.SetLocalDescription(answer); e != nil {
		return e
	}
	go func() {
		if trickle {
			// Send the bare answer first, even when gathering starts synchronously.
			if s.rtcAttempt.Load() != seq || s.ws.msg(Envelope{"t": "answer", "sdp": answer.SDP, "attempt": attempt}) != nil {
				return
			}
			timer := time.NewTimer(10 * time.Second)
			defer timer.Stop()
			for i := 0; i < 64; i++ {
				select {
				case <-s.ctx.Done():
					return
				case <-timer.C:
					return
				case text := <-candidates:
					if s.rtcAttempt.Load() != seq || s.ws.msg(Envelope{"t": "candidate", "candidate": text, "attempt": attempt}) != nil || text == "" {
						return
					}
				}
			}
			return
		}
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
