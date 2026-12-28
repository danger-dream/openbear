package transport

import (
	"encoding/json"
	"runtime"
)

// The node supplies its own version before serving the first request.
var Version string

// StatusReport matches OpenBear's live.desktopStatus contract for node reporting.
type StatusReport struct {
	State       string          `json:"state"`
	Installed   bool            `json:"installed"`
	Running     bool            `json:"running"`
	Ready       bool            `json:"ready"`
	Version     string          `json:"version,omitempty"`
	Platform    string          `json:"platform,omitempty"`
	Reason      string          `json:"reason,omitempty"`
	Detail      string          `json:"detail,omitempty"`
	Permissions map[string]bool `json:"permissions,omitempty"`
}

func (s StatusReport) Envelope() Envelope {
	b, _ := json.Marshal(s)
	var m Envelope
	_ = json.Unmarshal(b, &m)
	if m == nil {
		m = Envelope{}
	}
	m["t"] = "status"
	if m["platform"] == nil || m["platform"] == "" {
		m["platform"] = runtime.GOOS
	}
	if m["version"] == nil || m["version"] == "" {
		m["version"] = Version
	}
	return m
}
