package gate

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/KarthikSubramanian07/Dibs/simon/claims"
	"github.com/KarthikSubramanian07/Dibs/simon/core"
	"github.com/KarthikSubramanian07/Dibs/simon/cost"
	"github.com/KarthikSubramanian07/Dibs/simon/events"
	"github.com/KarthikSubramanian07/Dibs/simon/internal/clock"
	"github.com/KarthikSubramanian07/Dibs/simon/internal/testrepo"
	"github.com/KarthikSubramanian07/Dibs/simon/receipt"
)

const (
	alpha = "lib.toy#fn:alpha"
	beta  = "lib.toy#fn:beta"
	gamma = "lib.toy#fn:gamma"
	lease = 2 * time.Minute
)

// rig is a gate over a real temporary repository, with the fake core.
type rig struct {
	t      *testing.T
	repo   *testrepo.Repo
	clock  *clock.Manual
	table  *claims.Table
	ledger *receipt.Ledger
	log    *events.Log
	meter  *cost.Meter
	gate   *Gate
	cursor uint64
}

func newRig(t *testing.T, files map[string]string, adjust func(*Config)) *rig {
	t.Helper()
	repo := testrepo.New(t, files)
	clk := clock.NewManual()
	signer, err := receipt.NewSigner(bytes.Repeat([]byte{7}, 32))
	if err != nil {
		t.Fatal(err)
	}
	r := &rig{
		t: t, repo: repo, clock: clk,
		table:  claims.New(lease, clk.Now, nil),
		ledger: receipt.NewMemoryLedger(signer),
		log:    events.NewMemory(1024, clk.Now),
		meter:  cost.NewMeter(),
	}
	cfg := Config{
		Repo: repo.Dir, Trunk: "main", Check: testrepo.Check, CheckTimeout: time.Minute,
		Scratch: filepath.Join(t.TempDir(), "scratch"), Now: clk.Now,
	}
	if adjust != nil {
		adjust(&cfg)
	}
	r.gate, err = New(context.Background(), cfg, core.NewFake(core.GitSource{Repo: repo.Dir}), r.table, r.ledger, r.log, r.meter)
	if err != nil {
		t.Fatal(err)
	}
	return r
}

func (r *rig) claim(agent string, ids ...string) {
	r.t.Helper()
	if res := r.table.Request(agent, ids, "intent of "+agent, false); res.Outcome != claims.Granted {
		r.t.Fatalf("%s could not claim %v: %+v", agent, ids, res.Blockers)
	}
}

func (r *rig) land(agent, commit string) (*Landed, error) {
	r.t.Helper()
	return r.gate.Land(context.Background(), Request{Agent: agent, Commit: commit})
}

func (r *rig) mustLand(agent, commit string) *Landed {
	r.t.Helper()
	landed, err := r.land(agent, commit)
	if err != nil {
		var rej *Rejection
		if errors.As(err, &rej) {
			r.t.Fatalf("landing rejected: %s: %+v", rej.Reason, *rej)
		}
		r.t.Fatalf("landing failed: %v", err)
	}
	return landed
}

func (r *rig) mustReject(agent, commit, reason string) *Rejection {
	r.t.Helper()
	before := r.repo.Trunk()
	_, err := r.land(agent, commit)
	var rej *Rejection
	if !errors.As(err, &rej) {
		r.t.Fatalf("landing: %v, want a rejection with reason %s", err, reason)
	}
	if rej.Reason != reason {
		r.t.Fatalf("rejected with %s, want %s: %+v", rej.Reason, reason, rej)
	}
	if after := r.repo.Trunk(); after != before {
		r.t.Fatalf("a rejected landing moved the trunk from %s to %s", before, after)
	}
	return rej
}

// newEvents returns the types of the events since the last call.
func (r *rig) newEvents() []string {
	r.t.Helper()
	recs, err := r.log.Since(r.cursor, 1000)
	if err != nil {
		r.t.Fatal(err)
	}
	var types []string
	for _, rec := range recs {
		var ev events.Event
		if err := json.Unmarshal(rec.JSON, &ev); err != nil {
			r.t.Fatal(err)
		}
		types = append(types, ev.Type)
		r.cursor = rec.Seq
	}
	return types
}

func (r *rig) scratchIsEmpty() bool {
	entries, err := os.ReadDir(r.gate.cfg.Scratch)
	return err == nil && len(entries) == 0
}

func TestLandHappyPath(t *testing.T) {
	r := newRig(t, nil, nil)
	ann := r.repo.Worktree("ann")
	r.claim("ann", alpha)
	ann.Edit("lib.toy", "return 1", "return 2")
	commit := ann.Commit("alpha returns 2")
	before := r.repo.Trunk()
	r.meter.Report("ann", receipt.Cost{Model: "model-a", InputTokens: 1200, OutputTokens: 80, MicroUSD: 4100, WallMS: 9000})
	r.newEvents()

	landed := r.mustLand("ann", commit)
	rec := landed.Receipt
	after := r.repo.Trunk()

	// The trunk moved to a merge of the old trunk and the commit.
	if after == before || rec.TrunkBefore != before || rec.TrunkAfter != after {
		t.Fatalf("trunk %s -> %s, receipt says %s -> %s", before, after, rec.TrunkBefore, rec.TrunkAfter)
	}
	if parents := r.repo.Git("rev-list", "--parents", "-n", "1", after); parents != after+" "+before+" "+commit {
		t.Fatalf("trunk commit parents = %s", parents)
	}
	if got := r.repo.Show(after, "lib.toy"); !strings.Contains(got, "return 2") {
		t.Fatalf("the trunk does not have the edit:\n%s", got)
	}
	if subject := r.repo.Git("log", "-1", "--format=%s%n%an", after); subject != "Land ann: intent of ann\nsimon" {
		t.Fatalf("trunk commit = %q", subject)
	}

	// The receipt.
	want := receipt.Receipt{
		V: 1, Seq: 1, Prev: receipt.ZeroHash, TS: "2026-12-10T08:00:00Z",
		Agent: "ann", Intent: "intent of ann", TrunkBefore: before, TrunkAfter: after,
		Entities: []receipt.EntityChange{{ID: alpha, Change: "body"}},
		Check: receipt.Check{Cmd: testrepo.Check, Passed: true, DurationMS: 0,
			LogHash: receipt.HashString(receipt.Sum([]byte(testrepo.CheckLog)))},
		Cost:  receipt.Cost{Model: "model-a", InputTokens: 1200, OutputTokens: 80, MicroUSD: 4100, WallMS: 9000},
		KeyID: rec.KeyID, Hash: rec.Hash, Sig: rec.Sig,
	}
	if !reflect.DeepEqual(rec, want) {
		t.Fatalf("receipt\n got %+v\nwant %+v", rec, want)
	}
	if _, err := receipt.VerifyChain(r.ledger.Raw(0), r.ledger.Signer().PublicKey()); err != nil {
		t.Fatalf("ledger does not verify: %v", err)
	}

	// Claims are released, events are in protocol order, nothing is left
	// in the scratch directory.
	if !reflect.DeepEqual(landed.Released, []string{alpha}) || len(r.table.Snapshot()) != 0 {
		t.Fatalf("released %v, table %v", landed.Released, r.table.Snapshot())
	}
	if got, want := r.newEvents(), []string{events.LandSubmitted, events.LandLanded, events.ReceiptIssued}; !reflect.DeepEqual(got, want) {
		t.Fatalf("events = %v, want %v", got, want)
	}
	if !r.scratchIsEmpty() {
		t.Fatal("the scratch worktree was not removed")
	}
	if worktrees := r.repo.Git("worktree", "list"); strings.Contains(worktrees, "land-") {
		t.Fatalf("a scratch worktree is still registered:\n%s", worktrees)
	}
}

func TestLandRejectsUnclaimed(t *testing.T) {
	r := newRig(t, nil, nil)
	ann := r.repo.Worktree("ann")
	r.claim("ann", alpha)
	r.claim("bob", gamma)
	ann.Edit("lib.toy", "return 1", "return 2")
	ann.Edit("lib.toy", "return alpha()", "return alpha() + 1")
	ann.Edit("lib.toy", "return beta()", "return beta() + 1")
	ann.Edit("lib.toy", "# lib", "# library")
	commit := ann.Commit("touch everything")
	r.newEvents()

	rej := r.mustReject("ann", commit, Unclaimed)
	want := []Contested{
		{ID: "lib.toy#file:*", Change: "body"},
		{ID: beta, Change: "body"},
		{ID: gamma, Change: "body", Holder: "bob", Intent: "intent of bob"},
	}
	if !reflect.DeepEqual(rej.Entities, want) {
		t.Fatalf("contested = %+v\n    want %+v", rej.Entities, want)
	}
	if got, want := r.newEvents(), []string{events.LandSubmitted, events.LandRejected}; !reflect.DeepEqual(got, want) {
		t.Fatalf("events = %v, want %v", got, want)
	}
	// A rejection leaves the claims alone.
	if c, ok := r.table.Covering(alpha); !ok || c.Agent != "ann" {
		t.Fatal("ann lost its claim")
	}

	// A claim on the whole file covers everything in it.
	if _, err := r.table.ReleaseAll("bob"); err != nil {
		t.Fatal(err)
	}
	r.claim("ann", "lib.toy#file:*")
	landed := r.mustLand("ann", commit)
	if landed.Receipt.RejectedBefore != 1 || len(landed.Receipt.Entities) != 4 {
		t.Fatalf("receipt = %+v", landed.Receipt)
	}
}

func TestLandRejectsStale(t *testing.T) {
	r := newRig(t, nil, nil)
	ann, bob := r.repo.Worktree("ann"), r.repo.Worktree("bob")

	// ann changes alpha and lands.
	r.claim("ann", alpha)
	ann.Edit("lib.toy", "return 1", "return 2")
	r.mustLand("ann", ann.Commit("alpha returns 2"))

	// bob calls dibs on alpha afterwards but edits the old text.
	r.claim("bob", alpha, beta)
	bob.Edit("lib.toy", "return 1", "return 3")
	bob.Edit("lib.toy", "return alpha()", "return alpha() * 2")
	rej := r.mustReject("bob", bob.Commit("alpha returns 3"), Stale)
	if want := []Contested{{ID: alpha, Change: "body"}}; !reflect.DeepEqual(rej.Entities, want) {
		t.Fatalf("stale entities = %+v, want %+v", rej.Entities, want)
	}

	// bob starts again from the trunk, redoes the edit and lands.
	bob.Reset()
	bob.Edit("lib.toy", "return 2", "return 3")
	landed := r.mustLand("bob", bob.Commit("alpha returns 3"))
	if landed.Receipt.RejectedBefore != 1 || landed.Receipt.Seq != 2 {
		t.Fatalf("receipt = %+v", landed.Receipt)
	}
	if got := r.repo.Show("main", "lib.toy"); !strings.Contains(got, "return 3") {
		t.Fatalf("trunk:\n%s", got)
	}
}

// TestDisjointEditsLandWithoutSync is the point of the protocol: two agents
// that hold different entities of one file both land, each from the old
// trunk, with no sync in between.
func TestDisjointEditsLandWithoutSync(t *testing.T) {
	r := newRig(t, nil, nil)
	ann, bob := r.repo.Worktree("ann"), r.repo.Worktree("bob")
	r.claim("ann", alpha)
	r.claim("bob", gamma)
	ann.Edit("lib.toy", "return 1", "return 10")
	bob.Edit("lib.toy", "return beta()", "return beta() + 30")

	r.mustLand("ann", ann.Commit("alpha"))
	landed := r.mustLand("bob", bob.Commit("gamma"))

	got := r.repo.Show("main", "lib.toy")
	if !strings.Contains(got, "return 10") || !strings.Contains(got, "return beta() + 30") {
		t.Fatalf("the trunk lost an edit:\n%s", got)
	}
	if landed.Receipt.Prev != r.ledger.After(0)[0].Hash {
		t.Fatal("the second receipt does not link to the first")
	}
}

func TestLandRejectsFailedCheck(t *testing.T) {
	r := newRig(t, nil, nil)
	ann := r.repo.Worktree("ann")
	r.claim("ann", alpha)
	ann.Edit("lib.toy", "return 1", "return BROKEN")
	r.newEvents()

	rej := r.mustReject("ann", ann.Commit("break it"), CheckFailed)
	if rej.TimedOut || !strings.Contains(rej.LogTail, "found broken code") || !strings.Contains(rej.LogTail, "lib.toy:3:") {
		t.Fatalf("rejection = %+v", rej)
	}
	if got, want := r.newEvents(), []string{events.LandSubmitted, events.LandRejected}; !reflect.DeepEqual(got, want) {
		t.Fatalf("events = %v, want %v", got, want)
	}
	if !r.scratchIsEmpty() || len(r.ledger.After(0)) != 0 {
		t.Fatal("a failed check left a worktree or a receipt behind")
	}

	// The agent still has its dibs, fixes the code and lands.
	ann.Edit("lib.toy", "return BROKEN", "return 5")
	landed := r.mustLand("ann", ann.Commit("fix it"))
	if landed.Receipt.RejectedBefore != 1 {
		t.Fatalf("rejected_before = %d, want 1", landed.Receipt.RejectedBefore)
	}
}

func TestCheckTimeout(t *testing.T) {
	r := newRig(t, nil, func(cfg *Config) {
		// The sleep runs in a child of the shell. A timeout has to stop
		// the whole group, or the landing would hang for a minute.
		cfg.Check = "echo started; (sleep 60; echo late) & wait"
		cfg.CheckTimeout = 300 * time.Millisecond
	})
	ann := r.repo.Worktree("ann")
	r.claim("ann", alpha)
	ann.Edit("lib.toy", "return 1", "return 2")

	start := time.Now()
	rej := r.mustReject("ann", ann.Commit("slow"), CheckFailed)
	if !rej.TimedOut || !strings.Contains(rej.LogTail, "started") || strings.Contains(rej.LogTail, "late") {
		t.Fatalf("rejection = %+v", rej)
	}
	if elapsed := time.Since(start); elapsed > 20*time.Second {
		t.Fatalf("the timeout took %s to take effect", elapsed)
	}
}

// TestCheckThatLeavesAProcessBehind runs checks that exit while a background
// process of theirs still has the log open. The log may be incomplete, so the
// landing is rejected, with the reason, and the process does not outlive it.
func TestCheckThatLeavesAProcessBehind(t *testing.T) {
	for _, c := range []struct {
		name, exit string
		detail     string
	}{
		{"exit 0", "exit 0", "the check exited but left a background process running that holds its output open"},
		{"exit 1", "exit 1", ""},
	} {
		t.Run(c.name, func(t *testing.T) {
			t.Parallel()
			pidFile := filepath.Join(t.TempDir(), "pid")
			res, err := runCheck(context.Background(), t.TempDir(), "echo started; sleep 60 & echo $! > "+pidFile+"; "+c.exit, time.Minute, 1000)
			if err != nil {
				t.Fatal(err)
			}
			if res.passed || res.timedOut || res.detail != c.detail || res.tail != "started\n" {
				t.Errorf("result = %+v", res)
			}
			text, err := os.ReadFile(pidFile)
			if err != nil {
				t.Fatal(err)
			}
			pid, err := strconv.Atoi(strings.TrimSpace(string(text)))
			if err != nil {
				t.Fatal(err)
			}
			for deadline := time.Now().Add(5 * time.Second); running(pid); time.Sleep(5 * time.Millisecond) {
				if time.Now().After(deadline) {
					t.Fatal("the background process is still running")
				}
			}
		})
	}
}

// running says whether a process exists and is not a zombie that its new
// parent has yet to collect.
func running(pid int) bool {
	out, err := exec.Command("ps", "-o", "stat=", "-p", strconv.Itoa(pid)).Output()
	return err == nil && !strings.HasPrefix(strings.TrimSpace(string(out)), "Z")
}

func TestLogTailIsBounded(t *testing.T) {
	r := newRig(t, nil, func(cfg *Config) {
		cfg.Check = `i=0; while [ $i -lt 300 ]; do echo "line $i of the log"; i=$((i+1)); done; exit 3`
		cfg.LogTail = 200
	})
	ann := r.repo.Worktree("ann")
	r.claim("ann", alpha)
	ann.Edit("lib.toy", "return 1", "return 2")
	rej := r.mustReject("ann", ann.Commit("noisy"), CheckFailed)
	if len(rej.LogTail) > 200 || !strings.HasSuffix(rej.LogTail, "line 299 of the log\n") || !strings.HasPrefix(rej.LogTail, "line ") {
		t.Fatalf("log tail (%d bytes) = %q", len(rej.LogTail), rej.LogTail)
	}
}

// addAtEnd makes two agents each add a new function at the end of the same
// file. Their footprints are disjoint, so the protocol lets both through,
// but a line merge sees two different insertions at one place.
func addAtEnd(t *testing.T, r *rig, one, two string) (first, second string) {
	t.Helper()
	a, b := r.repo.Worktree(one), r.repo.Worktree(two)
	r.claim(one, "lib.toy#fn:delta")
	r.claim(two, "lib.toy#fn:epsilon")
	a.Write("lib.toy", a.Read("lib.toy")+"func delta() {\n  return 4\n}\n")
	b.Write("lib.toy", b.Read("lib.toy")+"func epsilon() {\n  return 5\n}\n")
	return a.Commit("add delta"), b.Commit("add epsilon")
}

func TestLineMergeConflictIsRejected(t *testing.T) {
	r := newRig(t, nil, nil)
	first, second := addAtEnd(t, r, "ann", "bob")
	r.mustLand("ann", first)
	rej := r.mustReject("bob", second, MergeConflict)
	if !reflect.DeepEqual(rej.Files, []string{"lib.toy"}) {
		t.Fatalf("conflicted files = %v", rej.Files)
	}
	if !r.scratchIsEmpty() {
		t.Fatal("a conflicted merge left its worktree behind")
	}
}

// Git quotes a name that is not plain ASCII unless it is asked not to.
func TestConflictNamesAFileAsItIs(t *testing.T) {
	r := newRig(t, map[string]string{"é.toy": testrepo.Lib}, nil)
	ann, bob := r.repo.Worktree("ann"), r.repo.Worktree("bob")
	r.claim("ann", "é.toy#fn:delta")
	r.claim("bob", "é.toy#fn:epsilon")
	ann.Write("é.toy", testrepo.Lib+"func delta() {\n  return 4\n}\n")
	bob.Write("é.toy", testrepo.Lib+"func epsilon() {\n  return 5\n}\n")
	first, second := ann.Commit("add delta"), bob.Commit("add epsilon")
	r.mustLand("ann", first)
	rej := r.mustReject("bob", second, MergeConflict)
	if !reflect.DeepEqual(rej.Files, []string{"é.toy"}) {
		t.Fatalf("conflicted files = %q", rej.Files)
	}
}

// TestMergeDriverIsUsed registers a stand-in merge driver and checks that
// the gate's merge goes through it. The stand-in handles the one case of
// this test, two sides that both append to a file: it adds to ours what
// theirs has after the end of the base. It shows the wiring, not the quality
// of the real entity merge.
func TestMergeDriverIsUsed(t *testing.T) {
	marker := filepath.Join(t.TempDir(), "driver-ran")
	driver := "sh -c 'echo \"$4\" >> " + marker + "; tail -c +$(($(wc -c < \"$1\") + 1)) \"$3\" >> \"$2\"' driver %O %A %B %P"
	r := newRig(t, nil, func(cfg *Config) { cfg.MergeDriver = driver })

	if got := r.repo.Git("config", "merge.dibs.driver"); got != driver {
		t.Fatalf("merge.dibs.driver = %q", got)
	}
	attributes, err := os.ReadFile(filepath.Join(r.repo.Dir, ".git", "info", "attributes"))
	if err != nil || !strings.Contains(string(attributes), "* merge=dibs\n") {
		t.Fatalf("info/attributes = %q, %v", attributes, err)
	}

	first, second := addAtEnd(t, r, "ann", "bob")
	r.mustLand("ann", first)
	r.mustLand("bob", second)
	want := testrepo.Lib + "func delta() {\n  return 4\n}\nfunc epsilon() {\n  return 5\n}\n"
	if got := r.repo.Show("main", "lib.toy"); got != want {
		t.Fatalf("the merged file:\n%s", got)
	}
	ran, _ := os.ReadFile(marker)
	if strings.TrimSpace(string(ran)) != "lib.toy" {
		t.Fatalf("driver calls = %q, want one call for lib.toy", ran)
	}

	// Setting up a second gate on the same repository does not repeat the
	// attributes rule.
	if err := r.gate.registerMergeDriver(context.Background()); err != nil {
		t.Fatal(err)
	}
	attributes, _ = os.ReadFile(filepath.Join(r.repo.Dir, ".git", "info", "attributes"))
	if strings.Count(string(attributes), "merge=dibs") != 1 {
		t.Fatalf("info/attributes = %q", attributes)
	}
}

// A merge driver can end without a conflict and still be wrong. The gate
// compares what the merge did to the trunk with what the commit did to its
// base, and turns the landing down if they differ.
func TestAMergeThatChangesOtherEntitiesIsRejected(t *testing.T) {
	for name, c := range map[string]struct {
		driver string
		want   []Contested
	}{
		// Leaves the trunk's file as it is: the agent's change is gone.
		"the driver drops the change": {"true %A", []Contested{{ID: gamma, Change: "body"}}},
		// Takes the agent's file whole: alpha goes back to its old text.
		"the driver reverts the trunk": {"cp %B %A", []Contested{{ID: alpha, Change: "body"}}},
	} {
		t.Run(name, func(t *testing.T) {
			r := newRig(t, nil, func(cfg *Config) { cfg.MergeDriver = c.driver })
			ann, bob := r.repo.Worktree("ann"), r.repo.Worktree("bob")
			r.claim("ann", alpha)
			r.claim("bob", gamma)
			ann.Edit("lib.toy", "return 1", "return 10")
			bob.Edit("lib.toy", "return beta()", "return beta() + 30")
			r.mustLand("ann", ann.Commit("alpha"))

			rej := r.mustReject("bob", bob.Commit("gamma"), MergeConflict)
			if !reflect.DeepEqual(rej.Entities, c.want) || rej.Detail == "" || len(rej.Files) != 0 {
				t.Fatalf("rejection: %+v", rej)
			}
			if len(r.ledger.After(0)) != 1 || !r.scratchIsEmpty() {
				t.Fatal("the rejected landing left a receipt or a worktree behind")
			}
			// bob still holds gamma and can land once the merge works.
			if _, covered := r.table.Covering(gamma); !covered {
				t.Fatal("the rejection took bob's claim away")
			}
		})
	}
}

func TestRequestsThatAreNotLandings(t *testing.T) {
	r := newRig(t, nil, nil)
	ann := r.repo.Worktree("ann")
	r.claim("ann", alpha)
	r.newEvents()

	for _, commit := range []string{"", "no-such-branch", "--help", strings.Repeat("0", 40)} {
		if _, err := r.land("ann", commit); !errors.Is(err, ErrBadCommit) {
			t.Errorf("landing %q: %v, want ErrBadCommit", commit, err)
		}
	}
	if _, err := r.land("ann", r.repo.Trunk()); !errors.Is(err, ErrNothingToLand) {
		t.Errorf("landing the trunk itself: %v, want ErrNothingToLand", err)
	}
	if _, err := r.land("ann", ann.Commit("empty")); !errors.Is(err, ErrNothingToLand) {
		t.Errorf("landing an empty commit: %v, want ErrNothingToLand", err)
	}
	orphan := r.repo.Git("commit-tree", "-m", "unrelated", r.repo.Git("rev-parse", "main^{tree}"))
	if _, err := r.land("ann", orphan); !errors.Is(err, ErrBadCommit) {
		t.Errorf("landing a commit without shared history: %v, want ErrBadCommit", err)
	}

	// None of these is a rejection: no events, no count, claims intact.
	if got := r.newEvents(); len(got) != 0 {
		t.Errorf("events = %v, want none", got)
	}
	if bill := r.meter.Bill("ann"); bill.RejectedBefore != 0 {
		t.Errorf("rejections counted = %d, want 0", bill.RejectedBefore)
	}
	if c, ok := r.table.Covering(alpha); !ok || c.Agent != "ann" {
		t.Error("ann lost its claim")
	}
	// The claim is no longer pinned.
	if _, err := r.table.Release("ann", []string{alpha}); err != nil {
		t.Errorf("release after failed requests: %v", err)
	}
}

func TestKeepLeavesClaims(t *testing.T) {
	r := newRig(t, nil, nil)
	ann := r.repo.Worktree("ann")
	r.claim("ann", alpha, beta)
	ann.Edit("lib.toy", "return 1", "return 2")
	landed, err := r.gate.Land(context.Background(), Request{Agent: "ann", Commit: ann.Commit("keep going"), Keep: true})
	if err != nil {
		t.Fatal(err)
	}
	if len(landed.Released) != 0 || len(r.table.Held("ann")) != 2 {
		t.Fatalf("released %v, still held %v", landed.Released, r.table.Held("ann"))
	}
	// The lease runs again once the landing is over.
	r.clock.Advance(lease)
	if len(r.table.Held("ann")) != 0 {
		t.Fatal("kept claims should still expire")
	}
}

// TestClaimsArePinnedDuringALanding holds a landing inside its check and
// shows that the agent's claims neither expire nor can be released until
// the trunk has moved.
func TestClaimsArePinnedDuringALanding(t *testing.T) {
	dir := t.TempDir()
	started, proceed := filepath.Join(dir, "started"), filepath.Join(dir, "proceed")
	r := newRig(t, nil, func(cfg *Config) {
		cfg.Check = "touch " + started + "; while [ ! -e " + proceed + " ]; do sleep 0.01; done"
	})
	var hookTrunk string
	var heldAtHook []claims.Claim
	r.gate.AfterAdvance = func(_ context.Context, trunk string) {
		hookTrunk = trunk
		heldAtHook = r.table.Held("ann")
	}
	ann := r.repo.Worktree("ann")
	r.claim("ann", alpha)
	ann.Edit("lib.toy", "return 1", "return 2")
	commit := ann.Commit("slow check")

	done := make(chan error, 1)
	go func() {
		_, err := r.land("ann", commit)
		done <- err
	}()
	waitForFile(t, started)

	r.clock.Advance(10 * lease)
	r.table.Sweep()
	if c, ok := r.table.Covering(alpha); !ok || c.Agent != "ann" {
		t.Fatal("the claim ran out in the middle of the landing")
	}
	if res := r.table.Request("bob", []string{alpha}, "", false); res.Outcome != claims.Denied {
		t.Fatal("bob got an entity that is being landed")
	}
	if _, err := r.table.Release("ann", []string{alpha}); !errors.Is(err, claims.ErrLanding) {
		t.Fatalf("release during the landing: %v", err)
	}

	if err := os.WriteFile(proceed, nil, 0o644); err != nil {
		t.Fatal(err)
	}
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	// The hook ran after the trunk moved and before the claims went.
	if hookTrunk != r.repo.Trunk() || len(heldAtHook) != 1 {
		t.Fatalf("hook saw trunk %s and claims %v", hookTrunk, heldAtHook)
	}
	if len(r.table.Snapshot()) != 0 {
		t.Fatal("claims were not released after the landing")
	}
}

// TestTwoLandingsInLineFromOneAgent queues a second landing behind the first.
// The first has landed and has its receipt, so it must say so, even though
// the second still needs the claims.
func TestTwoLandingsInLineFromOneAgent(t *testing.T) {
	dir := t.TempDir()
	started, proceed := filepath.Join(dir, "started"), filepath.Join(dir, "proceed")
	r := newRig(t, nil, func(cfg *Config) {
		cfg.Check = "touch " + started + "; while [ ! -e " + proceed + " ]; do sleep 0.01; done"
	})
	ann := r.repo.Worktree("ann")
	r.claim("ann", alpha, beta)
	ann.Edit("lib.toy", "return 1", "return 10")
	first := ann.Commit("change alpha")
	ann.Edit("lib.toy", "return alpha()", "return alpha() + 1")
	second := ann.Commit("change beta")

	type answer struct {
		landed *Landed
		err    error
	}
	land := func(commit string) chan answer {
		ch := make(chan answer, 1)
		go func() {
			landed, err := r.land("ann", commit)
			ch <- answer{landed, err}
		}()
		return ch
	}
	one := land(first)
	waitForFile(t, started)
	two := land(second)
	for inLine := 0; inLine == 0; time.Sleep(time.Millisecond) {
		r.gate.turn.mu.Lock()
		inLine = len(r.gate.turn.waiting)
		r.gate.turn.mu.Unlock()
	}
	if err := os.WriteFile(proceed, nil, 0o644); err != nil {
		t.Fatal(err)
	}

	got := <-one
	if got.err != nil || got.landed.Receipt.Seq != 1 || len(got.landed.Released) != 0 {
		t.Fatalf("first landing: %+v, %v", got.landed, got.err)
	}
	got = <-two
	if got.err != nil || got.landed.Receipt.Seq != 2 || len(got.landed.Released) != 2 {
		t.Fatalf("second landing: %+v, %v", got.landed, got.err)
	}
	if held := r.table.Snapshot(); len(held) != 0 {
		t.Fatalf("still held after the last landing: %v", held)
	}
}

func waitForFile(t *testing.T, path string) {
	t.Helper()
	deadline := time.Now().Add(20 * time.Second)
	for time.Now().Before(deadline) {
		if _, err := os.Stat(path); err == nil {
			return
		}
		time.Sleep(5 * time.Millisecond)
	}
	t.Fatalf("%s never appeared", path)
}

// TestOneLandingAtATime sends landings from several agents at once. The
// check fails if two of them ever overlap.
func TestOneLandingAtATime(t *testing.T) {
	files := map[string]string{}
	const agents = 5
	names := []string{"ann", "bob", "cy", "dee", "eve"}
	for _, name := range names {
		files[name+".toy"] = "func " + name + "() {\n  return 0\n}\n"
	}
	lock := filepath.Join(t.TempDir(), "lock")
	r := newRig(t, files, func(cfg *Config) {
		cfg.Check = "mkdir " + lock + " || { echo two landings at once; exit 1; }; sleep 0.05; rmdir " + lock
	})

	commits := make([]string, agents)
	for i, name := range names {
		wt := r.repo.Worktree(name)
		r.claim(name, name+".toy#fn:"+name)
		wt.Edit(name+".toy", "return 0", "return 1")
		commits[i] = wt.Commit("edit " + name)
	}
	var wg sync.WaitGroup
	errs := make([]error, agents)
	for i, name := range names {
		wg.Add(1)
		go func() {
			defer wg.Done()
			_, errs[i] = r.land(name, commits[i])
		}()
	}
	wg.Wait()
	for i, err := range errs {
		if err != nil {
			t.Fatalf("%s: %v", names[i], err)
		}
	}

	recs, err := receipt.VerifyChain(r.ledger.Raw(0), r.ledger.Signer().PublicKey())
	if err != nil || len(recs) != agents {
		t.Fatalf("ledger: %d receipts, %v", len(recs), err)
	}
	// The receipts are the first-parent history of the trunk, in order.
	history := strings.Fields(r.repo.Git("rev-list", "--first-parent", "--reverse", "main"))
	if len(history) != agents+1 {
		t.Fatalf("trunk has %d commits, want %d", len(history), agents+1)
	}
	for i, rec := range recs {
		if rec.TrunkBefore != history[i] || rec.TrunkAfter != history[i+1] {
			t.Fatalf("receipt %d does not match the trunk history", rec.Seq)
		}
	}
	for _, name := range names {
		if got := r.repo.Show("main", name+".toy"); !strings.Contains(got, "return 1") {
			t.Fatalf("%s.toy did not land", name)
		}
	}
}

func TestTurnstileKeepsArrivalOrder(t *testing.T) {
	var turn turnstile
	ctx := context.Background()
	if err := turn.enter(ctx); err != nil {
		t.Fatal(err)
	}
	const n = 20
	order := make(chan int, n)
	var wg sync.WaitGroup
	for i := range n {
		wg.Add(1)
		go func() {
			defer wg.Done()
			if err := turn.enter(ctx); err != nil {
				t.Error(err)
				return
			}
			order <- i
			turn.leave()
		}()
		// Wait until this goroutine is in line before starting the next.
		for {
			turn.mu.Lock()
			queued := len(turn.waiting)
			turn.mu.Unlock()
			if queued == i+1 {
				break
			}
			time.Sleep(time.Millisecond)
		}
	}

	// One that gives up while waiting does not hold up the rest.
	cancelled, cancel := context.WithCancel(ctx)
	gaveUp := make(chan error, 1)
	go func() { gaveUp <- turn.enter(cancelled) }()
	for {
		turn.mu.Lock()
		queued := len(turn.waiting)
		turn.mu.Unlock()
		if queued == n+1 {
			break
		}
		time.Sleep(time.Millisecond)
	}
	cancel()
	if err := <-gaveUp; !errors.Is(err, context.Canceled) {
		t.Fatalf("cancelled enter: %v", err)
	}

	turn.leave()
	wg.Wait()
	close(order)
	next := 0
	for got := range order {
		if got != next {
			t.Fatalf("turn %d went to arrival %d", next, got)
		}
		next++
	}
	if err := turn.enter(ctx); err != nil {
		t.Fatal(err)
	}
	turn.leave()
}

func TestTrunkMovedByAnotherHand(t *testing.T) {
	// The check itself moves the branch, standing in for a push that
	// bypasses simon while a landing is in flight.
	r := newRig(t, nil, func(cfg *Config) {
		cfg.Check = `git update-ref refs/heads/main "$(git commit-tree -p refs/heads/main -m intruder 'refs/heads/main^{tree}')"`
	})
	ann := r.repo.Worktree("ann")
	r.claim("ann", alpha)
	ann.Edit("lib.toy", "return 1", "return 2")
	t.Setenv("GIT_AUTHOR_NAME", "x")
	t.Setenv("GIT_AUTHOR_EMAIL", "x@localhost")
	t.Setenv("GIT_COMMITTER_NAME", "x")
	t.Setenv("GIT_COMMITTER_EMAIL", "x@localhost")

	if _, err := r.land("ann", ann.Commit("race")); !errors.Is(err, ErrTrunkMoved) {
		t.Fatalf("landing: %v, want ErrTrunkMoved", err)
	}
	if len(r.ledger.After(0)) != 0 {
		t.Fatal("a receipt was issued for a landing that did not happen")
	}
	if got := r.repo.Show("main", "lib.toy"); strings.Contains(got, "return 2") {
		t.Fatal("the commit landed although the trunk had moved")
	}
}

func TestKeepScratchReusesOneWorktree(t *testing.T) {
	files := map[string]string{"lib.toy": testrepo.Lib, ".gitignore": "build/\n"}
	r := newRig(t, files, func(cfg *Config) {
		cfg.KeepScratch = true
		// The check counts its runs in an ignored directory, fails if a
		// stray file from the run before is still there, and leaves one.
		cfg.Check = `test ! -e stray || { echo stray file survived; exit 1; }; mkdir -p build; echo run >> build/runs; touch stray; grep -q BROKEN lib.toy && exit 1; exit 0`
	})
	ann := r.repo.Worktree("ann")
	kept := filepath.Join(r.gate.cfg.Scratch, "kept")

	for i, edit := range [][2]string{{"return 1", "return 2"}, {"return 2", "return BROKEN"}, {"return BROKEN", "return 3"}} {
		r.claim("ann", alpha)
		ann.Edit("lib.toy", edit[0], edit[1])
		commit := ann.Commit("edit")
		if i == 1 {
			r.mustReject("ann", commit, CheckFailed)
			continue
		}
		r.mustLand("ann", commit)
	}
	runs, err := os.ReadFile(filepath.Join(kept, "build", "runs"))
	if err != nil || strings.Count(string(runs), "run") != 3 {
		t.Fatalf("build/runs = %q, %v: ignored files should survive between landings", runs, err)
	}
	if got := r.repo.Show("main", "lib.toy"); !strings.Contains(got, "return 3") {
		t.Fatalf("trunk:\n%s", got)
	}

	// A conflicted merge in the kept worktree does not poison the next one.
	first, second := addAtEnd(t, r, "dee", "eve")
	r.mustLand("dee", first)
	r.mustReject("eve", second, MergeConflict)
	cy := r.repo.Worktree("cy")
	r.claim("cy", gamma)
	cy.Edit("lib.toy", "return beta()", "return beta() + 1")
	r.mustLand("cy", cy.Commit("after the conflict"))
}

func TestNewChecksItsSetup(t *testing.T) {
	repo := testrepo.New(t, nil)
	clk := clock.NewManual()
	signer, _ := receipt.NewSigner(bytes.Repeat([]byte{7}, 32))
	build := func(cfg Config) error {
		cfg.Repo, cfg.Scratch, cfg.Now = repo.Dir, filepath.Join(t.TempDir(), "s"), clk.Now
		_, err := New(context.Background(), cfg, core.NewFake(core.GitSource{Repo: repo.Dir}),
			claims.New(lease, clk.Now, nil), receipt.NewMemoryLedger(signer), events.NewMemory(8, clk.Now), cost.NewMeter())
		return err
	}
	if err := build(Config{Trunk: "main"}); err == nil || !strings.Contains(err.Error(), "check") {
		t.Errorf("no check command: %v", err)
	}
	if err := build(Config{Trunk: "release", Check: "true"}); err == nil || !strings.Contains(err.Error(), "release") {
		t.Errorf("missing trunk branch: %v", err)
	}
	if err := build(Config{Trunk: "main", Check: "true"}); err != nil {
		t.Errorf("valid setup: %v", err)
	}
}

// --no-claims: an unclaimed change lands, and only the claims step is off.
func TestSkipClaimsLandsUnclaimedChanges(t *testing.T) {
	r := newRig(t, nil, func(c *Config) { c.SkipClaims = true })
	ann := r.repo.Worktree("ann")
	ann.Edit("lib.toy", "return 1", "return 100")
	landed := r.mustLand("ann", ann.Commit("no dibs"))
	if !landed.Receipt.Check.Passed || landed.CheckMS == nil {
		t.Fatalf("the check must still run: %+v", landed.Receipt.Check)
	}
	// The check still guards the trunk.
	ann.Edit("lib.toy", "return 100", "return BROKEN")
	r.mustReject("ann", ann.Commit("break it"), CheckFailed)
}

// --no-gate: claims are enforced, the check never runs, and the receipt
// says so instead of claiming a pass.
func TestSkipCheckLandsWithoutTheCheck(t *testing.T) {
	r := newRig(t, nil, func(c *Config) { c.SkipCheck = true; c.Check = "" })
	ann := r.repo.Worktree("ann")
	ann.Edit("lib.toy", "return 1", "return BROKEN")
	commit := ann.Commit("break it")
	r.mustReject("ann", commit, Unclaimed)
	r.claim("ann", alpha)
	landed := r.mustLand("ann", commit)
	c := landed.Receipt.Check
	if c.Passed || c.Cmd != "" || c.DurationMS != 0 || landed.CheckMS != nil {
		t.Fatalf("a skipped check must not look like a pass: %+v", c)
	}
	if _, err := receipt.Verify(r.ledger.Raw(0)[0], r.ledger.Signer().PublicKey()); err != nil {
		t.Fatalf("the receipt does not verify: %v", err)
	}
}
