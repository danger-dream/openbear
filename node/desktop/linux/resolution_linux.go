//go:build linux

package linuxdesk

import (
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"os"
	"os/exec"
	"os/signal"
	"slices"
	"syscall"
	"time"

	"github.com/jezek/xgb"
	"github.com/jezek/xgb/randr"
	"github.com/jezek/xgb/xproto"
	"openbear/node/desktop/transport"
)

type sizeRequest struct {
	Hold   bool `json:"hold,omitempty"`
	Output randr.Output
	transport.Viewport
}

// A separate process owns the change. Its private input pipe closes even on
// SIGKILL of the worker, including workers running inside a container.
type sizeGuard struct {
	cmd     *exec.Cmd
	in      io.WriteCloser
	reply   *json.Decoder
	last    sizeRequest
	checked bool
}

// Only the resolution guard survives a short interruption. Its abstract
// socket has no filesystem entry and both ends check the peer's UID.
func guardAddress() *net.UnixAddr {
	id := sha256.Sum256([]byte(os.Getenv("DISPLAY") + "\x00" + os.Getenv("XAUTHORITY")))
	return &net.UnixAddr{Name: fmt.Sprintf("@openbear-viewport-%d-%x", os.Geteuid(), id[:12]), Net: "unix"}
}

func sameUser(c *net.UnixConn) bool {
	fd, err := c.SyscallConn()
	if err != nil {
		return false
	}
	ok := false
	return fd.Control(func(fd uintptr) {
		cred, err := syscall.GetsockoptUcred(int(fd), syscall.SOL_SOCKET, syscall.SO_PEERCRED)
		ok = err == nil && cred.Uid == uint32(os.Geteuid())
	}) == nil && ok
}

func (g *sizeGuard) exchange(req sizeRequest) (bool, error) {
	if err := json.NewEncoder(g.in).Encode(req); err != nil {
		return false, err
	}
	var changed bool
	err := g.reply.Decode(&changed)
	return changed, err
}

func (g *sizeGuard) close() {
	if g.in == nil {
		return
	}
	if g.cmd == nil {
		// A reattached guard is no longer our child. Wait for restoration.
		_, _ = g.exchange(sizeRequest{})
	}
	_ = g.in.Close()
	if g.cmd != nil {
		_ = g.cmd.Wait()
	}
	*g = sizeGuard{checked: true}
}

func (g *sizeGuard) hold() {
	if g.in == nil {
		return
	}
	if ok, err := g.exchange(sizeRequest{Hold: true}); err != nil || !ok {
		return
	}
	_ = g.in.Close()
	if g.cmd != nil {
		_ = g.cmd.Process.Release()
	}
	*g = sizeGuard{checked: true}
}

func (g *sizeGuard) update(req sizeRequest) bool {
	if req.Output == 0 || !req.Valid() {
		req = sizeRequest{}
	}
	if !g.checked {
		g.checked = true
		if c, err := net.DialUnix("unix", nil, guardAddress()); err == nil {
			if sameUser(c) {
				g.in, g.reply = c, json.NewDecoder(c)
				g.last = req
				if req.Output == 0 {
					g.close()
					return true
				}
				if changed, err := g.exchange(req); err == nil {
					return changed
				}
				*g = sizeGuard{checked: true}
			}
			c.Close()
		}
	}
	if req == g.last {
		return false
	}
	if req.Output == 0 || g.last.Output != 0 && req.Output != g.last.Output {
		g.close()
	}
	if req.Output == 0 {
		return true
	}
	if g.in == nil {
		exe, err := os.Executable()
		if err != nil {
			return false
		}
		cmd := exec.Command(exe, "desktop-worker", "--viewport")
		in, err := cmd.StdinPipe()
		if err != nil {
			return false
		}
		out, err := cmd.StdoutPipe()
		if err != nil {
			in.Close()
			return false
		}
		if cmd.Start() != nil {
			in.Close()
			out.Close()
			return false
		}
		g.cmd, g.in, g.reply = cmd, in, json.NewDecoder(out)
	}
	g.last = req
	changed, err := g.exchange(req)
	if err != nil {
		g.close()
		return true
	}
	return changed
}

func guardDisplay() error {
	signal.Ignore(syscall.SIGTERM, syscall.SIGHUP, os.Interrupt)
	c, err := xgb.NewConn()
	if err != nil {
		return err
	}
	defer c.Close()
	if err = randr.Init(c); err != nil {
		return err
	}
	if _, err = randr.QueryVersion(c, 1, 5).Reply(); err != nil {
		return err
	}
	screen := xproto.Setup(c).DefaultScreen(c)
	r := &outputSizer{conn: c, screen: screen, root: screen.Root}
	defer func() { r.restore() }()
	var peer *net.UnixConn
	defer func() {
		if peer != nil {
			peer.Close()
		}
	}()
	receive, reply := json.NewDecoder(os.Stdin), json.NewEncoder(os.Stdout)
	for {
		var req sizeRequest
		if receive.Decode(&req) != nil {
			return nil
		}
		if req.Hold {
			listener, err := net.ListenUnix("unix", guardAddress())
			if err != nil {
				return err
			}
			listener.SetDeadline(time.Now().Add(6 * time.Second))
			if reply.Encode(true) != nil {
				listener.Close()
				return nil
			}
			if peer != nil {
				peer.Close()
			}
			for {
				peer, err = listener.AcceptUnix()
				if err != nil || sameUser(peer) {
					break
				}
				peer.Close()
			}
			listener.Close()
			if err != nil {
				return nil
			}
			receive, reply = json.NewDecoder(peer), json.NewEncoder(peer)
			continue
		}
		if req.Output == 0 || (r.output != 0 && r.output != req.Output) {
			r.restore()
			if req.Output == 0 {
				r.original = nil
				return reply.Encode(true)
			}
			r = &outputSizer{conn: c, screen: screen, root: screen.Root}
		}
		if err := reply.Encode(r.resize(req)); err != nil {
			return err
		}
	}
}

type outputSizer struct {
	conn      *xgb.Conn
	screen    *xproto.ScreenInfo
	root      xproto.Window
	output    randr.Output
	crtc      randr.Crtc
	original  *randr.GetCrtcInfoReply
	temporary randr.Mode
}

func (s *outputSizer) discard(mode randr.Mode) {
	if mode != 0 {
		_ = randr.DeleteOutputModeChecked(s.conn, s.output, mode).Check()
		_ = randr.DestroyModeChecked(s.conn, mode).Check()
	}
}

func (s *outputSizer) restore() {
	if s.original == nil {
		return
	}
	if s.apply(s.original.Mode, s.screen.WidthInPixels, s.screen.HeightInPixels) {
		s.discard(s.temporary)
	}
}

func (s *outputSizer) setScreen(width, height uint16) bool {
	mm := func(n, size, pixels uint16) uint32 { return max(1, uint32(n)*uint32(size)/uint32(pixels)) }
	return randr.SetScreenSizeChecked(s.conn, s.root, width, height,
		mm(width, s.screen.WidthInMillimeters, s.screen.WidthInPixels),
		mm(height, s.screen.HeightInMillimeters, s.screen.HeightInPixels)).Check() == nil
}

func (s *outputSizer) apply(mode randr.Mode, width, height uint16) bool {
	geo, err := xproto.GetGeometry(s.conn, xproto.Drawable(s.root)).Reply()
	if err != nil || geo == nil {
		return false
	}
	prev := s.original
	if width > geo.Width || height > geo.Height {
		if !s.setScreen(max(width, geo.Width), max(height, geo.Height)) {
			return false
		}
	}
	res, err := randr.GetScreenResourcesCurrent(s.conn, s.root).Reply()
	if err == nil && res != nil {
		current, err := randr.GetCrtcInfo(s.conn, s.crtc, res.ConfigTimestamp).Reply()
		if err == nil && current != nil && slices.Equal(current.Outputs, prev.Outputs) && current.X == prev.X && current.Y == prev.Y && current.Rotation == prev.Rotation {
			result, err := randr.SetCrtcConfig(s.conn, s.crtc, xproto.TimeCurrentTime, res.ConfigTimestamp, prev.X, prev.Y, mode, prev.Rotation, prev.Outputs).Reply()
			if err == nil && result != nil && result.Status == 0 {
				if width < geo.Width || height < geo.Height {
					s.setScreen(width, height)
				}
				return true
			}
		}
	}
	if width > geo.Width || height > geo.Height {
		s.setScreen(geo.Width, geo.Height)
	}
	return false
}

// Only timing-free virtual framebuffers accept arbitrary dimensions safely.
func (s *outputSizer) virtualMode(w, h uint16) randr.Mode {
	name := fmt.Sprintf("openbear-%d-%dx%d", os.Getpid(), w, h)
	reply, err := randr.CreateMode(s.conn, s.root, randr.ModeInfo{Width: w, Height: h, NameLen: uint16(len(name))}, name).Reply()
	if err != nil || reply == nil {
		return 0
	}
	if randr.AddOutputModeChecked(s.conn, s.output, reply.Mode).Check() != nil {
		_ = randr.DestroyModeChecked(s.conn, reply.Mode).Check()
		return 0
	}
	return reply.Mode
}

func (s *outputSizer) resize(req sizeRequest) bool {
	if req.Output == 0 || !req.Valid() {
		return false
	}
	res, err := randr.GetScreenResourcesCurrent(s.conn, s.root).Reply()
	if err != nil || res == nil || !slices.Contains(res.Outputs, req.Output) {
		return false
	}
	output, err := randr.GetOutputInfo(s.conn, req.Output, res.ConfigTimestamp).Reply()
	if err != nil || output == nil || output.Crtc == 0 {
		return false
	}
	crtc, err := randr.GetCrtcInfo(s.conn, output.Crtc, res.ConfigTimestamp).Reply()
	if err != nil || crtc == nil || crtc.Mode == 0 || len(crtc.Outputs) != 1 || crtc.Outputs[0] != req.Output {
		return false
	}
	if s.original == nil {
		s.output, s.crtc, s.original = req.Output, output.Crtc, crtc
	}
	if s.output != req.Output || s.crtc != output.Crtc {
		return false
	}
	monitors, err := randr.GetMonitors(s.conn, s.root, true).Reply()
	if err != nil || monitors == nil {
		return false
	}
	w, h := int(crtc.Width), int(crtc.Height)
	best, distance := crtc.Mode, req.Distance(w, h)
	virtual := false
	for _, m := range res.Modes {
		id := randr.Mode(m.Id)
		if id == s.original.Mode && m.DotClock == 0 && string(output.Name) == "screen" && len(monitors.Monitors) == 1 {
			virtual = true
		}
		if !slices.Contains(output.Modes, id) || m.ModeFlags&randr.ModeFlagInterlace != 0 {
			continue
		}
		a, b := int(m.Width), int(m.Height)
		if crtc.Rotation&(randr.RotationRotate90|randr.RotationRotate270) != 0 {
			a, b = b, a
		}
		if score := req.Distance(a, b); score < distance && fitsAt(crtc, a, b, monitors.Monitors) {
			best, w, h, distance = id, a, b, score
		}
	}
	var created randr.Mode
	if virtual && distance > 0 && crtc.Rotation == randr.RotationRotate0 {
		limit, err := randr.GetScreenSizeRange(s.conn, s.root).Reply()
		if err == nil && limit != nil {
			a, b := min(uint16(req.ViewportWidth), limit.MaxWidth), min(uint16(req.ViewportHeight), limit.MaxHeight)
			if req.Distance(int(a), int(b)) < distance {
				created = s.virtualMode(a, b)
				if created != 0 {
					best, w, h = created, int(a), int(b)
				}
			}
		}
	}
	if best == crtc.Mode {
		return false
	}
	width, height := int(crtc.X)+w, int(crtc.Y)+h
	for _, m := range monitors.Monitors {
		if slices.Contains(m.Outputs, req.Output) {
			continue
		}
		width = max(width, int(m.X)+int(m.Width))
		height = max(height, int(m.Y)+int(m.Height))
	}
	if width > 65535 || height > 65535 || !s.apply(best, uint16(width), uint16(height)) {
		s.discard(created)
		return false
	}
	s.discard(s.temporary)
	s.temporary = created
	return true
}

func fitsAt(current *randr.GetCrtcInfoReply, w, h int, monitors []randr.MonitorInfo) bool {
	x, y := int(current.X), int(current.Y)
	for _, m := range monitors {
		if slices.Contains(m.Outputs, current.Outputs[0]) {
			continue
		}
		if x < int(m.X)+int(m.Width) && int(m.X) < x+w && y < int(m.Y)+int(m.Height) && int(m.Y) < y+h {
			return false
		}
	}
	return true
}
