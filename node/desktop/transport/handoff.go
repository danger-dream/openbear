package transport

import (
	"encoding/json"
	"time"
)

// A fixed echo on a pinned transport tests the return path without consuming
// a sequence number from the still-active encrypted stream.
const pathProbe = "OBDesk/1 verify direct channel\n"

const splitProbe = "OBDesk/1 verify split channels\n"

type handoff struct {
	code   string
	resume chan packet
}

func directRoute(via string) bool {
	return via == "lan" || via == "mesh" || via == "rtc"
}

// The viewer serializes switch after its last relay input. Once switchReady
// drains the opposite direction it can resume on either the candidate or the
// original relay. Both directions keep the same strictly ordered AES boxes.
func (s *call) handoff(ch chan<- handoff, via, code string) (string, bool) {
	change := handoff{code: code, resume: make(chan packet, 1)}
	// switchReady follows the last queued relay frame. Allow time for the
	// viewer's 5.5 s cutover budget and the resume trip back to the host.
	timer := time.NewTimer(6 * time.Second)
	defer timer.Stop()
	select {
	case ch <- change:
	case <-s.ctx.Done():
		return "", false
	case <-timer.C:
		return "", false
	}
	for {
		select {
		case <-s.ctx.Done():
			return "", false
		case <-timer.C:
			return "", false
		case v := <-s.in:
			if v.via != via && v.via != "relay" {
				continue
			}
			p, err := s.rx.Open(v.body)
			if err != nil {
				continue
			}
			var m struct{ T, Code string }
			if json.Unmarshal(p, &m) != nil || m.T != "resume" || m.Code != code {
				return "", false
			}
			s.route.Store(v.via)
			change.resume <- v
			return v.via, true
		}
	}
}
