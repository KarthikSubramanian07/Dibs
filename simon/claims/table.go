// Package claims is the claim table of PROTOCOL section 4: who holds dibs on
// which entity, for how long, and who is waiting.
//
// The table is a plain state machine behind one mutex. Time comes from an
// injected clock and nothing happens in the background, so a test can drive
// it step by step and get the same result every run. Every change of state
// is reported to an observer while the lock is held, which makes the order
// of the reports the order of the changes.
package claims

import (
	"errors"
	"sort"
	"sync"
	"time"

	"github.com/KarthikSubramanian07/Dibs/simon/entity"
)

// MaxSuggestions is how many free entities a denied request is offered.
const MaxSuggestions = 5

// ErrLanding is returned when an agent tries to give up claims while one of
// its commits is going through the gate. The landing was checked against
// those claims, so they have to stay until it is done.
var ErrLanding = errors.New("the agent has a landing in progress")

// Graph is what the table needs from the coupling graph.
type Graph interface {
	Neighbors(id string) []string
	Nearby(starts []string, limit int, free func(id string) bool) []string
}

// Claim is dibs held by one agent on one entity.
type Claim struct {
	Agent   string    `json:"agent"`
	Entity  string    `json:"entity"`
	Intent  string    `json:"intent"`
	Granted time.Time `json:"granted"`
	Expires time.Time `json:"expires"`
}

// Blocker says why a requested entity is not available: another agent holds
// a conflicting claim, or is ahead in the queue for one.
type Blocker struct {
	Entity  string    `json:"entity"`           // the entity that was asked for
	Agent   string    `json:"agent"`            // who is in the way, empty if nobody
	Intent  string    `json:"intent"`           // what they said they are doing
	Expires time.Time `json:"expires"`          // when their lease runs out
	Via     string    `json:"via,omitempty"`    // their entity, if it is not the same one
	Queued  bool      `json:"queued,omitempty"` // they are waiting, not holding
}

// HeadsUp tells the agent that was granted Entity that Coupled, which is
// next to it in the coupling graph, is held by Agent.
type HeadsUp struct {
	Entity  string `json:"entity"`
	Coupled string `json:"coupled"`
	Agent   string `json:"agent"`
	Intent  string `json:"intent"`
}

// Waiting is one request in the queue.
type Waiting struct {
	Position int       `json:"position"`
	Agent    string    `json:"agent"`
	Entities []string  `json:"entities"`
	Intent   string    `json:"intent"`
	Since    time.Time `json:"since"`
}

// Outcome is the result of a claim request.
type Outcome int

// Outcomes of a claim request.
const (
	Granted Outcome = iota
	Denied
	Queued
)

// Result is the answer to a claim request.
type Result struct {
	Outcome Outcome
	// Granted: the claims on every requested entity, the ones that are new
	// with this request, and the holders of coupled entities.
	Claims  []Claim
	Fresh   []string
	HeadsUp []HeadsUp
	// Denied and Queued: what is in the way.
	Blockers []Blocker
	// Denied: free entities near the contested ones.
	Suggestions []string
	// Queued: the place in the queue, counting from 1, and a channel that
	// is closed when the request leaves the queue for any reason.
	Position int
	Done     <-chan struct{}

	waiter *waiter
}

// Kind names a change of state.
type Kind int

// Kinds of transition.
const (
	GrantedKind Kind = iota
	QueuedKind
	ReleasedKind
	ExpiredKind
	// DeniedKind reports a request that was turned down without waiting.
	// Nothing in the table changed, but the observer learns of it in
	// the same order as everything else.
	DeniedKind
)

// Transition is one change of state, as reported to the observer.
type Transition struct {
	Kind     Kind
	Agent    string
	Entities []string
	Intent   string
	// FromQueue marks a grant to a request that was waiting.
	FromQueue bool
	// Waiting marks a release or expiry of a queued request. The entities
	// were wanted, not held.
	Waiting bool
	// HeadsUp lists the coupled holders of newly granted entities.
	HeadsUp []HeadsUp
}

type waiter struct {
	agent    string
	entities []string
	intent   string
	since    time.Time
	done     chan struct{}
	ended    ending // set before done is closed
}

// ending is why a request is no longer in the queue.
type ending int

const (
	inLine ending = iota
	// granted: the agent got what it asked for.
	granted
	// lapsed: the place in line was lost, not given up. The lease ran out,
	// or the agent landed, which clears everything it has.
	lapsed
	// withdrawn: the agent released the request, replaced it or left.
	withdrawn
)

// Table is the claim table.
type Table struct {
	mu      sync.Mutex
	now     func() time.Time
	lease   time.Duration
	observe func(Transition)
	graph   Graph

	claims  map[string]*Claim            // by entity
	byPath  map[string]map[string]*Claim // by file, then entity
	byAgent map[string]map[string]*Claim // by agent, then entity
	// seen is the last activity of every agent that holds or waits for
	// something. All of an agent's claims run out together, one lease
	// after it was last heard from.
	seen   map[string]time.Time
	frozen map[string]int
	queue  []*waiter
}

// New returns an empty table. observe may be nil. It is called with the
// table locked and must not call back into the table.
func New(lease time.Duration, now func() time.Time, observe func(Transition)) *Table {
	if observe == nil {
		observe = func(Transition) {}
	}
	return &Table{
		now: now, lease: lease, observe: observe,
		claims:  map[string]*Claim{},
		byPath:  map[string]map[string]*Claim{},
		byAgent: map[string]map[string]*Claim{},
		seen:    map[string]time.Time{},
		frozen:  map[string]int{},
	}
}

// Lease returns the lease length.
func (t *Table) Lease() time.Duration { return t.lease }

// SetGraph replaces the coupling graph used for suggestions and heads-up
// notices. It is called when the index is rebuilt.
func (t *Table) SetGraph(g Graph) {
	t.mu.Lock()
	defer t.mu.Unlock()
	t.graph = g
}

// Request asks for dibs on every listed entity, all or nothing.
//
// With wait set, a request that cannot be granted joins the queue. The queue
// is strictly first in, first out: a request never overtakes an earlier one
// that wants a conflicting entity, even if that entity is free right now.
// Without this, an agent waiting for two entities could starve while others
// take turns on one of them.
//
// An agent has at most one queued request. Asking again for the same set
// keeps its place, which lets a client poll. Asking for a different set
// replaces the old request.
func (t *Table) Request(agent string, entities []string, intent string, wait bool) Result {
	t.mu.Lock()
	defer t.mu.Unlock()
	now := t.now()
	t.sweep(now)
	return t.request(agent, unique(entities), intent, wait, now)
}

// Resume asks again for a request that Request queued, after the caller has
// waited on Done for as long as it wants. It reports false, and changes
// nothing, when the agent gave the request up in the meantime: asking again
// would put an agent that released the entities or left back in line.
func (t *Table) Resume(agent string, queued Result, intent string) (Result, bool) {
	t.mu.Lock()
	defer t.mu.Unlock()
	now := t.now()
	t.sweep(now)
	w := queued.waiter
	if w.ended == withdrawn || (w.ended == granted && !t.holdsAll(agent, w.entities)) {
		return Result{}, false
	}
	return t.request(agent, w.entities, intent, true, now), true
}

func (t *Table) request(agent string, entities []string, intent string, wait bool, now time.Time) Result {
	if _, known := t.seen[agent]; known {
		t.seen[agent] = now
	}

	own := t.waiterIndex(agent)
	if own >= 0 && wait && !sameSet(t.queue[own].entities, entities) {
		t.dropWaiter(own, ReleasedKind, withdrawn)
		t.promote(now)
		own = -1
	}
	ahead := len(t.queue)
	if own >= 0 && sameSet(t.queue[own].entities, entities) {
		ahead = own
	}

	blockers := t.blockers(agent, entities, ahead)
	if len(blockers) == 0 {
		res := t.grant(agent, entities, intent, now, false)
		if own = t.waiterIndex(agent); own >= 0 && t.holdsAll(agent, t.queue[own].entities) {
			t.dropWaiter(own, GrantedKind, granted)
			t.promote(now)
		}
		return res
	}
	if !wait {
		t.observe(Transition{Kind: DeniedKind, Agent: agent, Entities: entities, Intent: intent})
		return Result{Outcome: Denied, Blockers: blockers, Suggestions: t.suggest(agent, blockers)}
	}
	if own < 0 {
		t.queue = append(t.queue, &waiter{agent: agent, entities: entities, intent: intent, since: stamp(now), done: make(chan struct{})})
		own = len(t.queue) - 1
		t.seen[agent] = now
		t.observe(Transition{Kind: QueuedKind, Agent: agent, Entities: entities, Intent: intent})
	} else {
		t.queue[own].intent = intent
	}
	return Result{Outcome: Queued, Blockers: blockers, Position: own + 1, Done: t.queue[own].done, waiter: t.queue[own]}
}

// Release gives back the listed entities. Entities the agent does not hold
// are ignored. A queued request that wants any of them is cancelled. It
// returns the entities that were actually released.
func (t *Table) Release(agent string, entities []string) ([]string, error) {
	t.mu.Lock()
	defer t.mu.Unlock()
	now := t.now()
	t.sweep(now)
	if t.frozen[agent] > 0 {
		return nil, ErrLanding
	}
	if _, known := t.seen[agent]; known {
		t.seen[agent] = now
	}
	var held []string
	for _, id := range unique(entities) {
		if c := t.claims[id]; c != nil && c.Agent == agent {
			held = append(held, id)
		}
	}
	t.remove(agent, held, ReleasedKind)
	if own := t.waiterIndex(agent); own >= 0 && overlaps(t.queue[own].entities, entities) {
		t.dropWaiter(own, ReleasedKind, withdrawn)
	}
	t.promote(now)
	return held, nil
}

// ReleaseAll gives back everything the agent holds and cancels its queued
// request. It returns the released entities.
func (t *Table) ReleaseAll(agent string) ([]string, error) {
	return t.releaseAll(agent, lapsed)
}

// Leave is ReleaseAll for an agent that is going away. A request of it that
// is being waited on is over for good.
func (t *Table) Leave(agent string) ([]string, error) {
	return t.releaseAll(agent, withdrawn)
}

func (t *Table) releaseAll(agent string, why ending) ([]string, error) {
	t.mu.Lock()
	defer t.mu.Unlock()
	now := t.now()
	t.sweep(now)
	if t.frozen[agent] > 0 {
		return nil, ErrLanding
	}
	held := sortedKeys(t.byAgent[agent])
	t.remove(agent, held, ReleasedKind)
	if own := t.waiterIndex(agent); own >= 0 {
		t.dropWaiter(own, ReleasedKind, why)
	}
	delete(t.seen, agent)
	t.promote(now)
	return held, nil
}

// Touch records activity of an agent, which renews its lease.
func (t *Table) Touch(agent string) {
	t.mu.Lock()
	defer t.mu.Unlock()
	now := t.now()
	t.sweep(now)
	if _, known := t.seen[agent]; known {
		t.seen[agent] = now
	}
}

// Sweep expires the claims of agents whose lease has run out and grants
// queued requests that became possible. Every other method does the same
// before it looks at the table, so Sweep changes no outcome. It only makes
// the expiry visible to observers on time.
func (t *Table) Sweep() {
	t.mu.Lock()
	defer t.mu.Unlock()
	t.sweep(t.now())
}

// Freeze pins the claims of an agent for the length of a landing: they do
// not expire and cannot be released until Thaw. The gate checks a commit
// against the claims at the start of a landing and moves the trunk at the
// end, and the answer has to hold in between.
func (t *Table) Freeze(agent string) {
	t.mu.Lock()
	defer t.mu.Unlock()
	t.sweep(t.now())
	t.frozen[agent]++
}

// Thaw ends a Freeze. The lease starts again from now.
func (t *Table) Thaw(agent string) {
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.frozen[agent] > 1 {
		t.frozen[agent]--
		return
	}
	delete(t.frozen, agent)
	if _, known := t.seen[agent]; known {
		t.seen[agent] = t.now()
	}
}

// Uncovered returns the listed entities that the agent has no dibs on,
// with the other holder if there is one. An entity is covered by a claim on
// it or by a claim on its whole file.
func (t *Table) Uncovered(agent string, entities []string) []Blocker {
	t.mu.Lock()
	defer t.mu.Unlock()
	t.sweep(t.now())
	return t.uncovered(agent, entities)
}

// Decide is Uncovered for callers that record the answer. record runs with
// the table locked, like the observer, and must not call back into the
// table. An event appended from it is in the log before any later change to
// the claims, so the log never shows an edit that was allowed after the
// claim it relied on had ended.
func (t *Table) Decide(agent string, entities []string, record func(missing []Blocker)) {
	t.mu.Lock()
	defer t.mu.Unlock()
	t.sweep(t.now())
	record(t.uncovered(agent, entities))
}

func (t *Table) uncovered(agent string, entities []string) []Blocker {
	var out []Blocker
	for _, id := range unique(entities) {
		c := t.covering(id)
		switch {
		case c == nil:
			out = append(out, Blocker{Entity: id})
		case c.Agent != agent:
			out = append(out, t.blockerFor(id, c))
		}
	}
	return out
}

// Covering returns the claim that covers an entity: a claim on the entity
// itself or on its whole file.
func (t *Table) Covering(id string) (Claim, bool) {
	t.mu.Lock()
	defer t.mu.Unlock()
	t.sweep(t.now())
	c := t.covering(id)
	if c == nil {
		return Claim{}, false
	}
	return t.export(c), true
}

// Inside returns the claims on entities of one file, sorted by entity.
func (t *Table) Inside(path string) []Claim {
	t.mu.Lock()
	defer t.mu.Unlock()
	t.sweep(t.now())
	out := []Claim{}
	for _, id := range sortedKeys(t.byPath[path]) {
		out = append(out, t.export(t.claims[id]))
	}
	return out
}

// Snapshot returns every claim, sorted by entity.
func (t *Table) Snapshot() []Claim {
	t.mu.Lock()
	defer t.mu.Unlock()
	t.sweep(t.now())
	out := make([]Claim, 0, len(t.claims))
	for _, id := range sortedKeys(t.claims) {
		out = append(out, t.export(t.claims[id]))
	}
	return out
}

// Held returns the claims of one agent, sorted by entity.
func (t *Table) Held(agent string) []Claim {
	t.mu.Lock()
	defer t.mu.Unlock()
	t.sweep(t.now())
	out := []Claim{}
	for _, id := range sortedKeys(t.byAgent[agent]) {
		out = append(out, t.export(t.claims[id]))
	}
	return out
}

// Queue returns the waiting requests in order.
func (t *Table) Queue() []Waiting {
	t.mu.Lock()
	defer t.mu.Unlock()
	t.sweep(t.now())
	out := make([]Waiting, len(t.queue))
	for i, w := range t.queue {
		out[i] = Waiting{Position: i + 1, Agent: w.agent, Entities: w.entities, Intent: w.intent, Since: w.since}
	}
	return out
}

// The methods below expect the lock to be held.

// sweep expires agents in name order, so that the transitions come out in
// the same order every time.
func (t *Table) sweep(now time.Time) {
	expired := false
	for _, agent := range sortedKeys(t.seen) {
		if t.frozen[agent] > 0 || now.Before(t.seen[agent].Add(t.lease)) {
			continue
		}
		t.remove(agent, sortedKeys(t.byAgent[agent]), ExpiredKind)
		if own := t.waiterIndex(agent); own >= 0 {
			t.dropWaiter(own, ExpiredKind, lapsed)
		}
		delete(t.seen, agent)
		expired = true
	}
	if expired {
		t.promote(now)
	}
}

// promote grants queued requests in order. A request that still has to wait
// reserves its entities against everything behind it.
func (t *Table) promote(now time.Time) {
	for i := 0; i < len(t.queue); {
		w := t.queue[i]
		if len(t.blockers(w.agent, w.entities, i)) > 0 {
			i++
			continue
		}
		t.queue = append(t.queue[:i], t.queue[i+1:]...)
		t.grant(w.agent, w.entities, w.intent, now, true)
		w.ended = granted
		close(w.done)
	}
}

// grant records claims on all entities for the agent. The caller has checked
// that nothing is in the way.
func (t *Table) grant(agent string, entities []string, intent string, now time.Time, fromQueue bool) Result {
	if _, known := t.seen[agent]; !known || !fromQueue {
		t.seen[agent] = now
	}
	var fresh []string
	for _, id := range entities {
		if c := t.claims[id]; c != nil {
			c.Intent = intent
			continue
		}
		c := &Claim{Agent: agent, Entity: id, Intent: intent, Granted: stamp(now)}
		t.claims[id] = c
		index(t.byPath, entity.Path(id), id, c)
		index(t.byAgent, agent, id, c)
		fresh = append(fresh, id)
	}
	res := Result{Outcome: Granted, Fresh: fresh, HeadsUp: t.headsUp(agent, entities)}
	for _, id := range entities {
		res.Claims = append(res.Claims, t.export(t.claims[id]))
	}
	if len(fresh) > 0 {
		isFresh := map[string]bool{}
		for _, id := range fresh {
			isFresh[id] = true
		}
		var notices []HeadsUp
		for _, h := range res.HeadsUp {
			if isFresh[h.Entity] {
				notices = append(notices, h)
			}
		}
		t.observe(Transition{Kind: GrantedKind, Agent: agent, Entities: fresh, Intent: intent, FromQueue: fromQueue, HeadsUp: notices})
	}
	return res
}

// remove deletes claims of one agent and reports them as one transition.
func (t *Table) remove(agent string, entities []string, kind Kind) {
	if len(entities) == 0 {
		return
	}
	for _, id := range entities {
		delete(t.claims, id)
		unindex(t.byPath, entity.Path(id), id)
		unindex(t.byAgent, agent, id)
	}
	t.observe(Transition{Kind: kind, Agent: agent, Entities: entities})
}

// dropWaiter takes a request out of the queue. kind is what the observer is
// told and why what the caller waiting on it is. A request that was
// satisfied by a direct grant needs no report of its own.
func (t *Table) dropWaiter(i int, kind Kind, why ending) {
	w := t.queue[i]
	t.queue = append(t.queue[:i], t.queue[i+1:]...)
	w.ended = why
	close(w.done)
	if kind != GrantedKind {
		t.observe(Transition{Kind: kind, Agent: w.agent, Entities: w.entities, Intent: w.intent, Waiting: true})
	}
}

// blockers lists what keeps the agent from the entities: conflicting claims
// of other agents, and conflicting requests among the first `ahead` entries
// of the queue.
func (t *Table) blockers(agent string, entities []string, ahead int) []Blocker {
	var out []Blocker
	for _, id := range entities {
		for _, c := range t.conflicts(agent, id) {
			out = append(out, t.blockerFor(id, c))
		}
		// The queue cannot take away what the agent already holds, so a
		// renewal is never held up by it.
		if c := t.claims[id]; c != nil && c.Agent == agent {
			continue
		}
		for _, w := range t.queue[:ahead] {
			if w.agent == agent {
				continue
			}
			for _, wanted := range w.entities {
				if entity.Conflict(id, wanted) {
					b := Blocker{Entity: id, Agent: w.agent, Intent: w.intent, Queued: true, Expires: t.expires(w.agent)}
					if wanted != id {
						b.Via = wanted
					}
					out = append(out, b)
					break
				}
			}
		}
	}
	return out
}

// conflicts returns the claims of other agents that exclude dibs on id.
func (t *Table) conflicts(agent, id string) []*Claim {
	var out []*Claim
	if entity.IsFile(id) {
		inFile := t.byPath[entity.Path(id)]
		for _, other := range sortedKeys(inFile) {
			if c := inFile[other]; c.Agent != agent {
				out = append(out, c)
			}
		}
		return out
	}
	if c := t.claims[id]; c != nil && c.Agent != agent {
		out = append(out, c)
	}
	if c := t.claims[entity.File(entity.Path(id))]; c != nil && c.Agent != agent {
		out = append(out, c)
	}
	return out
}

func (t *Table) covering(id string) *Claim {
	if c := t.claims[id]; c != nil {
		return c
	}
	return t.claims[entity.File(entity.Path(id))]
}

func (t *Table) blockerFor(id string, c *Claim) Blocker {
	b := Blocker{Entity: id, Agent: c.Agent, Intent: c.Intent, Expires: t.expires(c.Agent)}
	if c.Entity != id {
		b.Via = c.Entity
	}
	return b
}

// headsUp finds, for each entity, the neighbours in the coupling graph that
// another agent has dibs on.
func (t *Table) headsUp(agent string, entities []string) []HeadsUp {
	if t.graph == nil {
		return nil
	}
	var out []HeadsUp
	seen := map[HeadsUp]bool{}
	for _, id := range entities {
		for _, n := range t.graph.Neighbors(id) {
			c := t.covering(n)
			if c == nil || c.Agent == agent {
				continue
			}
			h := HeadsUp{Entity: id, Coupled: n, Agent: c.Agent, Intent: c.Intent}
			if !seen[h] {
				seen[h] = true
				out = append(out, h)
			}
		}
	}
	return out
}

// suggest offers free entities near the contested ones. Free means nobody
// holds it, nobody holds its file and nobody is queued for it.
func (t *Table) suggest(agent string, blockers []Blocker) []string {
	if t.graph == nil {
		return nil
	}
	var contested []string
	for _, b := range blockers {
		contested = append(contested, b.Entity)
	}
	free := func(id string) bool {
		if entity.IsFile(id) || t.covering(id) != nil {
			return false
		}
		return len(t.blockers(agent, []string{id}, len(t.queue))) == 0
	}
	near := t.graph.Nearby(unique(contested), suggestionPool, free)
	return rankSuggestions(contested, near, MaxSuggestions)
}

// suggestionPool is how many free entities are gathered, nearest in the
// coupling graph first, before they are ranked.
const suggestionPool = 40

// rankSuggestions orders free entities for an agent that was turned away
// from the contested ones. Work goes to functions and methods, so they come
// before types, macros and variables; then entities in the same file as a
// contested one, then in the same directory, then the rest. Within a rank
// the order of near is kept: nearest in the coupling graph first. Run 1 of
// the collide experiment showed why: offered "nearby" entities were
// constants of a header and a type in another part of the repository that
// only shared a name.
func rankSuggestions(contested, near []string, limit int) []string {
	files := map[string]bool{}
	dirs := map[string]bool{}
	for _, id := range contested {
		path := entity.Path(id)
		files[path] = true
		dirs[dir(path)] = true
	}
	rank := func(id string) int {
		r := 0
		if _, kind, _, err := entity.Parse(id); err != nil || (kind != "fn" && kind != "method") {
			r += 3
		}
		switch path := entity.Path(id); {
		case files[path]:
		case dirs[dir(path)]:
			r++
		default:
			r += 2
		}
		return r
	}
	out := append([]string(nil), near...)
	sort.SliceStable(out, func(i, j int) bool { return rank(out[i]) < rank(out[j]) })
	if len(out) > limit {
		out = out[:limit]
	}
	return out
}

func dir(path string) string {
	for i := len(path) - 1; i >= 0; i-- {
		if path[i] == '/' {
			return path[:i]
		}
	}
	return ""
}

// expires is when the agent's lease runs out, for showing to people and
// programs. The table itself compares the unrounded times it keeps in seen.
func (t *Table) expires(agent string) time.Time {
	return stamp(t.seen[agent].Add(t.lease))
}

// stamp puts a time in the form the API shows: UTC, to the millisecond, the
// same as the timestamps of events.
func stamp(at time.Time) time.Time {
	return at.UTC().Truncate(time.Millisecond)
}

func (t *Table) export(c *Claim) Claim {
	out := *c
	out.Expires = t.expires(c.Agent)
	return out
}

func (t *Table) waiterIndex(agent string) int {
	for i, w := range t.queue {
		if w.agent == agent {
			return i
		}
	}
	return -1
}

func (t *Table) holdsAll(agent string, entities []string) bool {
	for _, id := range entities {
		if c := t.claims[id]; c == nil || c.Agent != agent {
			return false
		}
	}
	return true
}

func index(m map[string]map[string]*Claim, key, id string, c *Claim) {
	if m[key] == nil {
		m[key] = map[string]*Claim{}
	}
	m[key][id] = c
}

func unindex(m map[string]map[string]*Claim, key, id string) {
	delete(m[key], id)
	if len(m[key]) == 0 {
		delete(m, key)
	}
}

func unique(ids []string) []string {
	seen := make(map[string]bool, len(ids))
	out := make([]string, 0, len(ids))
	for _, id := range ids {
		if !seen[id] {
			seen[id] = true
			out = append(out, id)
		}
	}
	return out
}

func sameSet(a, b []string) bool {
	if len(a) != len(b) {
		return false
	}
	set := make(map[string]bool, len(a))
	for _, id := range a {
		set[id] = true
	}
	for _, id := range b {
		if !set[id] {
			return false
		}
	}
	return true
}

func overlaps(a, b []string) bool {
	set := make(map[string]bool, len(a))
	for _, id := range a {
		set[id] = true
	}
	for _, id := range b {
		if set[id] {
			return true
		}
	}
	return false
}

func sortedKeys[V any](m map[string]V) []string {
	keys := make([]string, 0, len(m))
	for k := range m {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	return keys
}
