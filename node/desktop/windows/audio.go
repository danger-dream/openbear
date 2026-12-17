package windesk

import (
	"encoding/binary"
	"fmt"
	"math"
)

type audioEvent struct {
	pcm []byte
	err error
}

func audioError(stage string, code uint32) error {
	reason := "系统回放初始化失败"
	switch code {
	case 0x88890004, 0x88890026:
		reason = "回放设备已失效，请检查当前会话的播放设备"
	case 0x80070490:
		reason = "当前会话没有可用的默认播放设备，请检查 RDP 音频重定向及默认输出"
	case 0x88890010, 0x80070422, 0x800706ba, 0x80070426:
		reason = "系统回放服务不可用，请检查 Windows Audio 服务"
	case 0x88890008:
		reason = "系统回放设备格式不受支持"
	default:
		if stage == "GetMixFormat" {
			reason = "无法读取系统回放格式"
		}
	}
	return fmt.Errorf("%s（%s，HRESULT 0x%08X）", reason, stage, code)
}

// A subset of native WASAPI shared mix formats for endpoints (including RDP)
// that refuse the engine's automatic conversion to 48 kHz stereo PCM16.
type pcmMix struct {
	rate, channels, bits int
	phase                int
	prev                 [2]int32
	started              bool
}

func (m *pcmMix) appendPCM(dst, src []byte, frames int) []byte {
	if m.rate == 48000 && m.channels == 2 && m.bits == 16 {
		if src == nil {
			return append(dst, make([]byte, frames*4)...)
		}
		return append(dst, src...)
	}
	stride := m.channels * m.bits / 8
	for n := 0; n < frames; n++ {
		var cur [2]int32
		if src != nil {
			for c := 0; c < min(2, m.channels); c++ {
				b := src[n*stride+c*m.bits/8:]
				if m.bits == 16 {
					cur[c] = int32(int16(binary.LittleEndian.Uint16(b)))
				} else {
					v := math.Float32frombits(binary.LittleEndian.Uint32(b))
					cur[c] = int32(min(32767, max(-32768, v*32768)))
				}
			}
			if m.channels == 1 {
				cur[1] = cur[0]
			}
		}
		if !m.started {
			m.started = true
			m.prev = cur
		}
		m.phase += 48000
		for m.phase >= m.rate {
			m.phase -= m.rate
			for c := range cur {
				v := int64(cur[c]) + int64(m.prev[c]-cur[c])*int64(m.phase)/48000
				dst = binary.LittleEndian.AppendUint16(dst, uint16(v))
			}
		}
		m.prev = cur
	}
	return dst
}
