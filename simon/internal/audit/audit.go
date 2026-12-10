// Package audit replays an event log and checks it against the safety
// properties of PROTOCOL section 5:
//
//   - Exclusive: no two agents hold dibs on the same entity at once.
//   - Claimed: every entity changed on the trunk was held by the agent that
//     landed the change at the moment it landed.
//   - Green: every trunk commit passed the check on its own merged tree.
//   - Live: if agents stop renewing, every claim is eventually released.
//
// The audit knows nothing about how simon works inside. It reads only what
// an outside observer of the event stream can read, which is what makes it
// useful as a test oracle: the simulation drives the real server and then
// asks the audit whether the story the server told is a legal one.
package audit

import (
	"fmt"
	"sort"
	"time"

	"github.com/KarthikSubramanian07/Dibs/simon/entity"
	"github.com/KarthikSubramanian07/Dibs/simon/events"
)

// Properties a violation can be about. Log means the event log itself is
// malformed, so nothing can be concluded from it.
const (
	Exclusive = "exclusive"
	Claimed   = "claimed"
	Green     = "green"
	Live      = "live"
	Log       = "log"
)

// Options tells the audit what kind of log it is reading.
type Options struct {
	// Complete says the log is a whole run: it ends after every agent has
	// stopped and a full lease has passed. Only then can the audit demand
	// that no claim is left and that every landing has its receipt.
	Complete bool
	// Slack is how far an event's timestamp may be from the moment the
	// claim table made the decision. It is zero when one thread drives a
	// manual clock.
	Slack time.Duration
	// NoClaims and NoCheck switch off the parts of Claimed and Green that
	// an ablation run gives up on purpose: landings without claims, and
	// landings without the check. A run.start that records
	// claims_required or check_required as false does the same for its
	// run.
	NoClaims bool
	NoCheck  bool
}

// Violation is one way the log breaks a property.
type Violation struct {
	Property string
	Seq      uint64
	Message  string
}

func (v Violation) String() string {
	return fmt.Sprintf("%s (event %d): %s", v.Property, v.Seq, v.Message)
}

// Report is the result of an audit.
type Report struct {
	Violations []Violation
	// Counts of what the log contains, by event type, and of rejected
	// landings by reason. A test uses them to make sure that a clean
	// audit is not clean because nothing happened.
	Types   map[string]int
	Reasons map[string]int
	// FromQueue counts grants to requests that had waited.
	FromQueue int
	// Runs counts run.start events. ClaimsChecked and CheckChecked are
	// false when some run gave up claims or the check, so the report
	// says what it could not vouch for.
	Runs          int
	ClaimsChecked bool
	CheckChecked  bool
}

// landing is a land.landed event that waits for its receipt.
type landing struct {
	seq         uint64
	agent       string
	trunkBefore string
	trunkAfter  string
	entities    []string
}

type auditor struct {
	opts   Options
	report Report

	lease   time.Duration
	holder  map[string]string          // entity to agent
	byPath  map[string]map[string]bool // path to the entities held in it
	waiting map[string]bool            // agents with a queued request
	present map[string]bool            // agents that joined and did not leave
	active  map[string]time.Time       // last request seen from each agent
	trunk   string
	pending map[uint64]landing // by receipt number
	lastSeq uint64
	// numbered is the receipt number of the last landing, or zero before
	// the first one. A log may start in the middle of a ledger.
	numbered uint64
	started  bool
	// What the current run promises, from run.start and the options.
	arbitrated     bool
	claimsRequired bool
	checkRequired  bool
	runs           int
}

// Check audits a log. The events must be in the order of the log.
func Check(evs []events.Event, opts Options) Report {
	a := &auditor{
		opts:    opts,
		report:  Report{Types: map[string]int{}, Reasons: map[string]int{}},
		holder:  map[string]string{},
		byPath:  map[string]map[string]bool{},
		waiting: map[string]bool{},
		present: map[string]bool{},
		active:  map[string]time.Time{},
		pending: map[uint64]landing{},
	}
	a.report.ClaimsChecked, a.report.CheckChecked = true, true
	for _, ev := range evs {
		a.event(ev)
		if ev.Type == events.RunStart {
			a.report.ClaimsChecked = a.report.ClaimsChecked && a.claimsRequired
			a.report.CheckChecked = a.report.CheckChecked && a.checkRequired
		}
	}
	if opts.Complete {
		a.end()
	}
	a.report.Runs = a.runs
	return a.report
}

func (a *auditor) fail(property string, seq uint64, format string, args ...any) {
	a.report.Violations = append(a.report.Violations, Violation{Property: property, Seq: seq, Message: fmt.Sprintf(format, args...)})
}

func (a *auditor) event(ev events.Event) {
	if a.lastSeq != 0 && ev.Seq != a.lastSeq+1 {
		a.fail(Log, ev.Seq, "follows event %d", a.lastSeq)
	}
	a.lastSeq = ev.Seq
	a.report.Types[ev.Type]++
	ts, err := time.Parse("2006-01-02T15:04:05.000Z", ev.TS)
	if err != nil {
		a.fail(Log, ev.Seq, "timestamp %q is not UTC with milliseconds", ev.TS)
	}
	data, _ := ev.Data.(map[string]any)
	if data == nil {
		a.fail(Log, ev.Seq, "data is not an object")
		data = map[string]any{}
	}
	if !a.started && ev.Type != events.RunStart {
		a.fail(Log, ev.Seq, "%s before run.start", ev.Type)
	}

	switch ev.Type {
	case events.RunStart:
		a.runStart(ev, data)
	case events.AgentJoin:
		if a.present[ev.Agent] {
			a.fail(Log, ev.Seq, "%s joined twice", ev.Agent)
		}
		a.present[ev.Agent] = true
		a.active[ev.Agent] = ts
	case events.AgentLeave:
		// Leaving releases everything first, so nothing may be left.
		for _, id := range a.heldBy(ev.Agent) {
			a.fail(Live, ev.Seq, "%s left and still holds %s", ev.Agent, id)
		}
		delete(a.present, ev.Agent)
		delete(a.active, ev.Agent)
	case events.ClaimGranted:
		a.granted(ev, data, ts)
	case events.ClaimQueued:
		a.waiting[ev.Agent] = true
		a.active[ev.Agent] = ts
	case events.ClaimDenied:
		a.active[ev.Agent] = ts
	case events.ClaimReleased, events.ClaimExpired:
		a.ended(ev, data, ts)
	case events.Edit:
		a.active[ev.Agent] = ts
		// The edit hook only lets an edit through when the agent has
		// dibs, so an edit event is a claim about the table too.
		for _, id := range ev.Entities {
			if a.arbitrated && !a.covered(ev.Agent, id) {
				a.fail(Claimed, ev.Seq, "%s was allowed to edit %s without dibs on it", ev.Agent, id)
			}
		}
	case events.EditBlocked:
		a.active[ev.Agent] = ts
		for _, id := range ev.Entities {
			if a.covered(ev.Agent, id) {
				a.fail(Claimed, ev.Seq, "%s was blocked from editing %s, which it holds", ev.Agent, id)
			}
		}
	case events.LandSubmitted, events.CostSample:
		a.active[ev.Agent] = ts
	case events.LandRejected:
		a.active[ev.Agent] = ts
		reason, _ := data["reason"].(string)
		a.report.Reasons[reason]++
	case events.LandLanded:
		a.landed(ev, data, ts)
	case events.ReceiptIssued:
		a.receipt(ev, data)
	}
}

// runStart begins a run. Claims live in memory, so a new run starts with an
// empty table. The trunk has to be where the last run left it.
func (a *auditor) runStart(ev events.Event, data map[string]any) {
	for seq, l := range a.pending {
		a.fail(Green, l.seq, "the landing has no receipt %d before the next run starts", seq)
		delete(a.pending, seq)
	}
	trunk, _ := data["trunk"].(string)
	if trunk == "" {
		a.fail(Log, ev.Seq, "run.start without the trunk commit")
	}
	if a.started && a.trunk != trunk {
		a.fail(Green, ev.Seq, "the trunk moved from %s to %s between runs, outside the gate", a.trunk, trunk)
	}
	ms, _ := data["lease_ms"].(float64)
	// The plain Git arm of an experiment has no claims and no lease.
	arm, _ := data["arm"].(string)
	if ms <= 0 && (arm == "" || arm == "dibs") {
		a.fail(Log, ev.Seq, "run.start without lease_ms")
	}
	// Only a Dibs run has a coordinator that judges edits, claims and the
	// check. The plain arm's log records what happened without promises.
	a.arbitrated = arm == "" || arm == "dibs"
	a.claimsRequired = a.arbitrated && !a.opts.NoClaims && data["claims_required"] != false
	a.checkRequired = a.arbitrated && !a.opts.NoCheck && data["check_required"] != false
	a.runs++
	a.lease = time.Duration(ms) * time.Millisecond
	a.trunk = trunk
	a.started = true
	a.holder = map[string]string{}
	a.byPath = map[string]map[string]bool{}
	a.waiting = map[string]bool{}
	a.present = map[string]bool{}
	a.active = map[string]time.Time{}
}

func (a *auditor) granted(ev events.Event, data map[string]any, ts time.Time) {
	if !a.present[ev.Agent] {
		a.fail(Log, ev.Seq, "a claim was granted to %s, which has not joined", ev.Agent)
	}
	if len(ev.Entities) == 0 {
		a.fail(Log, ev.Seq, "claim.granted without entities")
	}
	fromQueue := data["queued"] == true
	if fromQueue {
		a.report.FromQueue++
		if !a.waiting[ev.Agent] {
			a.fail(Log, ev.Seq, "%s was granted a queued request it never made", ev.Agent)
		}
		delete(a.waiting, ev.Agent)
	} else {
		// A grant from the queue happens when somebody else lets go. It
		// says nothing about the waiting agent being alive.
		a.active[ev.Agent] = ts
	}
	for _, id := range ev.Entities {
		if holder, held := a.holder[id]; held {
			if holder == ev.Agent {
				a.fail(Log, ev.Seq, "%s was granted %s, which it already holds", ev.Agent, id)
			} else {
				a.fail(Exclusive, ev.Seq, "%s was granted %s while %s holds it", ev.Agent, id, holder)
			}
			continue
		}
		for _, in := range a.overlapping(id) {
			// An agent may hold a file and entities inside it. Only
			// another agent's claim is in the way.
			if other := a.holder[in]; other != ev.Agent {
				a.fail(Exclusive, ev.Seq, "%s was granted %s while %s holds %s", ev.Agent, id, other, in)
			}
		}
		a.holder[id] = ev.Agent
		path := entity.Path(id)
		if a.byPath[path] == nil {
			a.byPath[path] = map[string]bool{}
		}
		a.byPath[path][id] = true
	}
}

// overlapping returns the held entities, other than id itself, that a claim
// on id conflicts with: everything in the file for a claim on the file, and
// the file for a claim inside it.
func (a *auditor) overlapping(id string) []string {
	path := entity.Path(id)
	if !entity.IsFile(id) {
		if file := entity.File(path); a.holder[file] != "" {
			return []string{file}
		}
		return nil
	}
	var ids []string
	for other := range a.byPath[path] {
		if other != id {
			ids = append(ids, other)
		}
	}
	sort.Strings(ids)
	return ids
}

// covered reports whether the agent has dibs on id, directly or through a
// claim on the whole file.
func (a *auditor) covered(agent, id string) bool {
	return a.holder[id] == agent || a.holder[entity.File(entity.Path(id))] == agent
}

func (a *auditor) heldBy(agent string) []string {
	var ids []string
	for id, holder := range a.holder {
		if holder == agent {
			ids = append(ids, id)
		}
	}
	sort.Strings(ids)
	return ids
}

func (a *auditor) ended(ev events.Event, data map[string]any, ts time.Time) {
	expired := ev.Type == events.ClaimExpired
	if expired {
		// A lease runs for its full length after the last request.
		if last, known := a.active[ev.Agent]; known && ts.Sub(last)+a.opts.Slack < a.lease {
			a.fail(Live, ev.Seq, "the lease of %s ran out %s after its last request, and the lease is %s", ev.Agent, ts.Sub(last), a.lease)
		}
	} else {
		a.active[ev.Agent] = ts
	}
	if data["queued"] == true {
		if !a.waiting[ev.Agent] {
			a.fail(Log, ev.Seq, "%s left a queue it was not in", ev.Agent)
		}
		delete(a.waiting, ev.Agent)
		return
	}
	for _, id := range ev.Entities {
		if a.holder[id] != ev.Agent {
			a.fail(Log, ev.Seq, "%s gave up %s, which it does not hold", ev.Agent, id)
			continue
		}
		delete(a.holder, id)
		path := entity.Path(id)
		delete(a.byPath[path], id)
	}
}

func (a *auditor) landed(ev events.Event, data map[string]any, ts time.Time) {
	a.active[ev.Agent] = ts
	if len(ev.Entities) == 0 {
		a.fail(Log, ev.Seq, "land.landed without entities")
	}
	for _, id := range ev.Entities {
		if a.claimsRequired && !a.covered(ev.Agent, id) {
			holder := a.holder[id]
			if holder == "" {
				holder = "nobody"
			}
			a.fail(Claimed, ev.Seq, "%s landed a change to %s, which %s holds", ev.Agent, id, holder)
		}
	}
	before, _ := data["trunk_before"].(string)
	after, _ := data["trunk_after"].(string)
	if before != a.trunk {
		a.fail(Green, ev.Seq, "the landing starts from %s but the trunk was at %s, so it moved outside the gate", before, a.trunk)
	}
	if after == "" || after == before {
		a.fail(Log, ev.Seq, "land.landed does not move the trunk")
	}
	a.trunk = after
	seq, _ := data["receipt"].(float64)
	if seq < 1 || (a.numbered != 0 && uint64(seq) != a.numbered+1) {
		a.fail(Log, ev.Seq, "the landing names receipt %d after receipt %d", uint64(seq), a.numbered)
	}
	a.numbered = uint64(seq)
	a.pending[uint64(seq)] = landing{seq: ev.Seq, agent: ev.Agent, trunkBefore: before, trunkAfter: after, entities: ev.Entities}
}

// receipt matches a receipt with its landing. A trunk commit is green when
// its receipt says that the check passed on exactly that commit.
func (a *auditor) receipt(ev events.Event, data map[string]any) {
	seq, _ := data["seq"].(float64)
	l, ok := a.pending[uint64(seq)]
	if !ok {
		a.fail(Green, ev.Seq, "receipt %d belongs to no landing", uint64(seq))
		return
	}
	delete(a.pending, uint64(seq))
	if data["agent"] != l.agent || data["trunk_before"] != l.trunkBefore || data["trunk_after"] != l.trunkAfter {
		a.fail(Green, ev.Seq, "receipt %d does not describe the landing at event %d", uint64(seq), l.seq)
	}
	check, _ := data["check"].(map[string]any)
	if a.checkRequired && check["passed"] != true {
		a.fail(Green, ev.Seq, "receipt %d is for a commit whose check did not pass", uint64(seq))
	}
	if cmd, _ := check["cmd"].(string); a.checkRequired && cmd == "" {
		a.fail(Green, ev.Seq, "receipt %d names no check", uint64(seq))
	}
	var ids []string
	list, _ := data["entities"].([]any)
	for _, raw := range list {
		e, _ := raw.(map[string]any)
		id, _ := e["id"].(string)
		ids = append(ids, id)
	}
	if !sameSet(ids, l.entities) {
		a.fail(Claimed, ev.Seq, "receipt %d lists %v but the landing changed %v", uint64(seq), ids, l.entities)
	}
}

// end checks what must hold once a run is over and the leases have run out.
func (a *auditor) end() {
	ids := make([]string, 0, len(a.holder))
	for id := range a.holder {
		ids = append(ids, id)
	}
	sort.Strings(ids)
	for _, id := range ids {
		a.fail(Live, a.lastSeq, "%s still holds %s at the end of the run", a.holder[id], id)
	}
	agents := make([]string, 0, len(a.waiting))
	for agent := range a.waiting {
		agents = append(agents, agent)
	}
	sort.Strings(agents)
	for _, agent := range agents {
		a.fail(Live, a.lastSeq, "%s is still in the queue at the end of the run", agent)
	}
	for seq, l := range a.pending {
		a.fail(Green, l.seq, "the landing has no receipt %d", seq)
	}
}

func sameSet(x, y []string) bool {
	if len(x) != len(y) {
		return false
	}
	x, y = append([]string(nil), x...), append([]string(nil), y...)
	sort.Strings(x)
	sort.Strings(y)
	for i := range x {
		if x[i] != y[i] {
			return false
		}
	}
	return true
}
