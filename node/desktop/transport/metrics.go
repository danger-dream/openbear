package transport

import (
	"fmt"
	"time"
)

// The worker adds the actual encoder size, not the requested height.
type Metrics [5]string

func metrics(elapsed time.Duration, via string, fps, kbps uint64, rtt int64, sampled bool) Metrics {
	s := int(elapsed.Seconds())
	route := map[string]string{"lan": "局域网直连", "mesh": "组网直连", "rtc": "WebRTC", "relay": "主控中继"}[via]
	lines := Metrics{fmt.Sprintf("%02d:%02d:%02d", s/3600, s/60%60, s%60), route, "- fps", "- Kbps", "- ms"}
	if sampled {
		lines[2] = fmt.Sprintf("%d fps", fps)
		lines[3] = fmt.Sprintf("%d Kbps", kbps)
		if kbps >= 1000 {
			lines[3] = fmt.Sprintf("%.1f Mbps", float64(kbps)/1000)
		}
	}
	if rtt >= 0 {
		lines[4] = fmt.Sprintf("%d ms", rtt)
	}
	return lines
}
