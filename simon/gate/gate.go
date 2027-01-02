// Package pass is the landing gate of PROTOCOL section 5, named after the
// counter in a kitchen where every plate is checked before it leaves.
//
// One landing goes through at a time. The gate checks the commit against
// the agent's claims and against the trunk, merges it onto the trunk in a
// scratch worktree, runs the project's check on the merged tree and only
// then moves the trunk and signs a receipt.
package gate

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/KarthikSubramanian07/Dibs/simon/claims"
	"github.com/KarthikSubramanian07/Dibs/simon/core"
	"github.com/KarthikSubramanian07/Dibs/simon/cost"
	"github.com/KarthikSubramanian07/Dibs/simon/events"
	"github.com/KarthikSubramanian07/Dibs/simon/gitx"
	"github.com/KarthikSubramanian07/Dibs/simon/receipt"
)

// Reasons for rejecting a landing.
const (
	Unclaimed     = "unclaimed"
	Stale         = "stale"
	MergeConflict = "merge_conflict"
	CheckFailed   = "check_failed"
)

// Errors for requests that are not landings at all. They are not counted as
// rejections.
var (
	ErrBadCommit     = errors.New("the commit does not exist in the repository or shares no history with the trunk")
	ErrNothingToLand = errors.New("the commit changes nothing on the trunk")
	ErrTrunkMoved    = errors.New("the trunk was moved by something other than simon, try again")
)

// Config is how the gate is set up.
type Config struct {
	// Repo is the Git repository. Agents work in linked worktrees of it,
	// so their commits are in its object store.
	Repo string
	// Trunk is the name of the branch that is always green.
	Trunk string
	// Check is the shell command that the merged tree must pass.
	Check string
	// CheckTimeout bounds one run of the check.
	CheckTimeout time.Duration
	// Scratch is the directory for scratch worktrees.
	Scratch string
	// MergeDriver is the Git merge driver command line for the entity
	// merge, for example "/usr/local/bin/dibs merge-driver %O %A %B %P".
	// If it is empty, Git's own line merge is used.
	MergeDriver string
	// KeepScratch reuses one scratch worktree for every landing instead
	// of making a fresh one. Files that Git ignores survive between
	// landings, which lets an incremental build stay warm.
	KeepScratch bool
	// SkipClaims and SkipCheck are ablation switches for experiments that
	// measure what each half of Dibs adds. SkipClaims lands commits
	// without asking whether the agent holds dibs on what it changed.
	// SkipCheck lands commits without running the check: the receipt says
	// so with an empty command and passed set to false. Freshness and the
	// merge are judged either way.
	SkipClaims bool
	SkipCheck  bool
	// LogTail is how many bytes of the check log a rejection carries.
	LogTail int
	// Now is the clock.
	Now func() time.Time
}

// Request asks to land a commit.
type Request struct {
	Agent  string
	Commit string
	// Keep leaves the agent's claims in place after the landing.
	Keep bool
}

// Landed is a successful landing.
type Landed struct {
	Receipt  receipt.Receipt
	Released []string
	// Timings in milliseconds, as in Rejection.
	QueueWaitMS, GateMS int64
	// CheckMS is nil when the check was skipped.
	CheckMS *int64
}

// Contested is an entity that stopped a landing.
type Contested struct {
	ID     string `json:"id"`
	Change string `json:"change"`
	// Holder is the agent that holds the entity, if the reason is
	// "unclaimed" and somebody else has dibs on it.
	Holder string `json:"holder,omitempty"`
	Intent string `json:"intent,omitempty"`
}

// Rejection is a landing that the gate turned down. The trunk did not move.
type Rejection struct {
	Reason   string      `json:"reason"`
	Commit   string      `json:"commit"`
	Entities []Contested `json:"entities,omitempty"`
	// Files lists the conflicted paths of a merge conflict.
	Files []string `json:"files,omitempty"`
	// Detail says more about a merge that went wrong without a conflict, or
	// a check that failed without a failing exit status.
	Detail string `json:"detail,omitempty"`
	// LogTail is the end of the check log.
	LogTail  string `json:"log_tail,omitempty"`
	TimedOut bool   `json:"timed_out,omitempty"`
	// Timings of the landing, in milliseconds. QueueWaitMS is the time
	// spent waiting for the turn, GateMS the time from the turn to the
	// verdict, and CheckMS the run of the check, when it ran.
	QueueWaitMS int64  `json:"queue_wait_ms"`
	GateMS      int64  `json:"gate_ms"`
	CheckMS     *int64 `json:"check_ms,omitempty"`
}

func (r *Rejection) Error() string {
	switch r.Reason {
	case Unclaimed:
		return fmt.Sprintf("the commit changes %d entities the agent has no dibs on", len(r.Entities))
	case Stale:
		return fmt.Sprintf("%d entities changed on the trunk since the commit's base, run dibs sync and redo the edit", len(r.Entities))
	case MergeConflict:
		if r.Detail != "" {
			return r.Detail
		}
		return "the commit does not merge cleanly onto the trunk"
	case CheckFailed:
		if r.TimedOut {
			return "the check ran out of time on the merged tree"
		}
		if r.Detail != "" {
			return r.Detail
		}
		return "the check failed on the merged tree"
	}
	return "landing rejected: " + r.Reason
}

// Gate is the gate.
type Gate struct {
	cfg    Config
	git    gitx.Repo
	core   core.Core
	claims *claims.Table
	ledger *receipt.Ledger
	events *events.Log
	meter  *cost.Meter

	// AfterAdvance, if set, is called after the trunk has moved and the
	// receipt is issued, and before the agent's claims are released. The
	// coordinator rebuilds the entity index here, so the next holder of
	// those entities is told about the new trunk.
	AfterAdvance func(ctx context.Context, trunk string)

	turn turnstile
	runs atomic.Uint64

	// advancing is the commit the gate is about to move the trunk to, set
	// just before it does. A coordinator that notices the trunk moved can
	// tell its own landing (AfterAdvance follows) from a move by someone
	// else.
	advancingMu sync.Mutex
	advancing   string
}

// Advancing is the commit the gate last moved, or is moving, the trunk to.
func (g *Gate) Advancing() string {
	g.advancingMu.Lock()
	defer g.advancingMu.Unlock()
	return g.advancing
}

// New sets up the gate: it checks the repository and the trunk branch,
// clears scratch worktrees left by an earlier run and registers the merge
// driver.
func New(ctx context.Context, cfg Config, c core.Core, table *claims.Table, ledger *receipt.Ledger, log *events.Log, meter *cost.Meter) (*Gate, error) {
	if cfg.Check == "" && !cfg.SkipCheck {
		return nil, errors.New("no check command: nothing lands without a check (use \"true\" to accept everything)")
	}
	if cfg.CheckTimeout <= 0 {
		cfg.CheckTimeout = 10 * time.Minute
	}
	if cfg.LogTail <= 0 {
		cfg.LogTail = 8 << 10
	}
	if cfg.Now == nil {
		cfg.Now = time.Now
	}
	g := &Gate{cfg: cfg, git: gitx.Repo{Dir: cfg.Repo}, core: c, claims: table, ledger: ledger, events: log, meter: meter}
	if _, err := g.Trunk(ctx); err != nil {
		return nil, err
	}
	if err := os.MkdirAll(cfg.Scratch, 0o755); err != nil {
		return nil, err
	}
	if err := g.clearScratch(ctx); err != nil {
		return nil, err
	}
	if cfg.MergeDriver != "" {
		if err := g.registerMergeDriver(ctx); err != nil {
			return nil, err
		}
	}
	return g, nil
}

// Trunk returns the commit the trunk branch points at.
func (g *Gate) Trunk(ctx context.Context) (string, error) {
	id, ok, err := g.git.Resolve(ctx, "refs/heads/"+g.cfg.Trunk)
	if err != nil {
		return "", err
	}
	if !ok {
		return "", fmt.Errorf("repository %s has no branch %q", g.cfg.Repo, g.cfg.Trunk)
	}
	return id, nil
}

// registerMergeDriver makes Git use the entity merge for every path: the
// driver goes into the repository configuration and a catch-all rule into
// info/attributes. Both are shared by all worktrees of the repository, so
// an agent's own merges (dibs sync) get the entity merge as well.
func (g *Gate) registerMergeDriver(ctx context.Context) error {
	if _, err := g.git.Run(ctx, "config", "merge.dibs.name", "Dibs entity merge"); err != nil {
		return err
	}
	if _, err := g.git.Run(ctx, "config", "merge.dibs.driver", g.cfg.MergeDriver); err != nil {
		return err
	}
	common, err := g.git.Run(ctx, "rev-parse", "--git-common-dir")
	if err != nil {
		return err
	}
	if !filepath.IsAbs(common) {
		common = filepath.Join(g.cfg.Repo, common)
	}
	const rule = "* merge=dibs"
	path := filepath.Join(common, "info", "attributes")
	existing, err := os.ReadFile(path)
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	for _, line := range strings.Split(string(existing), "\n") {
		if strings.TrimSpace(line) == rule {
			return nil
		}
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return err
	}
	if len(existing) > 0 && !strings.HasSuffix(string(existing), "\n") {
		existing = append(existing, '\n')
	}
	return os.WriteFile(path, append(existing, rule+"\n"...), 0o644)
}

// Land takes one commit through the gate. It returns a *Rejection when the
// gate turns the commit down, and one of the Err values when the request
// could not be judged at all.
func (g *Gate) Land(ctx context.Context, req Request) (*Landed, error) {
	// The claims are pinned from the moment the agent gets in line: they
	// cannot run out or be given up while the landing waits its turn or
	// while the check runs.
	g.claims.Freeze(req.Agent)
	frozen := true
	defer func() {
		if frozen {
			g.claims.Thaw(req.Agent)
		}
	}()

	arrived := g.cfg.Now()
	if err := g.turn.enter(ctx); err != nil {
		return nil, err
	}
	defer g.turn.leave()
	entered := g.cfg.Now()
	queueWait := ms(entered.Sub(arrived))
	var checkMS *int64
	// reject stamps the timings on a rejection before it is recorded.
	reject := func(rej *Rejection) error {
		rej.QueueWaitMS, rej.GateMS, rej.CheckMS = queueWait, ms(g.cfg.Now().Sub(entered)), checkMS
		return g.reject(req.Agent, rej)
	}
	// From here on the landing runs to the end even if the client goes
	// away. A trunk that moved must always get its receipt.
	ctx = context.WithoutCancel(ctx)

	trunk, err := g.Trunk(ctx)
	if err != nil {
		return nil, err
	}
	commit, ok, err := g.git.Resolve(ctx, req.Commit)
	if err != nil {
		return nil, err
	}
	if !ok {
		return nil, ErrBadCommit
	}
	base, err := g.git.Run(ctx, "merge-base", trunk, commit)
	if err != nil {
		var gitErr *gitx.Error
		if errors.As(err, &gitErr) && gitErr.ExitCode == 1 {
			return nil, ErrBadCommit
		}
		return nil, err
	}
	if base == commit {
		return nil, ErrNothingToLand
	}
	footprint, err := g.core.Footprint(ctx, base, commit)
	if err != nil {
		return nil, fmt.Errorf("footprint of %s: %w", commit, err)
	}
	if len(footprint) == 0 {
		return nil, ErrNothingToLand
	}
	ids := make([]string, len(footprint))
	change := make(map[string]string, len(footprint))
	for i, c := range footprint {
		ids[i] = c.ID
		change[c.ID] = c.Change
	}
	g.events.Append(events.LandSubmitted, req.Agent, ids, map[string]any{
		"commit": commit, "base": base, "trunk": trunk, "footprint": footprint,
		"queue_wait_ms": queueWait,
	})

	// 1. Claims: the agent must hold dibs on everything it changed.
	if missing := g.claims.Uncovered(req.Agent, ids); len(missing) > 0 && !g.cfg.SkipClaims {
		rej := &Rejection{Reason: Unclaimed, Commit: commit}
		for _, b := range missing {
			rej.Entities = append(rej.Entities, Contested{ID: b.Entity, Change: change[b.Entity], Holder: b.Agent, Intent: b.Intent})
		}
		return nil, reject(rej)
	}

	// 2. Freshness: nothing the agent changed may have changed on the
	// trunk since the agent's base.
	if base != trunk {
		moved, err := g.core.Footprint(ctx, base, trunk)
		if err != nil {
			return nil, fmt.Errorf("footprint of the trunk since %s: %w", base, err)
		}
		rej := &Rejection{Reason: Stale, Commit: commit}
		for _, c := range moved {
			if kind, both := change[c.ID]; both {
				rej.Entities = append(rej.Entities, Contested{ID: c.ID, Change: kind})
			}
		}
		if len(rej.Entities) > 0 {
			return nil, reject(rej)
		}
	}

	intent := g.intent(ids)

	// 3. Merge onto the trunk in a scratch worktree.
	tree, err := g.prepareScratch(ctx, trunk)
	if err != nil {
		return nil, err
	}
	defer g.releaseScratch(ctx, tree)
	merged, conflicts, err := g.merge(ctx, tree, req.Agent, intent, commit)
	if err != nil {
		return nil, err
	}
	if merged == "" {
		return nil, reject(&Rejection{Reason: MergeConflict, Commit: commit, Files: conflicts})
	}
	// The merge must do to the trunk what the commit did to its base, no
	// more and no less. A merge driver that drops the agent's change, or
	// that brings back old text of an entity somebody else changed, ends
	// without a conflict. It is caught here, so that the receipt never
	// lists other entities than the trunk commit really changes.
	if base != trunk {
		landed, err := g.core.Footprint(ctx, trunk, merged)
		if err != nil {
			return nil, fmt.Errorf("footprint of the merged tree: %w", err)
		}
		if diff := difference(footprint, landed); len(diff) > 0 {
			return nil, reject(&Rejection{
				Reason: MergeConflict, Commit: commit, Entities: diff,
				Detail: "the merge onto the trunk does not change the same entities as the commit",
			})
		}
		// What the receipt lists is the change from trunk_before to
		// trunk_after, which anyone can compute again from those two
		// commits.
		footprint = landed
	}

	// 4. Check the merged tree.
	check := receipt.Check{LogHash: receipt.HashString(receipt.Sum(nil))}
	if !g.cfg.SkipCheck {
		started := g.cfg.Now()
		res, err := runCheck(ctx, tree, g.cfg.Check, g.cfg.CheckTimeout, g.cfg.LogTail)
		if err != nil {
			return nil, fmt.Errorf("run the check: %w", err)
		}
		checked := ms(g.cfg.Now().Sub(started))
		checkMS = &checked
		if !res.passed {
			return nil, reject(&Rejection{Reason: CheckFailed, Commit: commit, LogTail: res.tail, TimedOut: res.timedOut, Detail: res.detail})
		}
		check = receipt.Check{Cmd: g.cfg.Check, Passed: true, DurationMS: uint64(checked), LogHash: res.logHash}
	}

	// 5. Advance. The receipt is signed first, so that a landing whose
	// receipt cannot be made never moves the trunk.
	bill := g.meter.Bill(req.Agent)
	entities := make([]receipt.EntityChange, len(footprint))
	for i, c := range footprint {
		entities[i] = receipt.EntityChange{ID: c.ID, Change: c.Change}
	}
	draft := receipt.Draft{
		Time:           g.cfg.Now(),
		Agent:          req.Agent,
		Intent:         intent,
		TrunkBefore:    trunk,
		TrunkAfter:     merged,
		Entities:       entities,
		Check:          check,
		Cost:           bill.Cost,
		RejectedBefore: bill.RejectedBefore,
	}
	rec, err := g.ledger.Prepare(draft)
	if err != nil {
		return nil, fmt.Errorf("prepare the receipt: %w", err)
	}
	// update-ref with the old value is a compare and swap: it fails if
	// anything else moved the branch in the meantime.
	ref := "refs/heads/" + g.cfg.Trunk
	g.advancingMu.Lock()
	g.advancing = merged
	g.advancingMu.Unlock()
	if _, err := g.git.Run(ctx, "update-ref", "-m", "simon: land "+req.Agent, ref, merged, trunk); err != nil {
		var gitErr *gitx.Error
		if errors.As(err, &gitErr) {
			return nil, ErrTrunkMoved
		}
		return nil, err
	}
	if err := g.ledger.Append(rec); err != nil {
		// Only a failing disk gets here. The trunk has moved and cannot
		// be moved back safely: another reader may already have seen it.
		return nil, fmt.Errorf("the trunk advanced to %s but its receipt could not be stored: %w", merged, err)
	}
	g.meter.Paid(req.Agent, bill)
	gateMS := ms(g.cfg.Now().Sub(entered))
	g.events.Append(events.LandLanded, req.Agent, ids, map[string]any{
		"commit": commit, "trunk_before": trunk, "trunk_after": merged, "receipt": rec.Seq,
		"queue_wait_ms": queueWait, "check_ms": checkMS, "gate_ms": gateMS,
	})
	line, err := receipt.Marshal(rec)
	if err != nil {
		return nil, err
	}
	g.events.Append(events.ReceiptIssued, req.Agent, nil, json.RawMessage(line))

	if g.AfterAdvance != nil {
		g.AfterAdvance(ctx, merged)
	}

	g.claims.Thaw(req.Agent)
	frozen = false
	out := &Landed{Receipt: rec, QueueWaitMS: queueWait, CheckMS: checkMS, GateMS: gateMS}
	if !req.Keep {
		// Another landing of the same agent may be in line, judged
		// against the same claims. Nothing is released then; that is left to
		// the last one. This one has its receipt and is a success either
		// way.
		out.Released, err = g.claims.ReleaseAll(req.Agent)
		if err != nil && !errors.Is(err, claims.ErrLanding) {
			return nil, err
		}
	}
	return out, nil
}

// difference returns the entities that are in only one of two footprints:
// first what the commit changed and the merge did not, then the reverse.
func difference(commit, merged []core.Change) []Contested {
	in := func(list []core.Change) map[string]bool {
		ids := make(map[string]bool, len(list))
		for _, c := range list {
			ids[c.ID] = true
		}
		return ids
	}
	var out []Contested
	inMerged, inCommit := in(merged), in(commit)
	for _, c := range commit {
		if !inMerged[c.ID] {
			out = append(out, Contested{ID: c.ID, Change: c.Change})
		}
	}
	for _, c := range merged {
		if !inCommit[c.ID] {
			out = append(out, Contested{ID: c.ID, Change: c.Change})
		}
	}
	return out
}

// reject records a rejection and returns it as the error of the landing.
func (g *Gate) reject(agent string, rej *Rejection) error {
	g.meter.Reject(agent)
	ids := make([]string, len(rej.Entities))
	for i, e := range rej.Entities {
		ids[i] = e.ID
	}
	g.events.Append(events.LandRejected, agent, ids, rej)
	return rej
}

// intent is what the receipt says the change was for: the intents the agent
// stated when it called dibs on the entities it changed.
func (g *Gate) intent(ids []string) string {
	var parts []string
	seen := map[string]bool{}
	for _, id := range ids {
		c, ok := g.claims.Covering(id)
		if ok && c.Intent != "" && !seen[c.Intent] {
			seen[c.Intent] = true
			parts = append(parts, c.Intent)
		}
	}
	return strings.Join(parts, "; ")
}

// clearScratch removes worktrees that an earlier run left behind.
func (g *Gate) clearScratch(ctx context.Context) error {
	entries, err := os.ReadDir(g.cfg.Scratch)
	if err != nil {
		return err
	}
	for _, e := range entries {
		if e.IsDir() && strings.HasPrefix(e.Name(), "land-") {
			if err := os.RemoveAll(filepath.Join(g.cfg.Scratch, e.Name())); err != nil {
				return err
			}
		}
	}
	_, err = g.git.Run(ctx, "worktree", "prune")
	return err
}

// prepareScratch returns a worktree with the trunk checked out and nothing
// else in it, except ignored files when KeepScratch is set.
func (g *Gate) prepareScratch(ctx context.Context, trunk string) (string, error) {
	if !g.cfg.KeepScratch {
		tree := filepath.Join(g.cfg.Scratch, fmt.Sprintf("land-%d", g.runs.Add(1)))
		if _, err := g.git.Run(ctx, "worktree", "add", "--detach", "--force", tree, trunk); err != nil {
			return "", err
		}
		return tree, nil
	}
	tree := filepath.Join(g.cfg.Scratch, "kept")
	if _, err := os.Stat(filepath.Join(tree, ".git")); err != nil {
		if err := os.RemoveAll(tree); err != nil {
			return "", err
		}
		if _, err := g.git.Run(ctx, "worktree", "prune"); err != nil {
			return "", err
		}
		_, err := g.git.Run(ctx, "worktree", "add", "--detach", "--force", tree, trunk)
		return tree, err
	}
	// reset --hard also ends a merge that stopped on a conflict.
	for _, args := range [][]string{
		{"reset", "--quiet", "--hard"},
		{"clean", "--quiet", "-fd"},
		{"checkout", "--quiet", "--detach", trunk},
	} {
		if _, err := g.git.RunIn(ctx, tree, nil, args...); err != nil {
			return "", err
		}
	}
	return tree, nil
}

func (g *Gate) releaseScratch(ctx context.Context, tree string) {
	if g.cfg.KeepScratch {
		return
	}
	if _, err := g.git.Run(ctx, "worktree", "remove", "--force", tree); err != nil {
		// The check may have left files Git cannot remove. Do not leak
		// the directory or the registration.
		_ = os.RemoveAll(tree)
		_, _ = g.git.Run(ctx, "worktree", "prune")
	}
}

// merge merges commit into the scratch worktree and commits the result. It
// returns the merge commit, or the conflicted paths if the merge stopped.
// The merge is never a fast-forward: every landing is one commit on the
// trunk's first-parent line, and that commit's tree is what the check saw.
func (g *Gate) merge(ctx context.Context, tree, agent, intent, commit string) (merged string, conflicts []string, err error) {
	stamp := fmt.Sprintf("@%d +0000", g.cfg.Now().Unix())
	env := []string{
		"GIT_AUTHOR_NAME=simon", "GIT_AUTHOR_EMAIL=simon@localhost", "GIT_AUTHOR_DATE=" + stamp,
		"GIT_COMMITTER_NAME=simon", "GIT_COMMITTER_EMAIL=simon@localhost", "GIT_COMMITTER_DATE=" + stamp,
	}
	subject := "Land " + agent
	if intent != "" {
		subject += ": " + firstLine(intent)
	}
	message := subject + "\n\nAgent: " + agent + "\nCommit: " + commit + "\n"
	_, err = g.git.RunIn(ctx, tree, env,
		// Hooks and signing belong to people. The gate is not one.
		"-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false",
		"merge", "--no-ff", "--no-edit", "-m", message, commit)
	if err == nil {
		merged, err = g.git.RunIn(ctx, tree, nil, "rev-parse", "HEAD")
		return merged, nil, err
	}
	var gitErr *gitx.Error
	if !errors.As(err, &gitErr) {
		return "", nil, err
	}
	unmerged, listErr := g.git.RunIn(ctx, tree, nil, "diff", "--name-only", "-z", "--diff-filter=U")
	if listErr != nil || unmerged == "" {
		// The merge failed for a reason other than a conflict.
		return "", nil, err
	}
	return "", strings.Split(strings.TrimRight(unmerged, "\x00"), "\x00"), nil
}

// ms is a duration in whole milliseconds, never negative.
func ms(d time.Duration) int64 { return max(d.Milliseconds(), 0) }

func firstLine(s string) string {
	line, _, _ := strings.Cut(strings.TrimSpace(s), "\n")
	return line
}
