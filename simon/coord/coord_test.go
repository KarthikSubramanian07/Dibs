package coord_test

import (
	"context"
	"errors"
	"reflect"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/KarthikSubramanian07/Dibs/simon/claims"
	"github.com/KarthikSubramanian07/Dibs/simon/coord"
	"github.com/KarthikSubramanian07/Dibs/simon/core"
	"github.com/KarthikSubramanian07/Dibs/simon/events"
	"github.com/KarthikSubramanian07/Dibs/simon/gate"
	"github.com/KarthikSubramanian07/Dibs/simon/internal/testrepo"
	"github.com/KarthikSubramanian07/Dibs/simon/internal/testrig"
	"github.com/KarthikSubramanian07/Dibs/simon/receipt"
	"github.com/KarthikSubramanian07/Dibs/simon/stats"
)

const (
	alpha = testrig.Alpha
	beta  = testrig.Beta
	gamma = testrig.Gamma
)

var ctx = context.Background()

func join(t *testing.T, r *testrig.Rig, name string) coord.Joined {
	t.Helper()
	j, err := r.Coord.Join(name, "model-"+name)
	if err != nil {
		t.Fatal(err)
	}
	return j
}

func claim(t *testing.T, r *testrig.Rig, agent string, wait bool, ids ...string) coord.Claimed {
	t.Helper()
	res, err := r.Coord.Claim(ctx, agent, ids, "intent of "+agent, wait, 0)
	if err != nil {
		t.Fatal(err)
	}
	return res
}

func mustClaim(t *testing.T, r *testrig.Rig, agent string, ids ...string) coord.Claimed {
	t.Helper()
	res := claim(t, r, agent, false, ids...)
	if res.Outcome != claims.Granted {
		t.Fatalf("%s could not claim %v: %+v", agent, ids, res.Holders)
	}
	return res
}

func code(err error) string {
	var refused *coord.Error
	if errors.As(err, &refused) {
		return refused.Code
	}
	return ""
}

func data(ev events.Event) map[string]any {
	m, _ := ev.Data.(map[string]any)
	return m
}

func TestRunStartAndEnd(t *testing.T) {
	r := testrig.New(t, nil, nil)
	first := r.Events(t, 0)[0]
	if first.Type != events.RunStart || first.Seq != 1 {
		t.Fatalf("first event is %+v, want run.start with seq 1", first)
	}
	d := data(first)
	if d["trunk"] != r.Repo.Trunk() || d["branch"] != "main" || d["repo"] != "repo" {
		t.Fatalf("run.start data: %v", d)
	}
	if strings.Contains(first.TS, "+") || !strings.HasSuffix(first.TS, "Z") {
		t.Fatalf("timestamp %q is not UTC", first.TS)
	}
	r.Coord.Close()
	evs := r.Events(t, 0)
	if last := evs[len(evs)-1]; last.Type != events.RunEnd {
		t.Fatalf("last event is %s, want run.end", last.Type)
	}
}

func TestJoinAuthenticateLeave(t *testing.T) {
	r := testrig.New(t, nil, nil)
	ann := join(t, r, "ann")
	if ann.Agent != "ann" || ann.Color != 0 || len(ann.Token) != 64 {
		t.Fatalf("joined: %+v", ann)
	}
	if _, err := r.Coord.Join("ann", ""); code(err) != coord.AgentExists {
		t.Fatalf("second join with the same name: %v", err)
	}
	for _, bad := range []string{"has space", "-dash", strings.Repeat("x", 65), "a/b"} {
		if _, err := r.Coord.Join(bad, ""); code(err) != coord.BadRequest {
			t.Errorf("join as %q: %v, want bad_request", bad, err)
		}
	}
	anon, err := r.Coord.Join("", "")
	if err != nil || anon.Agent != "agent-2" || anon.Color != 1 {
		t.Fatalf("anonymous join: %+v, %v", anon, err)
	}
	if anon.Token == ann.Token {
		t.Fatal("two agents got the same token")
	}

	if name, ok := r.Coord.Authenticate(ann.Token); !ok || name != "ann" {
		t.Fatalf("authenticate: %q, %v", name, ok)
	}
	if _, ok := r.Coord.Authenticate("not a token"); ok {
		t.Fatal("a made-up token was accepted")
	}

	mustClaim(t, r, "ann", alpha, beta)
	released, err := r.Coord.Leave("ann")
	if err != nil || !reflect.DeepEqual(released, []string{alpha, beta}) {
		t.Fatalf("leave released %v, %v", released, err)
	}
	if _, ok := r.Coord.Authenticate(ann.Token); ok {
		t.Fatal("the token still works after leaving")
	}
	if got := mustClaim(t, r, anon.Agent, alpha); len(got.Entities) != 1 {
		t.Fatalf("alpha is not free after its holder left: %+v", got)
	}

	want := []string{events.RunStart, events.AgentJoin, events.AgentJoin, events.ClaimGranted, events.ClaimReleased, events.AgentLeave, events.ClaimGranted}
	if got := r.Types(t, 0); !reflect.DeepEqual(got, want) {
		t.Fatalf("events:\n got %v\nwant %v", got, want)
	}
	if d := data(r.Events(t, 0)[1]); d["name"] != "ann" || d["model"] != "model-ann" || d["color"] != float64(0) {
		t.Fatalf("agent.join data: %v", d)
	}
}

func TestMapAndWho(t *testing.T) {
	r := testrig.New(t, map[string]string{
		"lib.toy":      testrepo.Lib,
		"sub/util.toy": "func helper() {\n  return alpha()\n}\n",
	}, nil)
	join(t, r, "ann")
	join(t, r, "bob")
	mustClaim(t, r, "ann", alpha)
	mustClaim(t, r, "bob", "sub/util.toy#file:*")

	m := r.Coord.Map("")
	if m.Trunk != r.Repo.Trunk() || m.IndexRev != m.Trunk || m.Branch != "main" || m.LeaseMS != testrig.Lease.Milliseconds() || m.Seq != r.Log.Seq() {
		t.Fatalf("map header: %+v", m)
	}
	holders := map[string]*coord.Holder{}
	for _, e := range m.Entities {
		holders[e.ID] = e.Holder
	}
	for _, id := range []string{alpha, beta, gamma, "sub/util.toy#fn:helper"} {
		if _, ok := holders[id]; !ok {
			t.Fatalf("map has no entity %s: %v", id, holders)
		}
	}
	if h := holders[alpha]; h == nil || h.Agent != "ann" || h.Via != "" || h.Intent != "intent of ann" {
		t.Fatalf("holder of alpha: %+v", h)
	}
	if holders[beta] != nil {
		t.Fatalf("beta has a holder: %+v", holders[beta])
	}
	if h := holders["sub/util.toy#fn:helper"]; h == nil || h.Agent != "bob" || h.Via != "sub/util.toy#file:*" {
		t.Fatalf("holder of helper through the file claim: %+v", h)
	}
	edge := func(from, to string) bool {
		return slices.Contains(m.Edges, core.Edge{From: from, To: to})
	}
	if !edge(beta, alpha) || !edge(gamma, beta) || !edge("sub/util.toy#fn:helper", alpha) {
		t.Fatalf("edges: %v", m.Edges)
	}
	if len(m.Holders) != 2 || len(m.Agents) != 2 || m.Agents[0].Name != "ann" || m.Agents[1].Color != 1 {
		t.Fatalf("claims %v, agents %v", m.Holders, m.Agents)
	}

	sub := r.Coord.Map("sub/")
	if len(sub.Entities) == 0 || len(sub.Holders) != 1 {
		t.Fatalf("map of sub/: %d entities, claims %v", len(sub.Entities), sub.Holders)
	}
	for _, e := range sub.Entities {
		if !strings.HasPrefix(e.Path, "sub/") {
			t.Fatalf("map of sub/ lists %s", e.ID)
		}
	}

	who, err := r.Coord.Who(alpha)
	if err != nil || who.Holder == nil || who.Holder.Agent != "ann" {
		t.Fatalf("who has alpha: %+v, %v", who, err)
	}
	if who, _ := r.Coord.Who(beta); who.Holder != nil {
		t.Fatalf("who has beta: %+v", who.Holder)
	}
	if who, _ := r.Coord.Who("lib.toy#file:*"); who.Holder != nil || len(who.Inside) != 1 || who.Inside[0].Entity != alpha {
		t.Fatalf("who has lib.toy: %+v", who)
	}
	if _, err := r.Coord.Who("no kind here"); code(err) != coord.BadRequest {
		t.Fatalf("who with a malformed id: %v", err)
	}
}

func TestClaimGrantDenyQueue(t *testing.T) {
	r := testrig.New(t, nil, nil)
	join(t, r, "ann")
	join(t, r, "bob")
	start := r.Log.Seq()

	granted := mustClaim(t, r, "ann", alpha, "lib.toy#fn:delta")
	if granted.Trunk != r.Repo.Trunk() || !granted.Expires.Equal(r.Clock.Now().Add(testrig.Lease)) {
		t.Fatalf("grant: %+v", granted)
	}
	if e := granted.Entities[0]; e.ID != alpha || e.BodyHash == nil || !strings.HasPrefix(*e.BodyHash, "b3:") {
		t.Fatalf("alpha in the grant: %+v", e)
	}
	if e := granted.Entities[1]; e.BodyHash != nil {
		t.Fatalf("an entity that is not on the trunk has a body hash: %+v", e)
	}

	denied := claim(t, r, "bob", false, alpha, beta)
	if denied.Outcome != claims.Denied || len(denied.Holders) != 1 || denied.Holders[0].Agent != "ann" || denied.Holders[0].Entity != alpha {
		t.Fatalf("denied: %+v", denied)
	}
	if !slices.Contains(denied.Suggestions, beta) || slices.Contains(denied.Suggestions, alpha) {
		t.Fatalf("suggestions %v should offer beta and not alpha", denied.Suggestions)
	}

	queued := claim(t, r, "bob", true, alpha)
	if queued.Outcome != claims.Queued || queued.Position != 1 || queued.Holders[0].Agent != "ann" {
		t.Fatalf("queued: %+v", queued)
	}

	if _, err := r.Coord.Release("ann", []string{alpha}); err != nil {
		t.Fatal(err)
	}
	if got := claim(t, r, "bob", true, alpha); got.Outcome != claims.Granted {
		t.Fatalf("bob after ann's release: %+v", got)
	}

	want := []string{events.ClaimGranted, events.ClaimDenied, events.ClaimQueued, events.ClaimReleased, events.ClaimGranted}
	if got := r.Types(t, start); !reflect.DeepEqual(got, want) {
		t.Fatalf("events:\n got %v\nwant %v", got, want)
	}
	evs := r.Events(t, start)
	if d := data(evs[1]); evs[1].Agent != "bob" || len(d["holders"].([]any)) != 1 || d["suggestions"] == nil {
		t.Fatalf("claim.denied: %+v", evs[1])
	}
	if d := data(evs[4]); evs[4].Agent != "bob" || d["queued"] != true || d["lease_ms"] != float64(testrig.Lease.Milliseconds()) {
		t.Fatalf("claim.granted from the queue: %+v", evs[4])
	}

	for name, call := range map[string]func() error{
		"no entities":  func() error { _, err := r.Coord.Claim(ctx, "ann", nil, "", false, 0); return err },
		"malformed id": func() error { _, err := r.Coord.Claim(ctx, "ann", []string{"nope"}, "", false, 0); return err },
		"long intent": func() error {
			_, err := r.Coord.Claim(ctx, "ann", []string{beta}, strings.Repeat("x", coord.MaxText+1), false, 0)
			return err
		},
		"too many": func() error {
			_, err := r.Coord.Claim(ctx, "ann", make([]string, coord.MaxEntities+1), "", false, 0)
			return err
		},
		"release none":   func() error { _, err := r.Coord.Release("ann", nil); return err },
		"land no commit": func() error { _, err := r.Coord.Land(ctx, "ann", "", false); return err },
	} {
		if err := call(); code(err) != coord.BadRequest {
			t.Errorf("%s: %v, want bad_request", name, err)
		}
	}
}

func TestHeadsUp(t *testing.T) {
	r := testrig.New(t, nil, nil)
	join(t, r, "ann")
	join(t, r, "bob")
	mustClaim(t, r, "ann", alpha)
	start := r.Log.Seq()

	// beta calls alpha, so bob is told that ann is working next door.
	got := mustClaim(t, r, "bob", beta)
	want := []claims.HeadsUp{{Entity: beta, Coupled: alpha, Agent: "ann", Intent: "intent of ann"}}
	if !reflect.DeepEqual(got.HeadsUp, want) {
		t.Fatalf("heads-up: %+v", got.HeadsUp)
	}
	// Both sides get an event. Each is told about the other's entity.
	evs := r.Events(t, start)
	if len(evs) != 3 || evs[0].Type != events.ClaimGranted || evs[1].Type != events.ClaimHeadsUp || evs[2].Type != events.ClaimHeadsUp {
		t.Fatalf("events: %v", r.Types(t, start))
	}
	if d := data(evs[1]); evs[1].Agent != "bob" || evs[1].Entities[0] != beta || d["coupled"] != alpha || d["holder"] != "ann" || d["intent"] != "intent of ann" {
		t.Fatalf("claim.headsup for the new holder: %+v", evs[1])
	}
	if d := data(evs[2]); evs[2].Agent != "ann" || evs[2].Entities[0] != alpha || d["coupled"] != beta || d["holder"] != "bob" || d["intent"] != "intent of bob" {
		t.Fatalf("claim.headsup for the neighbor: %+v", evs[2])
	}
	if h := mustClaim(t, r, "ann", gamma).HeadsUp; len(h) != 1 || h[0].Agent != "bob" || h[0].Coupled != beta {
		t.Fatalf("heads-up for gamma: %+v", h)
	}
}

func TestLongPollEndsWhenTheEntityComesFree(t *testing.T) {
	r := testrig.New(t, nil, nil)
	join(t, r, "ann")
	join(t, r, "bob")
	mustClaim(t, r, "ann", alpha)

	done := make(chan coord.Claimed, 1)
	go func() {
		res, err := r.Coord.Claim(ctx, "bob", []string{alpha}, "wait for it", true, time.Minute)
		if err != nil {
			t.Error(err)
		}
		done <- res
	}()
	// Release once bob is in the queue.
	for len(r.Coord.Map("").Queue) == 0 {
		time.Sleep(time.Millisecond)
	}
	if _, err := r.Coord.Release("ann", []string{alpha}); err != nil {
		t.Fatal(err)
	}
	select {
	case res := <-done:
		if res.Outcome != claims.Granted {
			t.Fatalf("after the wait: %+v", res)
		}
	case <-time.After(30 * time.Second):
		t.Fatal("the long poll did not return after the release")
	}

	// A wait that nothing ends returns the place in the queue when the
	// caller gives up.
	short, cancel := context.WithTimeout(ctx, 20*time.Millisecond)
	defer cancel()
	res, err := r.Coord.Claim(short, "ann", []string{alpha}, "", true, time.Minute)
	if err != nil || res.Outcome != claims.Queued || res.Position != 1 {
		t.Fatalf("abandoned wait: %+v, %v", res, err)
	}
}

// TestLongPollEndsWhenTheAgentGivesUp ends a waiting claim with another
// request of the same agent. The wait must not put the agent back in line.
func TestLongPollEndsWhenTheAgentGivesUp(t *testing.T) {
	for _, c := range []struct {
		name   string
		giveUp func(r *testrig.Rig) error
		queue  []string
	}{
		{"leave", func(r *testrig.Rig) error { _, err := r.Coord.Leave("bob"); return err }, nil},
		{"release", func(r *testrig.Rig) error { _, err := r.Coord.Release("bob", []string{alpha}); return err }, nil},
		{"ask for something else", func(r *testrig.Rig) error {
			_, err := r.Coord.Claim(ctx, "bob", []string{beta}, "", true, 0)
			return err
		}, []string{beta}},
	} {
		t.Run(c.name, func(t *testing.T) {
			r := testrig.New(t, nil, nil)
			join(t, r, "ann")
			join(t, r, "bob")
			mustClaim(t, r, "ann", alpha, beta)
			done := make(chan error, 1)
			go func() {
				_, err := r.Coord.Claim(ctx, "bob", []string{alpha}, "wait for it", true, time.Minute)
				done <- err
			}()
			for len(r.Coord.Map("").Queue) == 0 {
				time.Sleep(time.Millisecond)
			}
			if err := c.giveUp(r); err != nil {
				t.Fatal(err)
			}
			select {
			case err := <-done:
				if code(err) != coord.RequestWithdrawn {
					t.Errorf("the wait ended with %v, want %s", err, coord.RequestWithdrawn)
				}
			case <-time.After(30 * time.Second):
				t.Fatal("the long poll did not return")
			}
			var queue []string
			for _, w := range r.Coord.Map("").Queue {
				queue = append(queue, w.Entities...)
			}
			if !slices.Equal(queue, c.queue) {
				t.Errorf("in line after giving up: %v, want %v", queue, c.queue)
			}
		})
	}
}

func TestLeaseExpiry(t *testing.T) {
	r := testrig.New(t, nil, nil)
	ann := join(t, r, "ann")
	join(t, r, "bob")
	mustClaim(t, r, "ann", alpha)

	// Any authenticated request keeps the lease alive.
	r.Clock.Advance(testrig.Lease - time.Second)
	if _, ok := r.Coord.Authenticate(ann.Token); !ok {
		t.Fatal("token refused")
	}
	r.Clock.Advance(testrig.Lease - time.Second)
	if got := claim(t, r, "bob", false, alpha); got.Outcome != claims.Denied {
		t.Fatalf("alpha was lost although its holder was active: %+v", got)
	}

	start := r.Log.Seq()
	r.Clock.Advance(2 * time.Second)
	r.Coord.Sweep()
	evs := r.Events(t, start)
	if len(evs) != 1 || evs[0].Type != events.ClaimExpired || evs[0].Agent != "ann" || !reflect.DeepEqual(evs[0].Entities, []string{alpha}) {
		t.Fatalf("after the lease ran out: %+v", evs)
	}
	mustClaim(t, r, "bob", alpha)
}

func TestEditDecision(t *testing.T) {
	r := testrig.New(t, nil, nil)
	join(t, r, "ann")
	join(t, r, "bob")
	mustClaim(t, r, "ann", alpha)
	start := r.Log.Seq()

	ok, err := r.Coord.Edit("ann", "lib.toy", alpha, 3, 1)
	if err != nil || !ok.Allowed || ok.Entity != alpha {
		t.Fatalf("ann edits alpha: %+v, %v", ok, err)
	}
	held, _ := r.Coord.Edit("bob", "", alpha, 1, 0)
	if held.Allowed || held.Holder == nil || held.Holder.Agent != "ann" {
		t.Fatalf("bob edits alpha: %+v", held)
	}
	free, _ := r.Coord.Edit("bob", "lib.toy", beta, 1, 0)
	if free.Allowed || free.Holder != nil {
		t.Fatalf("bob edits unclaimed beta: %+v", free)
	}
	// Without an entity the edit is outside every named one: the file.
	file, _ := r.Coord.Edit("ann", "lib.toy", "", 1, 0)
	if file.Allowed || file.Entity != "lib.toy#file:*" {
		t.Fatalf("ann edits between entities: %+v", file)
	}

	evs := r.Events(t, start)
	want := []string{events.Edit, events.EditBlocked, events.EditBlocked, events.EditBlocked}
	if got := r.Types(t, start); !reflect.DeepEqual(got, want) {
		t.Fatalf("events: %v", got)
	}
	if d := data(evs[0]); d["path"] != "lib.toy" || d["added"] != float64(3) || d["removed"] != float64(1) {
		t.Fatalf("edit data: %v", d)
	}
	if d := data(evs[1]); d["holder"] != "ann" || d["path"] != "lib.toy" {
		t.Fatalf("edit.blocked data: %v", d)
	}
	if d := data(evs[2]); d["holder"] != nil {
		t.Fatalf("edit.blocked on a free entity names a holder: %v", d)
	}

	if _, err := r.Coord.Edit("ann", "", "", 0, 0); code(err) != coord.BadRequest {
		t.Fatalf("edit with nothing named: %v", err)
	}
	if _, err := r.Coord.Edit("ann", "lib.toy", alpha, -1, 0); code(err) != coord.BadRequest {
		t.Fatalf("edit with a negative count: %v", err)
	}
}

func TestLandUpdatesTheMapAndTheReceiptCarriesTheCost(t *testing.T) {
	r := testrig.New(t, nil, nil)
	join(t, r, "ann")
	wt := r.Repo.Worktree("ann")
	before := mustClaim(t, r, "ann", alpha)

	if err := r.Coord.Cost("ann", receipt.Cost{InputTokens: 100, OutputTokens: 40, MicroUSD: 900, WallMS: 5000}); err != nil {
		t.Fatal(err)
	}
	if err := r.Coord.Cost("ann", receipt.Cost{InputTokens: receipt.MaxSafeInteger + 1}); code(err) != coord.BadRequest {
		t.Fatalf("a counter no receipt can hold: %v", err)
	}

	wt.Edit("lib.toy", "return 1", "return 100")
	landed, err := r.Coord.Land(ctx, "ann", wt.Commit("Change alpha"), false)
	if err != nil {
		t.Fatal(err)
	}
	rec := landed.Receipt
	if rec.Cost.InputTokens != 100 || rec.Cost.OutputTokens != 40 || rec.Cost.MicroUSD != 900 || rec.Cost.Model != "model-ann" {
		t.Fatalf("receipt cost: %+v", rec.Cost)
	}
	if _, err := receipt.Verify(r.Coord.Receipts(0)[0], r.Ledger.Signer().PublicKey()); err != nil {
		t.Fatalf("the receipt does not verify: %v", err)
	}

	m := r.Coord.Map("")
	if m.Trunk != r.Repo.Trunk() || m.Trunk != rec.TrunkAfter || m.IndexRev != m.Trunk || len(m.Holders) != 0 {
		t.Fatalf("map after the landing: trunk %s, index %s, claims %v", m.Trunk, m.IndexRev, m.Holders)
	}
	after := mustClaim(t, r, "ann", alpha)
	if *after.Entities[0].BodyHash == *before.Entities[0].BodyHash {
		t.Fatal("the index still has alpha's old body")
	}
	if h := r.Coord.Health(); !h.OK || h.Receipts != 1 || h.Trunk != m.Trunk || h.Seq != r.Log.Seq() {
		t.Fatalf("health: %+v", h)
	}
	if lines := r.Coord.Receipts(0); len(lines) != 1 || len(r.Coord.Receipts(1)) != 0 {
		t.Fatalf("receipts after 0: %d", len(lines))
	}
	if key := r.Coord.PublicKey(); key.Alg != "ed25519" || key.KeyID != rec.KeyID {
		t.Fatalf("public key: %+v", key)
	}

	// The next receipt carries only what was spent since this one.
	if err := r.Coord.Cost("ann", receipt.Cost{InputTokens: 130, OutputTokens: 45, MicroUSD: 1000, WallMS: 9000}); err != nil {
		t.Fatal(err)
	}
	wt.Edit("lib.toy", "return 100", "return 101")
	landed, err = r.Coord.Land(ctx, "ann", wt.Commit("Change alpha again"), false)
	if err != nil {
		t.Fatal(err)
	}
	if c := landed.Receipt.Cost; c.InputTokens != 30 || c.OutputTokens != 5 || c.MicroUSD != 100 || c.WallMS != 4000 {
		t.Fatalf("second receipt cost: %+v", c)
	}
}

func TestRejectedLandingAndFailedIndex(t *testing.T) {
	r := testrig.New(t, nil, nil)
	join(t, r, "ann")
	wt := r.Repo.Worktree("ann")

	// No claim: the gate turns the commit down and the trunk stays.
	wt.Edit("lib.toy", "return 1", "return 2")
	commit := wt.Commit("Change alpha without dibs")
	_, err := r.Coord.Land(ctx, "ann", commit, false)
	var rej *gate.Rejection
	if !errors.As(err, &rej) || rej.Reason != gate.Unclaimed || len(rej.Entities) != 1 || rej.Entities[0].ID != alpha {
		t.Fatalf("landing without a claim: %v", err)
	}

	// With the claim it lands. The index rebuild fails, and the old index
	// stays in use while the trunk moves on.
	mustClaim(t, r, "ann", alpha)
	old := r.Coord.Map("").IndexRev
	r.Core.FailIndex.Store(true)
	start := r.Log.Seq()
	landed, err := r.Coord.Land(ctx, "ann", commit, false)
	if err != nil {
		t.Fatal(err)
	}
	if landed.Receipt.RejectedBefore != 1 {
		t.Fatalf("rejected_before is %d, want 1", landed.Receipt.RejectedBefore)
	}
	m := r.Coord.Map("")
	if m.IndexRev != old || m.Trunk != r.Repo.Trunk() || m.Trunk == old || len(m.Entities) == 0 {
		t.Fatalf("after a failed rebuild: trunk %s, index %s (was %s), %d entities", m.Trunk, m.IndexRev, old, len(m.Entities))
	}
	types := r.Types(t, start)
	if !slices.Contains(types, events.IndexError) {
		t.Fatalf("no index.error event in %v", types)
	}
	// The claims are released only after the index was dealt with, so
	// nobody is granted an entity with a version from before the landing.
	if slices.Index(types, events.IndexError) > slices.Index(types, events.ClaimReleased) {
		t.Fatalf("claims were released before the index rebuild: %v", types)
	}

	r.Core.FailIndex.Store(false)
	mustClaim(t, r, "ann", beta)
	wt.Edit("lib.toy", "return alpha()", "return alpha() + 1")
	if _, err := r.Coord.Land(ctx, "ann", wt.Commit("Change beta"), false); err != nil {
		t.Fatal(err)
	}
	if m := r.Coord.Map(""); m.IndexRev != m.Trunk {
		t.Fatalf("the index did not recover: trunk %s, index %s", m.Trunk, m.IndexRev)
	}
}

// TestLazyExpiryWithoutTicker is the host that freezes the process between
// requests: no background sweep runs at all, the clock jumps far past the
// lease, and the next request of any kind sees the claim gone.
func TestLazyExpiryWithoutTicker(t *testing.T) {
	r := testrig.New(t, nil, nil)
	join(t, r, "ann")
	bob := join(t, r, "bob")
	mustClaim(t, r, "ann", alpha)

	r.Clock.Advance(10 * testrig.Lease)
	start := r.Log.Seq()
	// A read is enough to notice the expiry.
	if w, err := r.Coord.Who(alpha); err != nil || w.Holder != nil {
		t.Fatalf("who after the pause: %+v %v", w, err)
	}
	evs := r.Events(t, start)
	if len(evs) != 1 || evs[0].Type != events.ClaimExpired || evs[0].Agent != "ann" {
		t.Fatalf("events after the pause: %+v", evs)
	}
	// Bob's own request also sweeps first, then renews only Bob.
	if _, ok := r.Coord.Authenticate(bob.Token); !ok {
		t.Fatal("token refused")
	}
	mustClaim(t, r, "bob", alpha)
	for _, h := range r.Coord.Map("").Holders {
		if h.Agent == "ann" {
			t.Fatalf("ann still holds %s", h.Entity)
		}
	}
}

// An agent that comes back after its lease ran out does not get its claims
// back by authenticating: expiry is judged before the request renews.
func TestExpiryIsJudgedBeforeRenewal(t *testing.T) {
	r := testrig.New(t, nil, nil)
	ann := join(t, r, "ann")
	join(t, r, "bob")
	mustClaim(t, r, "ann", alpha)
	r.Clock.Advance(testrig.Lease + time.Millisecond)
	if _, ok := r.Coord.Authenticate(ann.Token); !ok {
		t.Fatal("token refused")
	}
	mustClaim(t, r, "bob", alpha)
}

// A denial starts a blocked spell and the agent's next grant ends it. The
// grant carries the length, and so does the summary.
func TestBlockedTimeAndLandingTimings(t *testing.T) {
	r := testrig.New(t, nil, nil)
	join(t, r, "ann")
	join(t, r, "bob")
	mustClaim(t, r, "ann", alpha)

	// Denied, then five seconds later Bob takes a suggestion.
	if got := claim(t, r, "bob", false, alpha); got.Outcome != claims.Denied {
		t.Fatalf("bob: %+v", got)
	}
	r.Clock.Advance(5 * time.Second)
	start := r.Log.Seq()
	mustClaim(t, r, "bob", beta)
	if evs := r.Events(t, start); evs[0].Type != events.ClaimGranted || data(evs[0])["blocked_ms"] != float64(5000) {
		t.Fatalf("grant after a denial: %+v", evs)
	}
	// A grant without a denial before it carries nothing.
	start = r.Log.Seq()
	mustClaim(t, r, "bob", gamma)
	if _, has := data(r.Events(t, start)[0])["blocked_ms"]; has {
		t.Fatal("a grant without a denial before it has blocked_ms")
	}

	// Queued for three seconds, then granted from the queue.
	if got := claim(t, r, "bob", true, alpha); got.Outcome != claims.Queued {
		t.Fatalf("bob: %+v", got)
	}
	r.Clock.Advance(3 * time.Second)
	wt := r.Repo.Worktree("ann")
	wt.Edit("lib.toy", "return 1", "return 100")
	if _, err := r.Coord.Land(ctx, "ann", wt.Commit("Change alpha"), false); err != nil {
		t.Fatal(err)
	}

	sum, err := r.Coord.Stats()
	if err != nil {
		t.Fatal(err)
	}
	var bob, ann stats.Agent
	for _, a := range sum.Agents {
		switch a.Agent {
		case "bob":
			bob = a
		case "ann":
			ann = a
		}
	}
	if bob.BlockedMS != 8000 || bob.BlockedSpells != 2 || bob.Denials != 1 || bob.Queued != 1 || bob.BlockedNowMS != 0 {
		t.Fatalf("bob: %+v", bob)
	}
	if ann.Landed != 1 || sum.Landed != 1 || sum.QueueWait.Count != 1 || sum.Check.Count != 1 || len(sum.Landings) != 1 {
		t.Fatalf("summary: %+v", sum)
	}
	if l := sum.Landings[0]; l.Outcome != "landed" || l.CheckMS == nil || l.Agent != "ann" {
		t.Fatalf("landing: %+v", l)
	}
	if sum.Blocked.Total != 8000 || sum.Blocked.Max != 5000 || sum.Blocked.Count != 2 {
		t.Fatalf("blocked distribution: %+v", sum.Blocked)
	}

	// An open spell is measured to now.
	if got := claim(t, r, "ann", false, beta); got.Outcome != claims.Denied {
		t.Fatalf("ann: %+v", got)
	}
	r.Clock.Advance(2 * time.Second)
	sum, _ = r.Coord.Stats()
	for _, a := range sum.Agents {
		if a.Agent == "ann" && a.BlockedNowMS != 2000 {
			t.Fatalf("ann's open spell: %+v", a)
		}
	}
}

func TestAblationIsRecorded(t *testing.T) {
	r := testrig.New(t, nil, func(o *coord.Options) { o.Pass.SkipClaims = true })
	d := data(r.Events(t, 0)[0])
	if d["claims_required"] != false || d["check_required"] != true || d["ablation"] != "no-claims" {
		t.Fatalf("run.start: %v", d)
	}
	if h := r.Coord.Health(); h.Config.ClaimsRequired || !h.Config.CheckRequired || h.Config.Ablation != "no-claims" {
		t.Fatalf("health: %+v", h)
	}
	r = testrig.New(t, nil, nil)
	if d := data(r.Events(t, 0)[0]); d["claims_required"] != true || d["check_required"] != true || d["ablation"] != "none" {
		t.Fatalf("run.start: %v", d)
	}
}

func TestBudget(t *testing.T) {
	r := testrig.New(t, nil, func(o *coord.Options) { o.BudgetMicroUSD = 1000 })
	if d := data(r.Events(t, 0)[0]); d["budget_micro_usd"] != float64(1000) {
		t.Fatalf("run.start: %v", d)
	}
	join(t, r, "ann")
	join(t, r, "bob")
	mustClaim(t, r, "ann", alpha)

	start := r.Log.Seq()
	if err := r.Coord.Cost("ann", receipt.Cost{MicroUSD: 600}); err != nil {
		t.Fatal(err)
	}
	evs := r.Events(t, start)
	if len(evs) != 2 || evs[1].Type != events.BudgetUpdate || data(evs[1])["spent_micro_usd"] != float64(600) || data(evs[1])["remaining_micro_usd"] != float64(400) || data(evs[1])["exhausted"] != false {
		t.Fatalf("after 600: %+v", evs)
	}
	// The same report again changes nothing and says nothing.
	start = r.Log.Seq()
	if err := r.Coord.Cost("ann", receipt.Cost{MicroUSD: 600}); err != nil {
		t.Fatal(err)
	}
	if types := r.Types(t, start); len(types) != 1 || types[0] != events.CostSample {
		t.Fatalf("a repeated report: %v", types)
	}
	mustClaim(t, r, "bob", beta)

	// Bob's harness restarts: his old spend is kept.
	if err := r.Coord.Cost("bob", receipt.Cost{MicroUSD: 300}); err != nil {
		t.Fatal(err)
	}
	if err := r.Coord.Cost("bob", receipt.Cost{MicroUSD: 150}); err != nil {
		t.Fatal(err)
	}
	b := r.Coord.Budget()
	if b.SpentMicroUSD != 1050 || !b.Exhausted || b.RemainingMicroUSD != 0 || b.ByAgent["bob"] != 450 {
		t.Fatalf("budget: %+v", b)
	}

	got := claim(t, r, "bob", false, gamma)
	if got.Outcome != claims.Denied || got.Reason != coord.BudgetExhausted {
		t.Fatalf("a claim after the budget is spent: %+v", got)
	}
	last := r.Events(t, r.Log.Seq()-1)[0]
	if last.Type != events.ClaimDenied || data(last)["reason"] != coord.BudgetExhausted {
		t.Fatalf("denial event: %+v", last)
	}
	// Paid-for work still lands.
	wt := r.Repo.Worktree("ann")
	wt.Edit("lib.toy", "return 1", "return 100")
	if _, err := r.Coord.Land(ctx, "ann", wt.Commit("Change alpha"), false); err != nil {
		t.Fatal(err)
	}
	sum, _ := r.Coord.Stats()
	if sum.Budget == nil || !sum.Budget.Exhausted || sum.Budget.SpentMicroUSD != 1050 {
		t.Fatalf("stats budget: %+v", sum.Budget)
	}
}

func TestNoBudgetMeansNoBudgetEvents(t *testing.T) {
	r := testrig.New(t, nil, nil)
	join(t, r, "ann")
	if err := r.Coord.Cost("ann", receipt.Cost{MicroUSD: 1 << 40}); err != nil {
		t.Fatal(err)
	}
	for _, typ := range r.Types(t, 0) {
		if typ == events.BudgetUpdate {
			t.Fatal("budget.update without a budget")
		}
	}
	mustClaim(t, r, "ann", alpha)
	if got := claim(t, r, "ann", false, alpha); got.Outcome != claims.Granted {
		t.Fatal("renewal refused")
	}
}

// Run 1 of the collide experiment: the trunk moved by a plain merge, simon
// did not notice, and a claim was granted against the old trunk. A claim
// must describe the trunk as it is.
func TestClaimsFollowATrunkMovedOutsideTheGate(t *testing.T) {
	r := testrig.New(t, nil, nil)
	join(t, r, "ann")
	before := mustClaim(t, r, "ann", alpha)
	if _, err := r.Coord.Release("ann", []string{alpha}); err != nil {
		t.Fatal(err)
	}

	// Someone else changes alpha and moves the trunk with plain Git.
	wt := r.Repo.Worktree("pusher")
	wt.Edit("lib.toy", "return 1", "return 7")
	pushed := wt.Commit("Change alpha outside the gate")
	old := r.Repo.Trunk()
	r.Repo.Git("update-ref", "refs/heads/main", pushed, old)

	after := mustClaim(t, r, "ann", alpha)
	if after.Trunk != pushed || after.IndexRev != pushed {
		t.Fatalf("grant after the push names trunk %s (index %s), want %s", after.Trunk, after.IndexRev, pushed)
	}
	if *after.Entities[0].BodyHash == *before.Entities[0].BodyHash {
		t.Fatal("the grant still carries alpha's old body hash")
	}
	var moved []events.Event
	for _, ev := range r.Events(t, 0) {
		if ev.Type == events.TrunkMoved {
			moved = append(moved, ev)
		}
	}
	if len(moved) != 1 || data(moved[0])["trunk_before"] != old || data(moved[0])["trunk"] != pushed {
		t.Fatalf("trunk.moved events: %+v", moved)
	}
	if h := r.Coord.Health(); h.Trunk != pushed {
		t.Fatalf("health trunk %s, want %s", h.Trunk, pushed)
	}

	// A landing through the gate is not a move outside it.
	ann := r.Repo.Worktree("ann")
	ann.Edit("lib.toy", "return 7", "return 8")
	if _, err := r.Coord.Land(ctx, "ann", ann.Commit("Change alpha through the gate"), false); err != nil {
		t.Fatal(err)
	}
	r.Coord.Follow(ctx)
	n := 0
	for _, ev := range r.Events(t, 0) {
		if ev.Type == events.TrunkMoved {
			n++
		}
	}
	if n != 1 {
		t.Fatalf("%d trunk.moved events after a gate landing, want 1", n)
	}
}

func TestMapOfNameAndHeld(t *testing.T) {
	r := testrig.New(t, map[string]string{
		"lib.toy":      testrepo.Lib,
		"sub/util.toy": "func helper() {\n  return alpha()\n}\n\nfunc alpha2() {\n  return 2\n}\n",
	}, nil)
	join(t, r, "ann")
	mustClaim(t, r, "ann", beta)

	named := r.Coord.MapOf(coord.MapQuery{Name: "alpha"})
	if len(named.Entities) != 1 || named.Entities[0].ID != alpha {
		t.Fatalf("entities named alpha: %+v", named.Entities)
	}
	if len(named.Edges) != 0 {
		t.Fatalf("edges of a one-entity answer: %v", named.Edges)
	}

	held := r.Coord.MapOf(coord.MapQuery{Held: true})
	if len(held.Entities) != 1 || held.Entities[0].ID != beta || held.Entities[0].Holder == nil {
		t.Fatalf("held entities: %+v", held.Entities)
	}
	if len(held.Holders) != 1 || held.Trunk != r.Repo.Trunk() {
		t.Fatalf("held map header: %+v", held)
	}

	both := r.Coord.MapOf(coord.MapQuery{Path: "sub/", Name: "helper"})
	if len(both.Entities) != 1 || both.Entities[0].ID != "sub/util.toy#fn:helper" {
		t.Fatalf("helper under sub/: %+v", both.Entities)
	}
	if all := r.Coord.MapOf(coord.MapQuery{}); len(all.Entities) != len(r.Coord.Map("").Entities) {
		t.Fatal("the zero query is not the whole map")
	}
}
