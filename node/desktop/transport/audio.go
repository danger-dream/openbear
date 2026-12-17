package transport

import "encoding/binary"

// Each stereo IMA block has independent predictor and index state, so a late
// audio block can be discarded without invalidating anything after it.
var stepSizes = [...]int{7, 8, 9, 10, 11, 12, 13, 14, 16, 17, 19, 21, 23, 25, 28, 31, 34, 37, 41, 45, 50, 55, 60, 66, 73, 80, 88, 97, 107, 118, 130, 143, 157, 173, 190, 209, 230, 253, 279, 307, 337, 371, 408, 449, 494, 544, 598, 658, 724, 796, 876, 963, 1060, 1166, 1282, 1411, 1552, 1707, 1878, 2066, 2272, 2499, 2749, 3024, 3327, 3660, 4026, 4428, 4871, 5358, 5894, 6484, 7132, 7845, 8630, 9493, 10442, 11487, 12635, 13899, 15289, 16818, 18500, 20350, 22385, 24623, 27086, 29794, 32767}
var steps = [...]int{-1, -1, -1, -1, 2, 4, 6, 8}

type IMA struct{ idx [2]int }

func (a *IMA) Encode(pcm []byte) []byte {
	if len(pcm) == 0 || len(pcm)%4 != 0 || len(pcm) > 19200 {
		return nil
	}
	n := len(pcm) / 4
	silent := true
	for _, v := range pcm {
		if v != 0 {
			silent = false
			break
		}
	}
	if silent {
		a.idx = [2]int{}
		return []byte{5, byte(n >> 8), byte(n)}
	}
	out := make([]byte, n+6)
	out[0] = 4
	copy(out[1:5], pcm[:4])
	out[5] = byte(a.idx[0])
	out[6] = byte(a.idx[1])
	for c := 0; c < 2; c++ {
		sample := func(i int) int { return int(int16(binary.LittleEndian.Uint16(pcm[4*i+c*2:]))) }
		prev := sample(0)
		index := a.idx[c]
		for i := 1; i < n; i++ {
			delta := sample(i) - prev
			code := 0
			if delta < 0 {
				code = 8
				delta = -delta
			}
			step := stepSizes[index]
			change := step >> 3
			for bit := 4; bit > 0; bit >>= 1 {
				if delta >= step {
					code |= bit
					delta -= step
					change += step
				}
				step >>= 1
			}
			if code&8 != 0 {
				change = -change
			}
			prev = min(32767, max(-32768, prev+change))
			index = max(0, min(88, index+steps[code&7]))
			out[i+6] |= byte(code << (4 * c))
		}
		a.idx[c] = index
	}
	return out
}
