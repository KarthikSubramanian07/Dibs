package claims

import (
	"errors"
	"reflect"
	"sync"
	"testing"
	"time"

	"github.com/KarthikSubramanian07/Dibs/simon/core"
	"github.com/KarthikSubramanian07/Dibs/simon/coupling"
)

const lease = 120 * time.Second

// clock is a manual clock.
type clock struct {
	mu sync.Mutex
	t  time.Time
}

func newClock() *clock {
	return &clock{t: time.Date(2026, 12, 10, 8, 0, 0, 0, time.UTC)}
}

func (c *clock) Now() time.Time {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.t
}

func (c *clock) Advance(d time.Duration) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.t = c.t.Add(d)
}

// recorder collects transitions.
type recorder struct {
	list []Transition
}

func (r *recorder) observe(tr Transition) { r.list = append(r.list, tr) }

func (r *recorder) take() []Transition {
	out := r.list
	r.list = nil
	return out
}

func newTable() (*Table, *clock, *recorder) {
	c, r := newClock(), &recorder{}
	return New(lease, c.Now, r.observe), c, r
}

const (
	fA    = "a.c#fn:f"
	gA    = "a.c#fn:g"
	hA    = "a.c#fn:h"
	fileA = "a.c#file:*"
	pB    = "b.c#fn:p"
	fileB = "b.c#file:*"
)

func mustGrant(t *testing.T, tab *Table, agent string, ids ...string) Result {
	t.Helper()
	res := tab.Request(agent, ids, "intent of "+agent, false)
	if res.Outcome != Granted {
		t.Fatalf("%s asking for %v: outcome %d, blockers %+v", agent, ids, res.Outcome, res.Blockers)
	}
	return res
}

func holders(tab *Table) map[string]string {
	out := map[string]string{}
	for _, c := range tab.Snapshot() {
		out[c.Entity] = c.Agent
	}
	return out
}

func wantHolders(t *testing.T, tab *Table, want map[string]string) {
	t.Helper()
	if got := holders(tab); !reflect.DeepEqual(got, want) {
		t.Fatalf("holders = %v, want %v", got, want)
	}
}

func TestGrantAndDeny(t *testing.T) {
	tab, clk, _ := newTable()
	res := mustGrant(t, tab, "ann", fA, gA)
	if len(res.Claims) != 2 || !reflect.DeepEqual(res.Fresh, []string{fA, gA}) {
		t.Fatalf("grant result = %+v", res)
	}
	if want := clk.Now().Add(lease); !res.Claims[0].Expires.Equal(want) {
		t.Fatalf("expires = %v, want %v", res.Claims[0].Expires, want)
	}

	// All or nothing: h is free, but g is taken, so bob gets neither.
	res = tab.Request("bob", []string{hA, gA}, "bob's plan", false)
	if res.Outcome != Denied {
		t.Fatalf("outcome = %d, want Denied", res.Outcome)
	}
	want := []Blocker{{Entity: gA, Agent: "ann", Intent: "intent of ann", Expires: clk.Now().Add(lease)}}
	if !reflect.DeepEqual(res.Blockers, want) {
		t.Fatalf("blockers = %+v, want %+v", res.Blockers, want)
	}
	wantHolders(t, tab, map[string]string{fA: "ann", gA: "ann"})

	// Asking again for what you hold is a renewal, not a conflict.
	clk.Advance(time.Second)
	res = tab.Request("ann", []string{gA, hA, hA}, "new intent", false)
	if res.Outcome != Granted || !reflect.DeepEqual(res.Fresh, []string{hA}) || len(res.Claims) != 2 {
		t.Fatalf("re-request = %+v", res)
	}
	if c, _ := tab.Covering(gA); c.Intent != "new intent" {
		t.Fatalf("intent was not updated: %+v", c)
	}
}

func TestFileAndEntityConflicts(t *testing.T) {
	cases := []struct {
		name     string
		held     string
		asked    string
		wantDeny bool
		wantVia  string
	}{
		{"same entity", fA, fA, true, ""},
		{"other entity in the file", fA, gA, false, ""},
		{"file after entity", fA, fileA, true, fA},
		{"entity after file", fileA, fA, true, fileA},
		{"file after file", fileA, fileA, true, ""},
		{"other file", fileA, fileB, false, ""},
		{"entity in another file", fileA, pB, false, ""},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			tab, _, _ := newTable()
			mustGrant(t, tab, "ann", tc.held)
			res := tab.Request("bob", []string{tc.asked}, "", false)
			if denied := res.Outcome == Denied; denied != tc.wantDeny {
				t.Fatalf("holding %s, asking %s: outcome %d", tc.held, tc.asked, res.Outcome)
			}
			if tc.wantDeny {
				if len(res.Blockers) != 1 || res.Blockers[0].Agent != "ann" || res.Blockers[0].Via != tc.wantVia {
					t.Fatalf("blockers = %+v", res.Blockers)
				}
			}
			// What excludes another agent never excludes the holder.
			if !tc.wantDeny {
				return
			}
			if res := tab.Request("ann", []string{tc.asked}, "", false); res.Outcome != Granted {
				t.Fatalf("the holder was denied %s", tc.asked)
			}
		})
	}

	t.Run("a file request lists every holder inside", func(t *testing.T) {
		tab, _, _ := newTable()
		mustGrant(t, tab, "ann", gA)
		mustGrant(t, tab, "bob", fA)
		mustGrant(t, tab, "cy", pB)
		res := tab.Request("dee", []string{fileA}, "", false)
		if len(res.Blockers) != 2 || res.Blockers[0].Via != fA || res.Blockers[0].Agent != "bob" || res.Blockers[1].Via != gA {
			t.Fatalf("blockers = %+v", res.Blockers)
		}
	})

	t.Run("coverage", func(t *testing.T) {
		tab, _, _ := newTable()
		mustGrant(t, tab, "ann", fileA)
		mustGrant(t, tab, "bob", pB)
		if c, ok := tab.Covering(gA); !ok || c.Agent != "ann" || c.Entity != fileA {
			t.Fatalf("Covering(%s) = %+v, %v", gA, c, ok)
		}
		if _, ok := tab.Covering(fileB); ok {
			t.Fatal("a claim inside a file does not cover the file")
		}
		got := tab.Uncovered("ann", []string{fA, "a.c#fn:new", fileA, pB, fileB, "c.c#fn:x"})
		want := []string{pB, fileB, "c.c#fn:x"}
		var ids []string
		for _, b := range got {
			ids = append(ids, b.Entity)
		}
		if !reflect.DeepEqual(ids, want) {
			t.Fatalf("Uncovered = %v, want %v", ids, want)
		}
		if got[0].Agent != "bob" || got[1].Agent != "" || got[2].Agent != "" {
			t.Fatalf("Uncovered holders = %+v", got)
		}
		if in := tab.Inside("b.c"); len(in) != 1 || in[0].Entity != pB {
			t.Fatalf("Inside(b.c) = %+v", in)
		}
	})
}

func TestLeaseExpiryAndRenewal(t *testing.T) {
	tab, clk, rec := newTable()
	mustGrant(t, tab, "ann", fA)
	clk.Advance(30 * time.Second)
	mustGrant(t, tab, "ann", gA) // any request renews every claim of the agent
	mustGrant(t, tab, "bob", pB)
	rec.take()

	clk.Advance(lease - time.Nanosecond)
	wantHolders(t, tab, map[string]string{fA: "ann", gA: "ann", pB: "bob"})
	if c, _ := tab.Covering(fA); !c.Expires.Equal(clk.Now().Add(time.Nanosecond)) {
		t.Fatalf("expires = %v", c.Expires)
	}

	tab.Touch("bob")
	clk.Advance(time.Nanosecond)
	// ann was last heard from exactly one lease ago. bob renewed.
	wantHolders(t, tab, map[string]string{pB: "bob"})
	got := rec.take()
	if len(got) != 1 || got[0].Kind != ExpiredKind || got[0].Agent != "ann" || !reflect.DeepEqual(got[0].Entities, []string{fA, gA}) {
		t.Fatalf("transitions = %+v", got)
	}

	// Nothing renews a claim except its holder.
	clk.Advance(lease / 2)
	tab.Request("cy", []string{pB}, "", false)
	tab.Touch("ann")
	clk.Advance(lease / 2)
	wantHolders(t, tab, map[string]string{})

	// An expired agent starts from nothing.
	if res := tab.Request("bob", []string{pB, fA}, "", false); res.Outcome != Granted || len(res.Fresh) != 2 {
		t.Fatalf("request after expiry = %+v", res)
	}
}

func TestRelease(t *testing.T) {
	tab, _, rec := newTable()
	mustGrant(t, tab, "ann", fA, gA, pB)
	mustGrant(t, tab, "bob", hA)
	rec.take()

	released, err := tab.Release("ann", []string{gA, hA, "a.c#fn:nobody", gA})
	if err != nil || !reflect.DeepEqual(released, []string{gA}) {
		t.Fatalf("Release = %v, %v", released, err)
	}
	wantHolders(t, tab, map[string]string{fA: "ann", pB: "ann", hA: "bob"})

	released, err = tab.ReleaseAll("ann")
	if err != nil || !reflect.DeepEqual(released, []string{fA, pB}) {
		t.Fatalf("ReleaseAll = %v, %v", released, err)
	}
	wantHolders(t, tab, map[string]string{hA: "bob"})
	got := rec.take()
	if len(got) != 2 || got[0].Kind != ReleasedKind || got[1].Kind != ReleasedKind || !reflect.DeepEqual(got[1].Entities, []string{fA, pB}) {
		t.Fatalf("transitions = %+v", got)
	}
	if released, _ := tab.ReleaseAll("ann"); len(released) != 0 || len(rec.take()) != 0 {
		t.Fatal("releasing nothing should report nothing")
	}
}

func TestQueueIsFirstInFirstOut(t *testing.T) {
	tab, _, rec := newTable()
	mustGrant(t, tab, "ann", fA)

	var done []<-chan struct{}
	for i, agent := range []string{"bob", "cy", "dee"} {
		res := tab.Request(agent, []string{fA}, "wait "+agent, true)
		if res.Outcome != Queued || res.Position != i+1 {
			t.Fatalf("%s: outcome %d position %d", agent, res.Outcome, res.Position)
		}
		if res.Blockers[0].Agent != "ann" || res.Blockers[0].Queued {
			t.Fatalf("%s: first blocker = %+v", agent, res.Blockers[0])
		}
		done = append(done, res.Done)
	}
	q := tab.Queue()
	if len(q) != 3 || q[0].Agent != "bob" || q[2].Agent != "dee" || q[1].Position != 2 {
		t.Fatalf("queue = %+v", q)
	}
	rec.take()

	for i, next := range []string{"bob", "cy", "dee"} {
		prev := []string{"ann", "bob", "cy"}[i]
		if _, err := tab.ReleaseAll(prev); err != nil {
			t.Fatal(err)
		}
		wantHolders(t, tab, map[string]string{fA: next})
		select {
		case <-done[i]:
		default:
			t.Fatalf("%s was granted but its Done channel is open", next)
		}
		got := rec.take()
		if len(got) != 2 || got[0].Kind != ReleasedKind || got[1].Kind != GrantedKind || !got[1].FromQueue || got[1].Agent != next || got[1].Intent != "wait "+next {
			t.Fatalf("after %s released: %+v", prev, got)
		}
	}
	if len(tab.Queue()) != 0 {
		t.Fatal("queue should be empty")
	}
}

func TestQueueDoesNotLetLaterRequestsOvertake(t *testing.T) {
	tab, _, _ := newTable()
	mustGrant(t, tab, "ann", fA)

	// bob waits for f and g. g is free, but it is reserved for bob now.
	if res := tab.Request("bob", []string{fA, gA}, "", true); res.Outcome != Queued {
		t.Fatalf("bob: %+v", res)
	}
	res := tab.Request("cy", []string{gA}, "", false)
	if res.Outcome != Denied || len(res.Blockers) != 1 || !res.Blockers[0].Queued || res.Blockers[0].Agent != "bob" {
		t.Fatalf("cy should be denied by bob's place in the queue: %+v", res)
	}
	// The whole file conflicts with what bob waits for, too.
	if res := tab.Request("cy", []string{fileA}, "", false); res.Outcome != Denied {
		t.Fatalf("cy got the file past the queue: %+v", res)
	}
	// h is not wanted by anyone ahead, so it is free.
	mustGrant(t, tab, "cy", hA)

	// cy queues behind bob for g. dee queues for something unrelated to
	// bob but related to cy.
	if res := tab.Request("cy", []string{gA}, "", true); res.Outcome != Queued || res.Position != 2 {
		t.Fatalf("cy: %+v", res)
	}
	if res := tab.Request("dee", []string{hA}, "", true); res.Outcome != Queued || res.Position != 3 {
		t.Fatalf("dee: %+v", res)
	}

	// ann leaves: bob gets both. cy still waits for g, dee still waits
	// for h, which cy holds.
	tab.ReleaseAll("ann")
	wantHolders(t, tab, map[string]string{fA: "bob", gA: "bob", hA: "cy"})
	// bob leaves: cy gets g. Then cy leaves: dee gets h.
	tab.ReleaseAll("bob")
	wantHolders(t, tab, map[string]string{gA: "cy", hA: "cy"})
	tab.ReleaseAll("cy")
	wantHolders(t, tab, map[string]string{hA: "dee"})
}

func TestQueuePollReplaceAndCancel(t *testing.T) {
	tab, _, rec := newTable()
	mustGrant(t, tab, "ann", fA, pB)
	first := tab.Request("bob", []string{fA}, "one", true)
	tab.Request("cy", []string{fA}, "", true)

	// Polling with the same request keeps bob's place.
	again := tab.Request("bob", []string{fA}, "one, reworded", true)
	if again.Outcome != Queued || again.Position != 1 || again.Done != first.Done {
		t.Fatalf("poll = %+v", again)
	}
	if q := tab.Queue(); len(q) != 2 || q[0].Intent != "one, reworded" {
		t.Fatalf("queue = %+v", q)
	}

	// A different request replaces the old one and goes to the back.
	rec.take()
	moved := tab.Request("bob", []string{pB}, "two", true)
	if moved.Outcome != Queued || moved.Position != 2 {
		t.Fatalf("replacement = %+v", moved)
	}
	select {
	case <-first.Done:
	default:
		t.Fatal("the replaced request should be done")
	}
	got := rec.take()
	if len(got) != 2 || got[0].Kind != ReleasedKind || !got[0].Waiting || got[1].Kind != QueuedKind {
		t.Fatalf("transitions = %+v", got)
	}

	// Releasing a wanted entity cancels the queued request.
	if released, err := tab.Release("bob", []string{pB}); err != nil || len(released) != 0 {
		t.Fatalf("Release = %v, %v", released, err)
	}
	if q := tab.Queue(); len(q) != 1 || q[0].Agent != "cy" {
		t.Fatalf("queue = %+v", q)
	}

	// A waiting request that can be granted right away never queues.
	if res := tab.Request("dee", []string{gA}, "", true); res.Outcome != Granted {
		t.Fatalf("free entity with wait = %+v", res)
	}
}

func TestQueuedRequestsExpireToo(t *testing.T) {
	tab, clk, rec := newTable()
	mustGrant(t, tab, "ann", fA)
	clk.Advance(lease / 2)
	bob := tab.Request("bob", []string{fA}, "", true)
	clk.Advance(lease / 4)
	tab.Request("cy", []string{fA}, "", true)
	tab.Touch("ann")
	rec.take()

	// bob goes silent. Its place in the queue is given up after a lease.
	clk.Advance(3 * lease / 4)
	tab.Touch("ann")
	tab.Touch("cy")
	if q := tab.Queue(); len(q) != 1 || q[0].Agent != "cy" {
		t.Fatalf("queue = %+v", q)
	}
	select {
	case <-bob.Done:
	default:
		t.Fatal("bob's request should be done")
	}
	got := rec.take()
	if len(got) != 1 || got[0].Kind != ExpiredKind || !got[0].Waiting || got[0].Agent != "bob" {
		t.Fatalf("transitions = %+v", got)
	}

	// ann goes silent as well: cy, who kept polling, gets the entity.
	clk.Advance(lease / 2)
	tab.Touch("cy")
	clk.Advance(lease / 2)
	tab.Touch("cy")
	wantHolders(t, tab, map[string]string{fA: "cy"})
}

// TestResume covers the ways a request can leave the queue while its caller
// waits. Only a request the agent gave up is not asked again.
func TestResume(t *testing.T) {
	for _, c := range []struct {
		name    string
		then    func(tab *Table, clk *clock)
		ok      bool
		outcome Outcome
	}{
		{"nothing happened", func(*Table, *clock) {}, true, Queued},
		{"granted", func(tab *Table, _ *clock) { tab.ReleaseAll("ann") }, true, Granted},
		{"lease ran out", func(tab *Table, clk *clock) {
			clk.Advance(lease / 2)
			tab.Touch("ann")
			clk.Advance(lease / 2)
		}, true, Queued},
		{"landed something else", func(tab *Table, _ *clock) { tab.ReleaseAll("bob") }, true, Queued},
		{"released", func(tab *Table, _ *clock) { tab.Release("bob", []string{"a.c#fn:f"}) }, false, 0},
		{"replaced", func(tab *Table, _ *clock) { tab.Request("bob", []string{"b.c#fn:g"}, "", true) }, false, 0},
		{"left", func(tab *Table, _ *clock) { tab.Leave("bob") }, false, 0},
		{"granted, then left", func(tab *Table, _ *clock) { tab.ReleaseAll("ann"); tab.Leave("bob") }, false, 0},
	} {
		t.Run(c.name, func(t *testing.T) {
			tab, clk, _ := newTable()
			mustGrant(t, tab, "ann", "a.c#fn:f", "b.c#fn:g")
			queued := tab.Request("bob", []string{"a.c#fn:f"}, "", true)
			if queued.Outcome != Queued {
				t.Fatalf("bob's request: %+v", queued)
			}
			c.then(tab, clk)
			before := len(tab.Queue())
			res, ok := tab.Resume("bob", queued, "")
			if ok != c.ok || res.Outcome != c.outcome {
				t.Fatalf("Resume = %+v, %v", res, ok)
			}
			if !ok && len(tab.Queue()) != before {
				t.Fatalf("Resume put bob back in line: %+v", tab.Queue())
			}
		})
	}
}

func TestFreezeHoldsClaimsThroughALanding(t *testing.T) {
	tab, clk, _ := newTable()
	mustGrant(t, tab, "ann", fA)
	tab.Freeze("ann")

	clk.Advance(10 * lease)
	wantHolders(t, tab, map[string]string{fA: "ann"})
	if _, err := tab.Release("ann", []string{fA}); !errors.Is(err, ErrLanding) {
		t.Fatalf("Release while frozen: %v", err)
	}
	if _, err := tab.ReleaseAll("ann"); !errors.Is(err, ErrLanding) {
		t.Fatalf("ReleaseAll while frozen: %v", err)
	}
	if res := tab.Request("bob", []string{fA}, "", false); res.Outcome != Denied {
		t.Fatal("a frozen claim was given away")
	}

	// After the landing the lease runs from the thaw.
	tab.Thaw("ann")
	clk.Advance(lease - time.Second)
	wantHolders(t, tab, map[string]string{fA: "ann"})
	clk.Advance(time.Second)
	wantHolders(t, tab, map[string]string{})

	// A claim that had run out before the freeze is not revived by it.
	mustGrant(t, tab, "ann", fA)
	clk.Advance(lease)
	tab.Freeze("ann")
	wantHolders(t, tab, map[string]string{})
	tab.Thaw("ann")
}

func TestDecideRecordsTheVerdictBeforeTheNextChange(t *testing.T) {
	tab, clk, rec := newTable()
	mustGrant(t, tab, "ann", fA, fileB)
	rec.take()

	verdict := func(agent string, ids ...string) (missing []Blocker) {
		tab.Decide(agent, ids, func(m []Blocker) {
			missing = m
			// What the callback records sits between the transitions
			// before it and the ones after it.
			rec.observe(Transition{Agent: "verdict for " + agent})
		})
		return missing
	}
	if m := verdict("ann", fA, pB); len(m) != 0 {
		t.Fatalf("ann is not covered for what it holds: %+v", m)
	}
	if m := verdict("bob", fA, gA); len(m) != 2 || m[0].Agent != "ann" || m[1].Agent != "" {
		t.Fatalf("bob on ann's entity and on a free one: %+v", m)
	}
	if m := verdict("bob", pB); len(m) != 1 || m[0].Agent != "ann" || m[0].Via != fileB {
		t.Fatalf("bob on an entity in a file ann holds: %+v", m)
	}

	// A lease that has run out is swept before the verdict, so the expiry
	// is recorded first and the verdict agrees with it.
	clk.Advance(lease)
	if m := verdict("ann", fA); len(m) != 1 || m[0].Agent != "" {
		t.Fatalf("ann after its lease ran out: %+v", m)
	}
	got := rec.take()
	if n := len(got); n < 2 || got[n-2].Kind != ExpiredKind || got[n-1].Agent != "verdict for ann" {
		t.Fatalf("the expiry was not recorded before the verdict: %+v", got)
	}
}

// The daemon's clock is local time with nanoseconds. What the table shows
// is UTC to the millisecond, like the timestamps of events.
func TestShownTimesAreUTCMilliseconds(t *testing.T) {
	at := time.Date(2026, 12, 10, 0, 12, 52, 373_181_500, time.FixedZone("west", -8*3600))
	tab := New(lease, func() time.Time { return at }, nil)
	want := time.Date(2026, 12, 10, 8, 12, 52, 373_000_000, time.UTC)

	shown := map[string]time.Time{}
	granted := mustGrant(t, tab, "ann", fA).Claims[0]
	shown["Claim.Granted"], shown["Claim.Expires"] = granted.Granted, granted.Expires.Add(-lease)
	queued := tab.Request("bob", []string{fA}, "", true)
	shown["Blocker.Expires"] = queued.Blockers[0].Expires.Add(-lease)
	shown["Blocker.Expires of a waiter"] = tab.Request("cy", []string{fA}, "", false).Blockers[1].Expires.Add(-lease)
	shown["Waiting.Since"] = tab.Queue()[0].Since
	shown["Snapshot"] = tab.Snapshot()[0].Granted
	for name, got := range shown {
		if got.Location() != time.UTC || !got.Equal(want) {
			t.Errorf("%s is %s, want %s", name, got.Format(time.RFC3339Nano), want.Format(time.RFC3339Nano))
		}
	}
}

func testGraph() *coupling.Graph {
	ent := func(path, name string, at int) core.Entity {
		return core.Entity{ID: path + "#fn:" + name, Path: path, Kind: "fn", Name: name, StartByte: at}
	}
	return coupling.New(&core.Index{
		Entities: []core.Entity{ent("a.c", "f", 1), ent("a.c", "g", 2), ent("a.c", "h", 3), ent("b.c", "p", 1), ent("b.c", "q", 2)},
		Edges: []core.Edge{
			{From: fA, To: gA}, {From: gA, To: hA}, {From: pB, To: gA}, {From: "b.c#fn:q", To: pB},
		},
	})
}

func TestHeadsUp(t *testing.T) {
	tab, _, rec := newTable()
	tab.SetGraph(testGraph())
	mustGrant(t, tab, "ann", fA)
	mustGrant(t, tab, "bob", fileB)
	rec.take()

	// g is used by f (ann) and by p, which bob covers with the whole file.
	res := mustGrant(t, tab, "cy", gA, hA)
	want := []HeadsUp{
		{Entity: gA, Coupled: fA, Agent: "ann", Intent: "intent of ann"},
		{Entity: gA, Coupled: pB, Agent: "bob", Intent: "intent of bob"},
	}
	if !reflect.DeepEqual(res.HeadsUp, want) {
		t.Fatalf("heads-up = %+v\n    want %+v", res.HeadsUp, want)
	}
	if got := rec.take(); len(got) != 1 || !reflect.DeepEqual(got[0].HeadsUp, want) {
		t.Fatalf("transition = %+v", got)
	}

	// A renewal repeats the notice in the answer but not in the stream.
	res = mustGrant(t, tab, "cy", gA)
	if len(res.HeadsUp) != 2 || len(rec.take()) != 0 {
		t.Fatalf("renewal: heads-up %+v", res.HeadsUp)
	}

	// A grant from the queue carries its notices as well.
	tab.Request("dee", []string{fA}, "dee waits", true)
	rec.take()
	tab.ReleaseAll("ann")
	got := rec.take()
	wantQueued := []HeadsUp{{Entity: fA, Coupled: gA, Agent: "cy", Intent: "intent of cy"}}
	if len(got) != 2 || !got[1].FromQueue || !reflect.DeepEqual(got[1].HeadsUp, wantQueued) {
		t.Fatalf("queue grant = %+v", got)
	}
}

func TestSuggestions(t *testing.T) {
	tab, _, _ := newTable()
	tab.SetGraph(testGraph())
	mustGrant(t, tab, "ann", gA)

	// Neighbours of g by distance: f, h (same file), p, then q.
	res := tab.Request("bob", []string{gA}, "", false)
	if want := []string{fA, hA, pB, "b.c#fn:q"}; !reflect.DeepEqual(res.Suggestions, want) {
		t.Fatalf("suggestions = %v, want %v", res.Suggestions, want)
	}

	// Held entities, entities under a held file and entities someone is
	// queued for are not offered.
	mustGrant(t, tab, "cy", fA)
	mustGrant(t, tab, "dee", fileB)
	tab.Request("eve", []string{gA, hA}, "", true)
	res = tab.Request("bob", []string{gA}, "", false)
	if len(res.Suggestions) != 0 {
		t.Fatalf("suggestions = %v, want none", res.Suggestions)
	}

	// Without a graph there is nothing to suggest, and that is fine.
	bare, _, _ := newTable()
	mustGrant(t, bare, "ann", gA)
	if res := bare.Request("bob", []string{gA}, "", false); res.Outcome != Denied || res.Suggestions != nil {
		t.Fatalf("no graph: %+v", res)
	}
}

func TestRankSuggestionsPutsFunctionsInTheSameFileFirst(t *testing.T) {
	contested := []string{"xdiff/xutils.c#fn:hash"}
	near := []string{
		"negotiator/skipping.c#type:data",
		"xdiff/xdiff.h#macro:XDF_IGNORE_WHITESPACE",
		"xdiff/xdiff.h#fn:xdl_diff",
		"other/far.c#fn:far",
		"xdiff/xutils.c#var:table",
		"xdiff/xutils.c#fn:xdl_recmatch",
		"xdiff/xutils.c#fn:xdl_hash_record",
	}
	got := rankSuggestions(contested, near, 5)
	want := []string{
		"xdiff/xutils.c#fn:xdl_recmatch",
		"xdiff/xutils.c#fn:xdl_hash_record",
		"xdiff/xdiff.h#fn:xdl_diff",
		"other/far.c#fn:far",
		"xdiff/xutils.c#var:table",
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("ranked %v, want %v", got, want)
	}
	if got := rankSuggestions(contested, near[:2], 5); len(got) != 2 {
		t.Fatalf("fewer than the limit: %v", got)
	}
}
