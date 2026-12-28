package node

import (
	"bytes"
	"compress/flate"
	"encoding/json"
	"io"
	"testing"
	"time"
)

// reports reads frames until n reports came and returns their kinds and
// payloads; replies and other JSON messages are skipped.
func reports(t *testing.T, ch *channel, n int) ([]byte, [][]byte) {
	t.Helper()
	ch.conn.SetIdleTimeout(15 * time.Second)
	var kinds []byte
	var payloads [][]byte
	for len(payloads) < n {
		k, data, err := ch.read()
		if err != nil {
			t.Fatalf("waiting for reports: %v", err)
		}
		if k == kindJSON {
			var m map[string]any
			if json.Unmarshal(data, &m) != nil || m["t"] != "report" {
				continue
			}
		}
		kinds = append(kinds, k)
		payloads = append(payloads, append([]byte(nil), data...))
	}
	return kinds, payloads
}

func reportSession(t *testing.T, config map[string]any) ([]byte, [][]byte) {
	t.Helper()
	f := newFake()
	f.sessionConfig = config
	var kinds []byte
	var payloads [][]byte
	done := make(chan struct{})
	s := f.serve(t, func(ch *channel, _ map[string]any) {
		defer close(done)
		kinds, payloads = reports(t, ch, 3)
		ch.conn.CloseWith(closeRevoked, "")
	})
	defer s.Close()
	runSession(t, f.agent(s.URL, Capabilities{}))
	<-done
	return kinds, payloads
}

func TestReportsGoAsOneDeflateStreamToAControllerThatReadsThem(t *testing.T) {
	kinds, payloads := reportSession(t, map[string]any{"reportStream": true})
	for i, k := range kinds {
		if k != kindReport {
			t.Fatalf("report %d went as kind %d", i, k)
		}
	}
	// Every part ends in a sync flush, so the parts read back as one stream.
	r := flate.NewReader(bytes.NewReader(bytes.Join(payloads, nil)))
	plain, err := io.ReadAll(r)
	if err != nil && err != io.ErrUnexpectedEOF {
		t.Fatalf("inflate: %v", err)
	}
	dec := json.NewDecoder(bytes.NewReader(plain))
	for i := range payloads {
		var m map[string]any
		if err := dec.Decode(&m); err != nil || m["t"] != "report" || m["m"] == nil {
			t.Fatalf("report %d: %v %v", i, m, err)
		}
	}
	// Each report after the first refers back to the one before.
	if first := len(payloads[0]); len(payloads[2]) >= first {
		t.Fatalf("third report took %d bytes, the first %d", len(payloads[2]), first)
	}
}

func TestReportsStayPlainForAControllerFromBefore(t *testing.T) {
	kinds, _ := reportSession(t, nil)
	for i, k := range kinds {
		if k != kindJSON {
			t.Fatalf("report %d went as kind %d", i, k)
		}
	}
}
