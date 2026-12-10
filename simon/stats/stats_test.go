package stats

import (
	"testing"
	"time"

	"github.com/KarthikSubramanian07/Dibs/simon/events"
)

func ev(seq uint64, ts, typ, agent string, data map[string]any) events.Event {
	return events.Event{Seq: seq, TS: ts, Type: typ, Agent: agent, Data: data}
}

func TestDistribution(t *testing.T) {
	d := distribution([]int64{50, 10, 40, 20, 30, 60, 70, 80, 90, 100})
	if d.Count != 10 || d.Total != 550 || d.Max != 100 || d.P50 != 50 || d.P90 != 90 {
		t.Fatalf("%+v", d)
	}
	if d := distribution([]int64{7}); d.P50 != 7 || d.P90 != 7 {
		t.Fatalf("%+v", d)
	}
	if d := distribution(nil); d.Count != 0 || d.Max != 0 {
		t.Fatalf("%+v", d)
	}
}

func TestFold(t *testing.T) {
	f := New()
	for _, e := range []events.Event{
		ev(1, "2026-12-10T08:00:00.000Z", events.RunStart, "", map[string]any{}),
		ev(2, "2026-12-10T08:00:00.000Z", events.AgentJoin, "ann", map[string]any{}),
		ev(3, "2026-12-10T08:00:01.000Z", events.ClaimDenied, "ann", map[string]any{}),
		ev(4, "2026-12-10T08:00:02.000Z", events.ClaimDenied, "ann", map[string]any{}),
		ev(5, "2026-12-10T08:00:04.000Z", events.ClaimGranted, "ann", map[string]any{"blocked_ms": float64(3000)}),
		ev(6, "2026-12-10T08:00:05.000Z", events.LandRejected, "ann", map[string]any{"reason": "stale", "commit": "c1", "queue_wait_ms": float64(10), "gate_ms": float64(5)}),
		ev(7, "2026-12-10T08:00:06.000Z", events.LandLanded, "ann", map[string]any{"commit": "c2", "queue_wait_ms": float64(30), "check_ms": float64(900), "gate_ms": float64(950)}),
		ev(8, "2026-12-10T08:00:07.000Z", events.CostSample, "ann", map[string]any{"micro_usd": float64(1234)}),
		ev(9, "2026-12-10T08:00:08.000Z", events.ClaimQueued, "bob", map[string]any{}),
	} {
		f.Add(e)
	}
	s := f.Summary(time.Time{})
	if s.Seq != 9 || s.At != "2026-12-10T08:00:08.000Z" || len(s.Agents) != 2 {
		t.Fatalf("%+v", s)
	}
	ann, bob := s.Agents[0], s.Agents[1]
	if ann.BlockedMS != 3000 || ann.BlockedSpells != 1 || ann.Denials != 2 || ann.Landed != 1 || ann.Rejected != 1 || ann.QueueWaitMS != 40 || ann.CheckMS != 900 || ann.MicroUSD != 1234 {
		t.Fatalf("ann: %+v", ann)
	}
	if bob.BlockedNowMS != 0 || bob.Queued != 1 {
		t.Fatalf("bob at the last event: %+v", bob)
	}
	later := f.Summary(time.Date(2026, 12, 10, 8, 0, 10, 0, time.UTC))
	if later.Agents[1].BlockedNowMS != 2000 {
		t.Fatalf("bob two seconds later: %+v", later.Agents[1])
	}
	if s.Rejected["stale"] != 1 || s.Landed != 1 || s.QueueWait.Count != 2 || s.Check.Count != 1 || s.Check.Max != 900 {
		t.Fatalf("%+v", s)
	}
	if len(s.Landings) != 2 || s.Landings[0].CheckMS != nil || *s.Landings[1].CheckMS != 900 {
		t.Fatalf("landings: %+v", s.Landings)
	}
}
