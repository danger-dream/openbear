package transport

import (
	"bytes"
	"fmt"
	"strings"
)

const timingSEIUUID = "BearDeskTiming01"

// AppendTimingSEI inserts a standard H.264 unregistered user data SEI NAL unit
// right before the first VCL slice (per ITU-T H.264 7.4.1.2.3), containing
// ASCII-only JSON timing metrics (microseconds) for the exact same frame.
func AppendTimingSEI(au []byte, frameID uint64, capUs, convUs, encUs, sendUs int64) []byte {
	payload := fmt.Sprintf(`{"id":%d,"cap":%d,"conv":%d,"enc":%d,"tx":%d}`, frameID, capUs, convUs, encUs, sendUs)
	if strings.ContainsRune(payload, 0) {
		return au
	}
	total := len(timingSEIUUID) + len(payload)
	if total >= 255 {
		return au
	}
	sei := make([]byte, 0, 7+total+1)
	sei = append(sei, 0, 0, 0, 1, 0x06, 0x05, byte(total))
	sei = append(sei, timingSEIUUID...)
	sei = append(sei, payload...)
	sei = append(sei, 0x80)

	// Insert right before the first VCL NAL unit (type 1 or 5), after AUD/SPS/PPS.
	insertAt := 0
	for pos := 0; pos < len(au); {
		idx := bytes.Index(au[pos:], []byte{0, 0, 1})
		if idx < 0 || pos+idx+3 >= len(au) {
			break
		}
		nalStart := pos + idx
		if nalStart > 0 && au[nalStart-1] == 0 {
			nalStart--
		}
		nalType := au[pos+idx+3] & 31
		if nalType == 1 || nalType == 5 {
			insertAt = nalStart
			break
		}
		pos = pos + idx + 3
	}

	out := make([]byte, 0, len(au)+len(sei))
	out = append(out, au[:insertAt]...)
	out = append(out, sei...)
	out = append(out, au[insertAt:]...)
	return out
}
