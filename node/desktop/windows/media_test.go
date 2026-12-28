package windesk

import (
	"bytes"
	"encoding/binary"
	"fmt"
	"math"
	"strings"
	"testing"
	"time"
)

func TestAudioDiagnosticsAndMix(t *testing.T) {
	for code, part := range map[uint32]string{0x80070490: "默认播放设备", 0x88890010: "回放服务", 0x88890008: "格式", 0x80004005: "初始化失败"} {
		msg := audioError("Initialize", code).Error()
		if !strings.Contains(msg, part) || !strings.Contains(msg, fmt.Sprintf("Initialize，HRESULT 0x%08X", code)) {
			t.Fatal(msg)
		}
	}
	m := pcmMix{rate: 44100, channels: 1, bits: 32}
	var src []byte
	for i := 0; i < 882; i++ {
		src = binary.LittleEndian.AppendUint32(src, math.Float32bits(0.5))
	}
	dst := m.appendPCM(nil, src[:400], 100)
	dst = m.appendPCM(dst, src[400:], 782)
	if len(dst) != pcmBytes {
		t.Fatal(len(dst))
	}
	for i := 0; i < len(dst); i += 2 {
		if binary.LittleEndian.Uint16(dst[i:]) != 16384 {
			t.Fatal("mono conversion")
		}
	}
	m = pcmMix{rate: 48000, channels: 2, bits: 16}
	if !bytes.Equal(m.appendPCM(nil, nil, 960), make([]byte, pcmBytes)) {
		t.Fatal("silence")
	}
}

func TestNativePacingAndPointer(t *testing.T) {
	start := time.Now()
	period := time.Second / 60
	if nextCapture(start, start.Add(period/2), period) != start.Add(period) {
		t.Fatal("timer drift")
	}
	late := start.Add(8 * period)
	if nextCapture(start, late, period) != late {
		t.Fatal("catch-up backlog")
	}
	s := videoSpec{mode: new(captureMode)}
	if !s.showCursor() {
		t.Fatal("missing view-only pointer")
	}
	s.mode.control.Store(true)
	if s.showCursor() {
		t.Fatal("duplicate pointer")
	}
}
