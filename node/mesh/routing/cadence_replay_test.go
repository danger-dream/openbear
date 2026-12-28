package routing

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

// cadenceCandidates: legacyCadence first, then quietCadence and cadences
// around it. OBLAB_CADENCE=1 runs them all on the replay (6 hours, or
// OBLAB_REPLAY_MINS), writing workspace/artifacts/mesh-replay/cadence-*.md.
func cadenceCandidates() []replayRunOpts {
	q := quietCadence
	mk := func(label string, edit func(c *cadence)) replayRunOpts {
		c := q
		edit(&c)
		return replayRunOpts{label: label, tune: DefaultTuning, cad: &c}
	}
	legacy := legacyCadence
	return []replayRunOpts{
		{label: "legacy", tune: DefaultTuning, cad: &legacy},
		{label: "quiet", tune: DefaultTuning, cad: &q},
		mk("every30", func(c *cadence) { c.every = 30 * time.Second }),
		mk("every60", func(c *cadence) { c.every = 60 * time.Second }),
		mk("small5pct/10s", func(c *cadence) { c.changePct, c.costGap = 0.05, 10*time.Second }),
		mk("small20pct", func(c *cadence) { c.changePct, c.changeMinMs = 0.20, 10 }),
		mk("noSmall", func(c *cadence) { c.changePct = 1e9 }),
		mk("noSmall/every30", func(c *cadence) { c.changePct, c.every = 1e9, 30*time.Second }),
		mk("big30pct/10ms", func(c *cadence) { c.bigPct, c.bigMinMs = 0.3, 10 }),
		mk("noBig", func(c *cadence) { c.bigPct, c.bigMinMs, c.bigGap = c.changePct, c.changeMinMs, c.costGap }),
		mk("stale", func(c *cadence) { c.fresh = false }),
		mk("noRepeats", func(c *cadence) { c.repeats = 0 }),
	}
}

func TestQuietCadenceReplay(t *testing.T) {
	if os.Getenv("OBLAB_CADENCE") != "1" {
		t.Skip("OBLAB_CADENCE=1 replays the advertisement cadences")
	}
	fix := loadReplayFixture(t)
	startMin, numMins := 0, 360
	if v := os.Getenv("OBLAB_REPLAY_START"); v != "" {
		fmt.Sscanf(v, "%d", &startMin)
	}
	if v := os.Getenv("OBLAB_REPLAY_MINS"); v != "" {
		fmt.Sscanf(v, "%d", &numMins)
	}
	noises := []string{noiseTriangular, noiseExcursion}
	if v := os.Getenv("OBLAB_REPLAY_NOISE"); v != "" {
		noises = []string{v}
	}
	specs := cadenceCandidates()
	if v := os.Getenv("OBLAB_CADENCE_ONLY"); v != "" {
		keep := specs[:0]
		for _, s := range specs {
			if strings.Contains(","+v+",", ","+s.label+",") {
				keep = append(keep, s)
			}
		}
		specs = keep
	}
	type job struct {
		sr *synthReplay
		o  replayRunOpts
	}
	var jobs []job
	for _, noise := range noises {
		sr := buildSynthetic(fix, startMin, numMins, noise)
		for _, o := range specs {
			jobs = append(jobs, job{sr, o})
		}
	}
	results := make([]replayMetrics, len(jobs))
	var wg sync.WaitGroup
	sem := make(chan struct{}, 6)
	for i, j := range jobs {
		wg.Add(1)
		go func() {
			defer wg.Done()
			sem <- struct{}{}
			defer func() { <-sem }()
			results[i] = runRealReplayOpts(j.sr, j.o)
		}()
	}
	wg.Wait()
	var b strings.Builder
	fmt.Fprintf(&b, "# 组网路由通告节奏回放（%s，%d 分钟，起点第 %d 分钟）\n\n", time.Now().Format("2006-01-02 15:04"), numMins, startMin)
	fmt.Fprintf(&b, "| 噪声 | 方案 | 每条线路每秒通告 | 降幅 | 平均路径代价 | 代价差 | 切换门槛内 | 差 10%% 以上 | 断线切走 均值/P95/最大 | 择优换路 | 5 分钟内切回 | 环路 次数/平均/最长 |\n")
	fmt.Fprintf(&b, "|---|---|---:|---:|---:|---:|---:|---:|---|---:|---:|---|\n")
	base := map[string]replayMetrics{}
	for _, r := range results {
		if r.Label == "legacy" {
			base[r.Noise] = r
		}
	}
	for _, r := range results {
		leg := base[r.Noise]
		line := fmt.Sprintf("| %s | %s | %.2f | %.1f%% | %.2f ms | %+.2f%% | %.2f%% | %.2f%% | %.2fs / %.1fs / %.1fs | %d | %d | %d / %.0fms / %.0fms |",
			r.Noise, r.Label, r.MsgsPerLineSec, (1-r.MsgsPerLineSec/leg.MsgsPerLineSec)*100, r.AvgPathCostMs, (r.AvgPathCostMs/leg.AvgPathCostMs-1)*100,
			r.WithinMarginRate*100, r.Over10PctRate*100, r.OutageMeanSec, r.OutageP95Sec, r.OutageMaxSec, r.BetterSwitches, r.Flips5m,
			r.RealLoops, r.RealLoopMeanMs, r.RealLoopMaxMs)
		t.Log(line)
		fmt.Fprintln(&b, line)
	}
	dir := filepath.Join("..", "..", "..", "workspace", "artifacts", "mesh-replay")
	if err := os.MkdirAll(dir, 0o755); err == nil {
		os.WriteFile(filepath.Join(dir, fmt.Sprintf("cadence-%s-%dmin.md", time.Now().Format("20060102-1504"), numMins)), []byte(b.String()), 0o644)
	}
}
