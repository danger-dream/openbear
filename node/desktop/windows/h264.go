package windesk

import (
	"bufio"
	"bytes"
	"encoding/binary"
	"errors"
	"io"
)

// ffmpeg's h264_metadata bitstream filter inserts one AUD per access unit.
// An AU can contain several slices and may span many pipe reads. A start code
// alone is NOT a frame boundary. Accept both 3- and 4-byte Annex B prefixes.
func nextNAL(b []byte, from int) (start, header int) {
	if from >= len(b) {
		return -1, -1
	}
	i := bytes.Index(b[from:], []byte{0, 0, 1})
	if i < 0 {
		return -1, -1
	}
	i += from
	if i+3 >= len(b) {
		return -1, -1
	}
	start = i
	if i > 0 && b[i-1] == 0 {
		start--
	}
	return start, i + 3
}

type auSplit struct {
	from    int
	seenAUD bool
}

func (s *auSplit) split(b []byte, eof bool) (int, []byte, error) {
	for {
		i, h := nextNAL(b, s.from)
		if h < 0 {
			break
		}
		if b[h]&31 == 9 {
			if s.seenAUD {
				*s = auSplit{}
				return i, b[:i], nil
			}
			s.seenAUD = true
		}
		s.from = h + 1
	}
	// Don't rescan the whole frame when the pipe supplies a few KiB at a time.
	s.from = max(s.from, len(b)-3)
	if eof && len(b) > 0 {
		return len(b), b, nil
	}
	return 0, nil, nil
}

type parameterSets struct {
	sps, pps []byte
	ready    bool
}

var errH264 = errors.New("无效的 H.264 访问单元")

// The caller supplies an owned buffer. A decoder joining on ANY IDR must get parameter
// sets in that same packet, even if a driver only supplied them at startup.
func (ps *parameterSets) frame(b []byte) ([]byte, error) {
	var aud, idr, vcl, sps, pps bool
	insert := 0
	for i, h := nextNAL(b, 0); i >= 0; {
		j, next := nextNAL(b, h+1)
		end := j
		if end < 0 {
			end = len(b)
		}
		switch b[h] & 31 {
		case 9:
			aud = true
			insert = end
		case 7:
			ps.sps = bytes.Clone(b[i:end])
			sps = true
		case 8:
			ps.pps = bytes.Clone(b[i:end])
			pps = true
		case 5:
			idr = true
			vcl = true
		case 1:
			vcl = true
		}
		i, h = j, next
	}
	if !aud || !vcl || (!ps.ready && !idr) || len(b) > maxPacket {
		return nil, errH264
	}
	if idr && !(sps && pps) {
		n := len(b) + len(ps.sps) + len(ps.pps)
		if n > maxPacket || len(ps.sps) == 0 || len(ps.pps) == 0 {
			return nil, errH264
		}
		out := make([]byte, 0, n)
		out = append(out, b[:insert]...)
		out = append(out, ps.sps...)
		out = append(out, ps.pps...)
		out = append(out, b[insert:]...)
		ps.ready = true
		return out, nil
	}
	ps.ready = true
	return b, nil
}

// normalizeMFT normalizes an Annex B access unit directly from Media Foundation H.264 MFT
// (which does not necessarily emit AUD NALs), ensuring every IDR carries SPS+PPS.
func (ps *parameterSets) normalizeMFT(b []byte) ([]byte, error) {
	var idr, vcl, sps, pps bool
	for i, h := nextNAL(b, 0); i >= 0; {
		j, next := nextNAL(b, h+1)
		end := j
		if end < 0 {
			end = len(b)
		}
		switch b[h] & 31 {
		case 7:
			raw := b[h+1 : end]
			if tagged := desktopSPS(raw); !bytes.Equal(tagged, raw) {
				delta := len(tagged) - len(raw)
				b = append(append(b[:h+1:h+1], tagged...), b[end:]...)
				end += delta
				if j >= 0 {
					j, next = j+delta, next+delta
				}
			}
			ps.sps = bytes.Clone(b[i:end])
			sps = true
		case 8:
			ps.pps = bytes.Clone(b[i:end])
			pps = true
		case 5:
			idr = true
			vcl = true
		case 1:
			vcl = true
		}
		i, h = j, next
	}
	if !vcl || (!ps.ready && !idr) || len(b) > maxPacket {
		return nil, errH264
	}
	if idr && !(sps && pps) {
		n := len(b) + len(ps.sps) + len(ps.pps)
		if n > maxPacket || len(ps.sps) == 0 || len(ps.pps) == 0 {
			return nil, errH264
		}
		out := make([]byte, 0, n)
		out = append(out, ps.sps...)
		out = append(out, ps.pps...)
		out = append(out, b...)
		ps.ready = true
		return out, nil
	}
	ps.ready = true
	return b, nil
}

// This is only the internal, single-stream ffmpeg pipe, NOT the wire format.
// Non-seekable AVI puts the exact size before every Annex B packet. Read the
// payload immediately, without waiting for the next AUD or even chunk padding.
func readAVI(r io.Reader, emit func([]byte) bool) error {
	var head [12]byte
	if _, err := io.ReadFull(r, head[:]); err != nil {
		return err
	}
	if string(head[:4]) != "RIFF" || string(head[8:]) != "AVI " {
		return errH264
	}
	var ps parameterSets
	var movie bool
	for {
		if _, err := io.ReadFull(r, head[:8]); err != nil {
			if err == io.EOF && ps.ready {
				return nil
			}
			return err
		}
		tag := string(head[:4])
		n := int(binary.LittleEndian.Uint32(head[4:8]))
		if (tag == "LIST" || tag == "RIFF") && n >= 4 {
			if _, err := io.ReadFull(r, head[8:]); err != nil {
				return err
			}
			switch string(head[8:]) {
			case "movi":
				movie = true
				continue
			case "AVIX", "rec ":
				continue
			}
			n -= 4
		}
		if n > maxPacket {
			return errH264
		}
		skip := n + n%2
		if movie && (tag == "00dc" || tag == "00db") && n > 0 {
			b := make([]byte, n)
			if _, err := io.ReadFull(r, b); err != nil {
				return err
			}
			frame, err := ps.frame(b)
			if err != nil {
				return err
			}
			if !emit(frame) {
				return nil
			}
			skip = n % 2
		}
		if skip != 0 {
			if _, err := io.CopyN(io.Discard, r, int64(skip)); err != nil {
				return err
			}
		}
	}
}

func readAnnexB(r io.Reader, emit func([]byte) bool) error {
	var split auSplit
	var ps parameterSets
	s := bufio.NewScanner(r)
	s.Buffer(make([]byte, 128<<10), maxPacket+8)
	s.Split(split.split)
	for s.Scan() {
		frame, err := ps.frame(bytes.Clone(s.Bytes()))
		if err != nil {
			return err
		}
		if !emit(frame) {
			return nil
		}
	}
	return s.Err()
}
