package claims

import (
	"fmt"
	"math/rand/v2"
	"reflect"
	"sort"
	"sync"
	"testing"
	"time"

	"github.com/KarthikSubramanian07/Dibs/maitred/entity"
)

// model is an independent replay of the transition stream. It knows nothing
// about how the table works. It only applies what the table reports and
// checks the protocol's promises on the result.
type model struct {
	holder  map[string]string // entity -> agent
	waiting []modelWaiter     // in queue order
	err     error
}

type modelWaiter struct {
	agent    string
	entities []string
}

func newModel() *model {
	return &model{holder: map[string]string{}}
}

func (m *model) fail(format string, args ...any) {
	if m.err == nil {
		m.err = fmt.Errorf(format, args...)
	}
}

func (m *model) apply(tr Transition) {
	switch tr.Kind {
	case GrantedKind:
		// Exclusive: nothing granted may conflict with another agent's
		// claim.
		for _, id := range tr.Entities {
			for held, agent := range m.holder {
				if agent != tr.Agent && entity.Conflict(id, held) {
					m.fail("%s was granted %s while %s holds %s", tr.Agent, id, agent, held)
				}
			}
			if _, dup := m.holder[id]; dup {
				m.fail("%s was granted %s twice", tr.Agent, id)
			}
		}
		// First in, first out: a grant never passes an earlier request
		// of another agent that wants a conflicting entity. For a grant
		// from the queue, earlier means ahead in the queue. A direct
		// grant comes after everyone who is waiting.
		ahead := len(m.waiting)
		if tr.FromQueue {
			ahead = m.waiterIndex(tr.Agent)
			if ahead < 0 {
				m.fail("%s was granted from the queue without being in it", tr.Agent)
				ahead = 0
			}
		}
		for _, w := range m.waiting[:ahead] {
			if w.agent == tr.Agent {
				continue
			}
			for _, id := range tr.Entities {
				for _, wanted := range w.entities {
					if entity.Conflict(id, wanted) {
						m.fail("%s was granted %s ahead of %s, who has waited longer for %s", tr.Agent, id, w.agent, wanted)
					}
				}
			}
		}
		for _, id := range tr.Entities {
			m.holder[id] = tr.Agent
		}
		// The request leaves the queue once the agent holds all of it.
		if i := m.waiterIndex(tr.Agent); i >= 0 {
			all := true
			for _, id := range m.waiting[i].entities {
				all = all && m.holder[id] == tr.Agent
			}
			if all {
				m.waiting = append(m.waiting[:i], m.waiting[i+1:]...)
			} else if tr.FromQueue {
				m.fail("%s was granted from the queue but not everything it asked for", tr.Agent)
			}
		}
	case QueuedKind:
		if m.waiterIndex(tr.Agent) >= 0 {
			m.fail("%s is queued twice", tr.Agent)
		}
		m.waiting = append(m.waiting, modelWaiter{tr.Agent, tr.Entities})
	case ReleasedKind, ExpiredKind:
		if tr.Waiting {
			i := m.waiterIndex(tr.Agent)
			if i < 0 {
				m.fail("%s left a queue it was not in", tr.Agent)
				return
			}
			m.waiting = append(m.waiting[:i], m.waiting[i+1:]...)
			return
		}
		for _, id := range tr.Entities {
			if m.holder[id] != tr.Agent {
				m.fail("%s gave up %s, which %q holds", tr.Agent, id, m.holder[id])
			}
			delete(m.holder, id)
		}
	}
}

func (m *model) waiterIndex(agent string) int {
	for i, w := range m.waiting {
		if w.agent == agent {
			return i
		}
	}
	return -1
}

var universe = []string{fA, gA, hA, fileA, pB, "b.c#fn:q", fileB, "c.c#fn:new"}

func pick(r *rand.Rand, n int) []string {
	out := make([]string, n)
	for i := range out {
		out[i] = universe[r.IntN(len(universe))]
	}
	return out
}

// TestRandomOperations drives the table with random requests, releases,
// freezes and clock jumps from several agents and checks after every step
// that the table and the replayed transition stream agree and that the
// safety properties hold.
func TestRandomOperations(t *testing.T) {
	// seen counts what the runs covered, so the test fails if the random
	// walk ever stops reaching the interesting cases.
	seen := map[string]int{}
	defer func() {
		for _, what := range []string{"granted", "granted from queue", "queued", "released", "expired", "expired in queue", "denied", "heads-up", "suggestion"} {
			if seen[what] == 0 {
				t.Errorf("no run covered %q", what)
			}
		}
		t.Logf("coverage: %v", seen)
	}()
	for seed := range uint64(60) {
		r := rand.New(rand.NewPCG(seed, 42))
		clk := newClock()
		m := newModel()
		var during []Transition
		tab := New(lease, clk.Now, func(tr Transition) {
			m.apply(tr)
			during = append(during, tr)
			switch {
			case tr.Kind == GrantedKind && tr.FromQueue:
				seen["granted from queue"]++
			case tr.Kind == GrantedKind:
				seen["granted"]++
			case tr.Kind == QueuedKind:
				seen["queued"]++
			case tr.Kind == ReleasedKind:
				seen["released"]++
			case tr.Kind == ExpiredKind && tr.Waiting:
				seen["expired in queue"]++
			case tr.Kind == ExpiredKind:
				seen["expired"]++
			}
			if len(tr.HeadsUp) > 0 {
				seen["heads-up"]++
			}
		})
		tab.SetGraph(testGraph())
		agents := []string{"ann", "bob", "cy", "dee"}
		frozen := map[string]bool{}
		lastSeen := map[string]time.Time{}

		for step := range 400 {
			agent := agents[r.IntN(len(agents))]
			during = during[:0]
			desc := ""
			switch op := r.IntN(10); {
			case op < 5:
				ids, wait := pick(r, 1+r.IntN(3)), r.IntN(2) == 0
				desc = fmt.Sprintf("%s requests %v wait=%v", agent, ids, wait)
				before := heldBy(tab, agent)
				during = during[:0]
				res := tab.Request(agent, ids, "work", wait)
				lastSeen[agent] = clk.Now()
				after := heldBy(tab, agent)
				switch res.Outcome {
				case Granted:
					for _, id := range ids {
						if !after[id] {
							t.Fatalf("seed %d step %d: %s: granted but %s is not held", seed, step, desc, id)
						}
					}
				case Denied, Queued:
					// All or nothing: a request that was not granted
					// changes nothing the agent holds.
					if !reflect.DeepEqual(before, after) {
						t.Fatalf("seed %d step %d: %s: not granted, but holdings went from %v to %v", seed, step, desc, before, after)
					}
					if len(res.Blockers) == 0 {
						t.Fatalf("seed %d step %d: %s: not granted, but nothing is in the way", seed, step, desc)
					}
					if wait != (res.Outcome == Queued) {
						t.Fatalf("seed %d step %d: %s: outcome %d", seed, step, desc, res.Outcome)
					}
				}
				if res.Outcome == Denied {
					seen["denied"]++
				}
				seen["suggestion"] += len(res.Suggestions)
				for _, s := range res.Suggestions {
					if _, taken := tab.Covering(s); taken {
						t.Fatalf("seed %d step %d: %s: suggested %s, which is held", seed, step, desc, s)
					}
				}
			case op < 7:
				ids := pick(r, 1+r.IntN(2))
				desc = fmt.Sprintf("%s releases %v", agent, ids)
				_, err := tab.Release(agent, ids)
				if (err != nil) != frozen[agent] {
					t.Fatalf("seed %d step %d: %s: err %v, frozen %v", seed, step, desc, err, frozen[agent])
				}
				if err == nil {
					lastSeen[agent] = clk.Now()
				}
			case op < 8:
				desc = fmt.Sprintf("%s releases everything", agent)
				if _, err := tab.ReleaseAll(agent); (err != nil) != frozen[agent] {
					t.Fatalf("seed %d step %d: %s: err %v, frozen %v", seed, step, desc, err, frozen[agent])
				}
			case op < 9:
				if frozen[agent] {
					desc = agent + " thaws"
					tab.Thaw(agent)
					lastSeen[agent] = clk.Now()
				} else {
					desc = agent + " freezes"
					tab.Freeze(agent)
				}
				frozen[agent] = !frozen[agent]
			default:
				d := time.Duration(r.Int64N(int64(lease)))
				desc = fmt.Sprintf("clock +%s", d)
				clk.Advance(d)
				tab.Sweep()
			}

			if m.err != nil {
				t.Fatalf("seed %d step %d: %s: %v", seed, step, desc, m.err)
			}
			// The stream and the table tell the same story.
			if got := holders(tab); !reflect.DeepEqual(got, m.holder) {
				t.Fatalf("seed %d step %d: %s:\n table  %v\n stream %v", seed, step, desc, got, m.holder)
			}
			queue := tab.Queue()
			if len(queue) != len(m.waiting) {
				t.Fatalf("seed %d step %d: %s: queue %v, stream %v", seed, step, desc, queue, m.waiting)
			}
			for i, w := range queue {
				if w.Agent != m.waiting[i].agent {
					t.Fatalf("seed %d step %d: %s: queue %v, stream %v", seed, step, desc, queue, m.waiting)
				}
			}
			checkTable(t, tab, clk.Now(), frozen, lastSeen, fmt.Sprintf("seed %d step %d: %s", seed, step, desc))
		}

		// Live: once every agent stops, one lease empties the table.
		for agent := range frozen {
			if frozen[agent] {
				tab.Thaw(agent)
			}
		}
		clk.Advance(lease)
		tab.Sweep()
		if len(tab.Snapshot()) != 0 || len(tab.Queue()) != 0 || len(m.holder) != 0 || len(m.waiting) != 0 {
			t.Fatalf("seed %d: claims survived a lease of silence: %v %v", seed, tab.Snapshot(), tab.Queue())
		}
	}
}

func heldBy(tab *Table, agent string) map[string]bool {
	out := map[string]bool{}
	for _, c := range tab.Held(agent) {
		out[c.Entity] = true
	}
	return out
}

// checkTable checks the table's own state: no two agents hold conflicting
// entities, no claim outlives its lease, and nobody waits for something
// that could be granted.
func checkTable(t *testing.T, tab *Table, now time.Time, frozen map[string]bool, lastSeen map[string]time.Time, where string) {
	t.Helper()
	snapshot := tab.Snapshot()
	for i, a := range snapshot {
		for _, b := range snapshot[i+1:] {
			if a.Agent != b.Agent && entity.Conflict(a.Entity, b.Entity) {
				t.Fatalf("%s: %s holds %s and %s holds %s", where, a.Agent, a.Entity, b.Agent, b.Entity)
			}
		}
		if !frozen[a.Agent] {
			if !now.Before(a.Expires) {
				t.Fatalf("%s: claim of %s on %s ran out at %v, now is %v", where, a.Agent, a.Entity, a.Expires, now)
			}
			if silent := now.Sub(lastSeen[a.Agent]); silent >= lease {
				t.Fatalf("%s: %s still holds %s after %s of silence", where, a.Agent, a.Entity, silent)
			}
		}
	}

	// No lost wake-up: every queued request is blocked by a holder or by
	// someone ahead of it.
	queue := tab.Queue()
	for i, w := range queue {
		blocked := false
		for _, id := range w.Entities {
			for _, c := range snapshot {
				blocked = blocked || (c.Agent != w.Agent && entity.Conflict(id, c.Entity))
			}
			for _, ahead := range queue[:i] {
				for _, wanted := range ahead.Entities {
					blocked = blocked || entity.Conflict(id, wanted)
				}
			}
		}
		if !blocked {
			t.Fatalf("%s: %s waits for %v, which nothing blocks", where, w.Agent, w.Entities)
		}
	}
}

// TestConcurrentUse runs real goroutines against one table. It is meant for
// the race detector. The model runs inside the observer, which the table
// calls under its lock, so it sees every transition in order.
func TestConcurrentUse(t *testing.T) {
	clk := newClock()
	m := newModel()
	var count int
	tab := New(lease, clk.Now, func(tr Transition) {
		m.apply(tr)
		count++
	})
	tab.SetGraph(testGraph())

	const agents, steps = 8, 400
	var wg sync.WaitGroup
	for a := range agents {
		wg.Add(1)
		go func() {
			defer wg.Done()
			r := rand.New(rand.NewPCG(uint64(a), 7))
			agent := fmt.Sprintf("agent-%d", a)
			for range steps {
				switch r.IntN(8) {
				case 0, 1, 2, 3:
					res := tab.Request(agent, pick(r, 1+r.IntN(2)), "work", r.IntN(3) == 0)
					if res.Outcome == Queued {
						// Wait a moment the way a long poll would.
						select {
						case <-res.Done:
						case <-time.After(time.Millisecond):
						}
					}
				case 4:
					tab.Release(agent, pick(r, 1))
				case 5:
					tab.ReleaseAll(agent)
				case 6:
					tab.Freeze(agent)
					tab.Uncovered(agent, pick(r, 2))
					tab.Thaw(agent)
				default:
					clk.Advance(time.Duration(r.Int64N(int64(lease / 4))))
					tab.Sweep()
					tab.Snapshot()
					tab.Queue()
				}
			}
		}()
	}
	wg.Wait()

	clk.Advance(lease)
	tab.Sweep()
	tab.mu.Lock()
	err, n := m.err, count
	left := sort.StringSlice(sortedKeys(m.holder))
	tab.mu.Unlock()
	if err != nil {
		t.Fatal(err)
	}
	if len(left) != 0 || len(tab.Snapshot()) != 0 {
		t.Fatalf("claims left after a lease of silence: %v", left)
	}
	if n == 0 {
		t.Fatal("the run produced no transitions")
	}
}
