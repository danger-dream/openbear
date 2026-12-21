package windesk

import "bytes"

// The Microsoft software MFT drops all four color attributes. Restrict the
// fallback to the Baseline/Main SPS syntax negotiated by setOutputType.
func desktopSPS(src []byte) []byte {
	if len(src) < 5 || len(src) > 4096 || (src[0] != 66 && src[0] != 77) {
		return src
	}
	// Remove emulation prevention and expand just this small parameter set,
	// since video_signal_type is not byte-aligned and can change its length.
	bits := make([]byte, 0, len(src)*8+40)
	for i, b := range src {
		if b == 3 && i >= 2 && src[i-1] == 0 && src[i-2] == 0 {
			continue
		}
		for k := 7; k >= 0; k-- {
			bits = append(bits, (b>>k)&1)
		}
	}
	stop := bytes.LastIndexByte(bits, 1)
	if stop < 24 {
		return src
	}
	r := spsReader{bits: bits[:stop], pos: 24}
	r.ue()          // seq_parameter_set_id
	r.ue()          // log2_max_frame_num_minus4
	switch r.ue() { // pic_order_cnt_type
	case 0:
		r.ue()
	case 1:
		r.read(1)
		r.ue()
		r.ue()
		count := r.ue()
		if count > 255 {
			return src
		}
		for range count {
			r.ue()
		}
	case 2:
	default:
		return src
	}
	r.ue() // max_num_ref_frames
	r.read(1)
	r.ue()              // width
	r.ue()              // height
	if r.read(1) == 0 { // field coding
		r.read(1)
	}
	r.read(1)
	if r.read(1) != 0 { // frame crop
		for range 4 {
			r.ue()
		}
	}
	start := r.pos
	vui := r.read(1) != 0
	if vui {
		if r.read(1) != 0 && r.read(8) == 255 { // extended SAR
			r.read(32)
		}
		if r.read(1) != 0 { // overscan
			r.read(1)
		}
		start = r.pos
		if r.read(1) != 0 {
			r.read(4) // video_format and video_full_range_flag
			if r.read(1) != 0 {
				r.read(24)
			}
		}
		if stop-r.pos < 6 {
			return src
		}
	} else if r.pos != stop {
		return src
	}
	if r.invalid {
		return src
	}
	// present, unspecified video format, studio range, BT.709 primaries/transfer/matrix.
	signal := []byte{1, 1, 0, 1, 0, 1}
	for range 3 {
		signal = append(signal, 0, 0, 0, 0, 0, 0, 0, 1)
	}
	if !vui {
		signal = append(append([]byte{1, 0, 0}, signal...), 0, 0, 0, 0, 0, 0)
	} else if bytes.Equal(bits[start:r.pos], signal) {
		return src
	}
	tail := bits[r.pos : stop+1]
	out := append(bits[:start:start], signal...)
	out = append(out, tail...)
	out = append(out, make([]byte, (8-len(out)%8)%8)...)
	rbsp := make([]byte, 0, len(out)/8+4)
	for len(out) > 0 {
		var b byte
		for _, bit := range out[:8] {
			b = b<<1 | bit
		}
		n := len(rbsp)
		if b <= 3 && n >= 2 && rbsp[n-2] == 0 && rbsp[n-1] == 0 {
			rbsp = append(rbsp, 3)
		}
		rbsp = append(rbsp, b)
		out = out[8:]
	}
	return rbsp
}

type spsReader struct {
	bits    []byte
	pos     int
	invalid bool
}

func (r *spsReader) read(n int) int {
	if r.pos+n > len(r.bits) {
		r.invalid = true
		return 0
	}
	v := 0
	for _, bit := range r.bits[r.pos : r.pos+n] {
		v = v<<1 | int(bit)
	}
	r.pos += n
	return v
}

func (r *spsReader) ue() int {
	for zeros := 0; zeros < 31; zeros++ {
		if r.read(1) == 1 {
			return (1 << zeros) - 1 + r.read(zeros)
		}
		if r.invalid {
			break
		}
	}
	r.invalid = true
	return 0
}
