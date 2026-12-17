package windesk

import (
	"testing"
	"time"
)

func TestEventCadence(t *testing.T) {
	for _, tc := range []struct {
		cap, source int
		fallback    bool
	}{{30, 96, true}, {60, 95, true}, {15, 30, true}, {30, 60, true}, {30, 30, false}, {60, 60, false}, {60, 48, false}, {30, 1, false}} {
		var clock eventCadence
		base := time.Unix(1, 0)
		var fallback bool
		for n := 0; n <= tc.source*2; n++ {
			if clock.excess(base.Add(time.Second*time.Duration(n)/time.Duration(tc.source)), tc.cap) {
				fallback = true
				break
			}
		}
		if fallback != tc.fallback {
			t.Errorf("source=%d target=%d fallback=%v", tc.source, tc.cap, fallback)
		}
	}
}

func TestSingleBurstAndIdle(t *testing.T) {
	var clock eventCadence
	now := time.Unix(1, 0)
	for n := 0; n < 25; n++ {
		if clock.excess(now, 30) {
			t.Fatal("short startup burst")
		}
	}
	for n := 1; n <= 45; n++ {
		if clock.excess(now.Add(time.Second*time.Duration(n)/30), 30) {
			t.Fatal("normal cadence after burst")
		}
	}
	if clock.excess(now.Add(13*time.Second), 30) {
		t.Fatal("first frame after idle")
	}
}
