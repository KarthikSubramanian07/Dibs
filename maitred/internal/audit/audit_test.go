package audit

import (
	"strings"
	"testing"
	"time"

	"github.com/KarthikSubramanian07/Dibs/maitred/events"
)

const (
	f     = "a.toy#fn:f"
	g     = "a.toy#fn:g"
	fileA = "a.toy#file:*"
	lease = 120 * time.Second
)

// story builds an event log by hand. Every event is one second after the
// one before unless the test moves the clock.
type story struct {
	evs []events.Event
	at  time.Time
}

func newStory() *story {
	s := &story{at: time.Date(2026, 12, 10, 8, 0, 0, 0, time.UTC)}
	return s.add(events.RunStart, "", nil, map[string]any{"trunk_commit": "t0", "lease_ms": float64(lease.Milliseconds())}).
		add(events.AgentJoin, "ann", nil, nil).
		add(events.AgentJoin, "bob", nil, nil)
}

func (s *story) add(typ, agent string, entities []string, data map[string]any) *story {
	if data == nil {
		data = map[string]any{}
	}
	s.at = s.at.Add(time.Second)
	s.evs = append(s.evs, events.Event{
		Seq: uint64(len(s.evs) + 1), TS: s.at.Format("2006-01-02T15:04:05.000Z"),
		Type: typ, Agent: agent, Entities: entities, Data: data,
	})
	return s
}

func (s *story) wait(d time.Duration) *story {
	s.at = s.at.Add(d)
	return s
}

func (s *story) grant(agent string, ids ...string) *story {
	return s.add(events.ClaimGranted, agent, ids, nil)
}

func (s *story) release(agent string, ids ...string) *story {
	return s.add(events.ClaimReleased, agent, ids, nil)
}

// land adds a landing with its receipt.
func (s *story) land(agent string, n int, before, after string, ids ...string) *story {
	s.add(events.LandLanded, agent, ids, map[string]any{"trunk_before": before, "trunk_after": after, "receipt": float64(n)})
	return s.receipt(agent, n, before, after, true, ids...)
}

func (s *story) receipt(agent string, n int, before, after string, passed bool, ids ...string) *story {
	list := make([]any, len(ids))
	for i, id := range ids {
		list[i] = map[string]any{"id": id, "change": "body"}
	}
	return s.add(events.ReceiptIssued, agent, nil, map[string]any{
		"seq": float64(n), "agent": agent, "trunk_before": before, "trunk_after": after,
		"check": map[string]any{"cmd": "make test", "passed": passed}, "entities": list,
	})
}

func queued() map[string]any { return map[string]any{"queued": true} }

func TestALegalRunIsClean(t *testing.T) {
	s := newStory().
		grant("ann", f).
		add(events.Edit, "ann", []string{f}, nil).
		add(events.ClaimDenied, "bob", []string{f}, nil).
		add(events.ClaimQueued, "bob", []string{f}, nil).
		add(events.EditBlocked, "bob", []string{f}, nil).
		land("ann", 1, "t0", "t1", f).
		release("ann", f).
		add(events.ClaimGranted, "bob", []string{f}, queued()).
		// bob holds the file and an entity in it. That is one agent, so
		// it is not a conflict.
		grant("bob", g).
		release("bob", f, g).
		grant("bob", fileA, f).
		add(events.Edit, "bob", []string{g}, nil).
		add(events.LandRejected, "bob", []string{g}, map[string]any{"reason": "check_failed"}).
		land("bob", 2, "t1", "t2", g).
		// bob goes quiet and its lease runs out.
		wait(lease).
		add(events.ClaimExpired, "bob", []string{fileA, f}, nil).
		add(events.AgentLeave, "ann", nil, nil).
		add(events.RunEnd, "", nil, nil)

	rep := Check(s.evs, Options{Complete: true})
	for _, v := range rep.Violations {
		t.Error(v)
	}
	if rep.Types[events.ClaimGranted] != 4 || rep.Types[events.LandLanded] != 2 || rep.Reasons["check_failed"] != 1 || rep.FromQueue != 1 {
		t.Fatalf("counts: %+v", rep)
	}
}

func TestViolations(t *testing.T) {
	for name, c := range map[string]struct {
		story    *story
		complete bool
		property string
		message  string
	}{
		"two holders of one entity": {
			story:    newStory().grant("ann", f).grant("bob", f),
			property: Exclusive, message: "bob was granted a.toy#fn:f while ann holds it",
		},
		"a file claim over another agent's entity": {
			story:    newStory().grant("ann", f).grant("bob", fileA),
			property: Exclusive, message: "bob was granted a.toy#file:* while ann holds a.toy#fn:f",
		},
		"an entity claim under another agent's file": {
			story:    newStory().grant("ann", fileA).grant("bob", g),
			property: Exclusive, message: "bob was granted a.toy#fn:g while ann holds a.toy#file:*",
		},
		"a file claim over two agents, one of them the claimant": {
			story:    newStory().grant("bob", f).grant("ann", g).grant("bob", fileA),
			property: Exclusive, message: "while ann holds a.toy#fn:g",
		},
		"landing without dibs": {
			story:    newStory().land("ann", 1, "t0", "t1", f),
			property: Claimed, message: "ann landed a change to a.toy#fn:f, which nobody holds",
		},
		"landing on another agent's entity": {
			story:    newStory().grant("bob", f).land("ann", 1, "t0", "t1", f),
			property: Claimed, message: "which bob holds",
		},
		"landing after the claim was released": {
			story:    newStory().grant("ann", f).release("ann", f).land("ann", 1, "t0", "t1", f),
			property: Claimed, message: "which nobody holds",
		},
		"landing after the lease ran out": {
			story:    newStory().grant("ann", f).wait(lease).add(events.ClaimExpired, "ann", []string{f}, nil).land("ann", 1, "t0", "t1", f),
			property: Claimed, message: "which nobody holds",
		},
		"landing more than was claimed": {
			story:    newStory().grant("ann", f).land("ann", 1, "t0", "t1", f, g),
			property: Claimed, message: "a.toy#fn:g",
		},
		"a receipt that lists other entities than the landing": {
			story: newStory().grant("ann", f, g).
				add(events.LandLanded, "ann", []string{f}, map[string]any{"trunk_before": "t0", "trunk_after": "t1", "receipt": float64(1)}).
				receipt("ann", 1, "t0", "t1", true, f, g),
			property: Claimed, message: "receipt 1 lists",
		},
		"an allowed edit without dibs": {
			story:    newStory().add(events.Edit, "ann", []string{f}, nil),
			property: Claimed, message: "allowed to edit",
		},
		"a blocked edit by the holder": {
			story:    newStory().grant("ann", fileA).add(events.EditBlocked, "ann", []string{f}, nil),
			property: Claimed, message: "blocked from editing",
		},
		"a landing whose check did not pass": {
			story: newStory().grant("ann", f).
				add(events.LandLanded, "ann", []string{f}, map[string]any{"trunk_before": "t0", "trunk_after": "t1", "receipt": float64(1)}).
				receipt("ann", 1, "t0", "t1", false, f),
			property: Green, message: "check did not pass",
		},
		"a landing without a receipt": {
			story: newStory().grant("ann", f).
				add(events.LandLanded, "ann", []string{f}, map[string]any{"trunk_before": "t0", "trunk_after": "t1", "receipt": float64(1)}).
				release("ann", f),
			complete: true,
			property: Green, message: "no receipt 1",
		},
		"a receipt for another commit": {
			story: newStory().grant("ann", f).
				add(events.LandLanded, "ann", []string{f}, map[string]any{"trunk_before": "t0", "trunk_after": "t1", "receipt": float64(1)}).
				receipt("ann", 1, "t0", "somewhere else", true, f),
			property: Green, message: "does not describe the landing",
		},
		"a receipt without a landing": {
			story:    newStory().receipt("ann", 1, "t0", "t1", true, f),
			property: Green, message: "belongs to no landing",
		},
		"the trunk moved outside the pass": {
			story:    newStory().grant("ann", f).land("ann", 1, "t0", "t1", f).grant("ann", g).land("ann", 2, "t5", "t6", g),
			property: Green, message: "moved outside the pass",
		},
		"the trunk moved between runs": {
			story: newStory().grant("ann", f).land("ann", 1, "t0", "t1", f).
				add(events.RunStart, "", nil, map[string]any{"trunk_commit": "t9", "lease_ms": float64(1000)}),
			property: Green, message: "between runs",
		},
		"a claim that never ends": {
			story:    newStory().grant("ann", f),
			complete: true,
			property: Live, message: "ann still holds a.toy#fn:f at the end of the run",
		},
		"a queue entry that never ends": {
			story:    newStory().grant("ann", f).add(events.ClaimQueued, "bob", []string{f}, nil).release("ann", f).grant("ann", f).release("ann", f),
			complete: true,
			property: Live, message: "bob is still in the queue",
		},
		"a lease that ran out early": {
			story:    newStory().grant("ann", f).wait(lease/2).add(events.ClaimExpired, "ann", []string{f}, nil),
			property: Live, message: "ran out",
		},
		"a lease that ran out although the agent was active": {
			story: newStory().grant("ann", f).wait(lease-10*time.Second).
				add(events.CostSample, "ann", nil, nil).wait(20*time.Second).
				add(events.ClaimExpired, "ann", []string{f}, nil),
			property: Live, message: "ran out",
		},
		"leaving with a claim": {
			story:    newStory().grant("ann", f).add(events.AgentLeave, "ann", nil, nil),
			property: Live, message: "left and still holds",
		},
		"a gap in the numbering": {
			story: func() *story {
				s := newStory().grant("ann", f)
				s.evs[len(s.evs)-1].Seq += 3
				return s
			}(),
			property: Log, message: "follows event",
		},
		"a release of something not held": {
			story:    newStory().release("ann", f),
			property: Log, message: "does not hold",
		},
		"a grant to an agent that never joined": {
			story:    newStory().grant("eve", f),
			property: Log, message: "has not joined",
		},
		"a second grant of the same entity to its holder": {
			story:    newStory().grant("ann", f).grant("ann", f),
			property: Log, message: "already holds",
		},
		"a queued grant without a queue entry": {
			story:    newStory().add(events.ClaimGranted, "ann", []string{f}, queued()),
			property: Log, message: "never made",
		},
		"receipts out of order": {
			story:    newStory().grant("ann", f, g).land("ann", 4, "t0", "t1", f).land("ann", 6, "t1", "t2", g),
			property: Log, message: "names receipt 6 after receipt 4",
		},
		"an event before the run starts": {
			story: func() *story {
				s := newStory()
				s.evs = s.evs[1:]
				return s
			}(),
			property: Log, message: "before run.start",
		},
	} {
		t.Run(name, func(t *testing.T) {
			rep := Check(c.story.evs, Options{Complete: c.complete})
			for _, v := range rep.Violations {
				if v.Property == c.property && strings.Contains(v.Message, c.message) {
					return
				}
			}
			t.Fatalf("no %s violation with %q in %v", c.property, c.message, rep.Violations)
		})
	}
}

func TestWhatIsNotAViolation(t *testing.T) {
	for name, c := range map[string]struct {
		story *story
		opts  Options
	}{
		"an open claim in a log that is still being written": {
			story: newStory().grant("ann", f),
		},
		"a claim that passes from one agent to the next": {
			story: newStory().grant("ann", f).release("ann", f).grant("bob", f).release("bob", f),
			opts:  Options{Complete: true},
		},
		"a queued grant does not renew a lease, so the expiry counts from the request": {
			story: newStory().grant("ann", f).add(events.ClaimQueued, "bob", []string{f}, nil).
				wait(lease/2).release("ann", f).add(events.ClaimGranted, "bob", []string{f}, queued()).
				wait(lease/2).add(events.ClaimExpired, "bob", []string{f}, nil),
			opts: Options{Complete: true},
		},
		"a heads-up names the warned agent and is not a request by it": {
			story: newStory().grant("ann", f).wait(lease-5*time.Second).
				add(events.ClaimHeadsUp, "ann", []string{f}, nil).wait(10*time.Second).
				add(events.ClaimExpired, "ann", []string{f}, nil),
			opts: Options{Complete: true},
		},
		"timestamps within the slack": {
			story: newStory().grant("ann", f).wait(lease-3*time.Second).add(events.ClaimExpired, "ann", []string{f}, nil),
			opts:  Options{Slack: 5 * time.Second},
		},
		"a second run starts with an empty table and a ledger in progress": {
			story: newStory().grant("ann", f).land("ann", 7, "t0", "t1", f).
				add(events.RunStart, "", nil, map[string]any{"trunk_commit": "t1", "lease_ms": float64(1000)}).
				add(events.AgentJoin, "bob", nil, nil).grant("bob", f).land("bob", 8, "t1", "t2", f).release("bob", f),
			opts: Options{Complete: true},
		},
	} {
		t.Run(name, func(t *testing.T) {
			if rep := Check(c.story.evs, c.opts); len(rep.Violations) != 0 {
				t.Fatalf("violations: %v", rep.Violations)
			}
		})
	}
}
