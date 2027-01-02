// Package coord is the coordinator: every operation of PROTOCOL section 9 as
// a plain Go method, with no transport in it.
//
// The HTTP API in package api is a thin layer over a Coordinator, and the
// MCP tools in package mcpapi are another thin layer over the same methods. Nothing that decides who may do what lives in a transport.
package coord

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/KarthikSubramanian07/Dibs/simon/claims"
	"github.com/KarthikSubramanian07/Dibs/simon/core"
	"github.com/KarthikSubramanian07/Dibs/simon/cost"
	"github.com/KarthikSubramanian07/Dibs/simon/coupling"
	"github.com/KarthikSubramanian07/Dibs/simon/entity"
	"github.com/KarthikSubramanian07/Dibs/simon/events"
	"github.com/KarthikSubramanian07/Dibs/simon/gate"
	"github.com/KarthikSubramanian07/Dibs/simon/receipt"
	"github.com/KarthikSubramanian07/Dibs/simon/stats"
)

// Error codes that a transport maps to its own status codes.
const (
	BadRequest        = "bad_request"
	AgentExists       = "agent_exists"
	LandingInProgress = "landing_in_progress"
	// RequestWithdrawn answers a claim that was waiting in the queue when
	// its agent gave it up in another request.
	RequestWithdrawn = "request_withdrawn"
)

// Error is a request the coordinator refuses for a reason the caller can
// act on.
type Error struct {
	Code    string
	Message string
}

func (e *Error) Error() string { return e.Message }

func badRequest(format string, args ...any) *Error {
	return &Error{Code: BadRequest, Message: fmt.Sprintf(format, args...)}
}

// Limits on request sizes. They keep one confused agent from filling the
// event log.
const (
	MaxEntities = 256
	MaxText     = 2000
)

// Options is what a Coordinator is built from.
type Options struct {
	// Pass configures the landing gate, including the repository, the
	// trunk branch and the check.
	Pass gate.Config
	// Lease is how long a claim lasts without activity from its holder.
	Lease time.Duration
	// Core answers index and footprint questions.
	Core core.Core
	// Ledger stores the receipts.
	Ledger *receipt.Ledger
	// Events is the event log.
	Events *events.Log
	// Now is the clock. Nil means time.Now.
	Now func() time.Time
	// BudgetMicroUSD is what the whole run may spend, in millionths of a
	// dollar, as the agents report it. Once it is spent, claims are
	// refused with the reason budget_exhausted. Zero means no budget.
	BudgetMicroUSD uint64
}

// Agent is one participant.
type Agent struct {
	Name   string    `json:"agent"`
	Model  string    `json:"model"`
	Color  int       `json:"color"`
	Joined time.Time `json:"joined"`
	// Scripted marks an agent that is a script, such as a house bot.
	Scripted bool `json:"scripted,omitempty"`
	// seen is the last request of the agent.
	seen time.Time
}

// Coordinator holds the state of one repository's team of agents.
type Coordinator struct {
	now    func() time.Time
	lease  time.Duration
	core   core.Core
	events *events.Log
	ledger *receipt.Ledger
	meter  *cost.Meter
	table  *claims.Table
	gate   *gate.Gate
	branch string
	repo   string
	check  string
	config Config

	// blockedSince is, for each agent that was denied or queued and has
	// not been granted a claim since, the moment of the first such
	// answer. It is its own lock because the claim table's observer reads
	// it with the table locked.
	blockedMu    sync.Mutex
	blockedSince map[string]time.Time

	budget budget

	// fold is the running summary of the event log behind Stats.
	statsMu sync.Mutex
	fold    *stats.Fold

	// followMu makes one caller at a time rebuild the index for a trunk
	// that moved outside the gate.
	followMu sync.Mutex

	mu     sync.RWMutex
	agents map[string]*Agent
	tokens map[[sha256.Size]byte]string
	joined int
	trunk  string
	index  *core.Index
	byID   map[string]core.Entity
}

// New builds a coordinator, indexes the trunk and announces the run.
func New(ctx context.Context, opts Options) (*Coordinator, error) {
	if opts.Now == nil {
		opts.Now = time.Now
	}
	if opts.Lease <= 0 {
		opts.Lease = 120 * time.Second
	}
	opts.Pass.Now = opts.Now
	c := &Coordinator{
		now: opts.Now, lease: opts.Lease, core: opts.Core,
		events: opts.Events, ledger: opts.Ledger, meter: cost.NewMeter(),
		branch: opts.Pass.Trunk, check: opts.Pass.Check,
		// Only the name of the directory goes into events. Recorded runs
		// get published, and a full path says more about the machine
		// than about the run.
		repo:   filepath.Base(opts.Pass.Repo),
		agents: map[string]*Agent{},
		tokens: map[[sha256.Size]byte]string{},
		index:  &core.Index{},
		byID:   map[string]core.Entity{},

		blockedSince: map[string]time.Time{},
		fold:         stats.New(),
	}
	c.budget = budget{limit: opts.BudgetMicroUSD, base: map[string]uint64{}, last: map[string]uint64{}}
	c.config = Config{
		Branch: c.branch, Check: c.check, LeaseMS: c.lease.Milliseconds(), BudgetMicroUSD: opts.BudgetMicroUSD,
		ClaimsRequired: !opts.Pass.SkipClaims, CheckRequired: !opts.Pass.SkipCheck,
		Ablation: ablation(opts.Pass.SkipClaims, opts.Pass.SkipCheck),
	}
	c.table = claims.New(opts.Lease, opts.Now, c.observe)

	gate, err := gate.New(ctx, opts.Pass, opts.Core, c.table, opts.Ledger, opts.Events, c.meter)
	if err != nil {
		return nil, err
	}
	c.gate = gate
	gate.AfterAdvance = func(ctx context.Context, trunk string) {
		c.followMu.Lock()
		defer c.followMu.Unlock()
		c.reindex(ctx, trunk)
	}

	trunk, err := gate.Trunk(ctx)
	if err != nil {
		return nil, err
	}
	// In events and in the API, "trunk" is always a commit. The name of
	// the branch is "branch".
	c.events.Append(events.RunStart, "", nil, map[string]any{
		"arm": "dibs", "repo": c.repo, "branch": c.branch, "trunk": trunk,
		"check": c.check, "lease_ms": c.lease.Milliseconds(), "agents": 0,
		"claims_required": c.config.ClaimsRequired, "check_required": c.config.CheckRequired,
		"ablation": c.config.Ablation, "budget_micro_usd": c.config.BudgetMicroUSD,
	})
	c.reindex(ctx, trunk)
	return c, nil
}

// Close announces the end of the run.
func (c *Coordinator) Close() {
	c.mu.RLock()
	trunk, agents := c.trunk, len(c.agents)
	c.mu.RUnlock()
	last, _ := c.ledger.Last()
	c.events.Append(events.RunEnd, "", nil, map[string]any{
		"arm": "dibs", "repo": c.repo, "branch": c.branch, "trunk": trunk,
		"agents": agents, "receipts": last.Seq,
		"claims_required": c.config.ClaimsRequired, "check_required": c.config.CheckRequired,
		"ablation": c.config.Ablation,
	})
}

// Run expires leases on time until ctx is done. Expiry does not depend on
// it: every operation, and every HTTP request, sweeps before it reads the
// table, against the clock. A host that freezes the process between
// requests loses nothing. Run only makes sure that the claim.expired event
// goes out when the lease ends and not when the next request arrives.
func (c *Coordinator) Run(ctx context.Context, every time.Duration) {
	ticker := time.NewTicker(every)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			c.table.Sweep()
		}
	}
}

// Sweep expires leases that have run out. Tests with a manual clock call it
// in place of Run.
func (c *Coordinator) Sweep() { c.table.Sweep() }

// observe turns the claim table's transitions into events. The table calls
// it with its lock held, so the events are in the order of the changes.
func (c *Coordinator) observe(tr claims.Transition) {
	switch tr.Kind {
	case claims.GrantedKind:
		data := map[string]any{"intent": tr.Intent, "lease_ms": c.lease.Milliseconds()}
		if tr.FromQueue {
			data["queued"] = true
		}
		if ms, ok := c.unblock(tr.Agent); ok {
			data["blocked_ms"] = ms
		}
		c.events.Append(events.ClaimGranted, tr.Agent, tr.Entities, data)
		for _, h := range tr.HeadsUp {
			// One note for each side of the pair. The event's agent is
			// the one being told, the entity is its own, and the data
			// names the neighbor and who holds it.
			c.events.Append(events.ClaimHeadsUp, tr.Agent, []string{h.Entity}, map[string]any{
				"coupled": h.Coupled, "holder": h.Agent, "intent": h.Intent,
			})
			c.events.Append(events.ClaimHeadsUp, h.Agent, []string{h.Coupled}, map[string]any{
				"coupled": h.Entity, "holder": tr.Agent, "intent": tr.Intent,
			})
		}
	case claims.DeniedKind:
		// A blocked spell starts at the first answer that is not a grant
		// and ends with the next claim.granted for the agent, which
		// carries its length as blocked_ms. Both ends are seen here,
		// under the table's lock, so a grant from the queue can never
		// slip in before the start.
		c.block(tr.Agent)
	case claims.QueuedKind:
		c.block(tr.Agent)
		c.events.Append(events.ClaimQueued, tr.Agent, tr.Entities, map[string]any{"intent": tr.Intent})
	case claims.ReleasedKind:
		c.events.Append(events.ClaimReleased, tr.Agent, tr.Entities, waitingData(tr))
	case claims.ExpiredKind:
		c.events.Append(events.ClaimExpired, tr.Agent, tr.Entities, waitingData(tr))
	}
}

// block starts a blocked spell for an agent that was denied or queued,
// unless one is already running.
func (c *Coordinator) block(agent string) {
	c.blockedMu.Lock()
	defer c.blockedMu.Unlock()
	if _, ok := c.blockedSince[agent]; !ok {
		c.blockedSince[agent] = c.now()
	}
}

// unblock ends the agent's blocked spell, if it has one, and returns its
// length in milliseconds.
func (c *Coordinator) unblock(agent string) (int64, bool) {
	c.blockedMu.Lock()
	defer c.blockedMu.Unlock()
	since, ok := c.blockedSince[agent]
	if !ok {
		return 0, false
	}
	delete(c.blockedSince, agent)
	return max(c.now().Sub(since).Milliseconds(), 0), true
}

// waitingData marks events about a queued request, whose entities were
// wanted and not held.
func waitingData(tr claims.Transition) any {
	if tr.Waiting {
		return map[string]any{"queued": true}
	}
	return nil
}

// reindex rebuilds the entity index from the trunk. If that fails, the old
// index stays in use and an event says so: stale suggestions are better
// than none, and claims do not depend on the index at all.
func (c *Coordinator) reindex(ctx context.Context, trunk string) {
	idx, err := c.core.Index(ctx, trunk)
	c.mu.Lock()
	c.trunk = trunk
	if err == nil {
		c.index = idx
		c.byID = make(map[string]core.Entity, len(idx.Entities))
		for _, e := range idx.Entities {
			c.byID[e.ID] = e
		}
	}
	stale := c.index.Rev
	c.mu.Unlock()
	if err != nil {
		c.events.Append(events.IndexError, "", nil, map[string]any{
			"trunk": trunk, "index_rev": stale, "error": err.Error(),
		})
		return
	}
	c.table.SetGraph(coupling.New(idx))
}

// Follow brings the coordinator up to the trunk branch as it is now. The
// gate moves the trunk and tells the coordinator, but the branch can also
// move without it: a person pushes, or an experiment merges with plain
// Git. A claim granted against an old trunk would tell its holder that a
// stale copy of the entity is current (PROTOCOL section 4), so every
// claim, map and health answer calls Follow first. Reading the branch is
// one git call; the index is rebuilt only when the branch moved.
func (c *Coordinator) Follow(ctx context.Context) {
	tip, err := c.gate.Trunk(ctx)
	if err != nil {
		return
	}
	c.mu.RLock()
	current := c.trunk
	c.mu.RUnlock()
	if tip == current || tip == c.gate.Advancing() {
		// Up to date, or the gate's own landing, which reindexes itself.
		return
	}
	c.followMu.Lock()
	defer c.followMu.Unlock()
	c.mu.RLock()
	current = c.trunk
	c.mu.RUnlock()
	if tip == current {
		return
	}
	c.reindex(ctx, tip)
	c.events.Append(events.TrunkMoved, "", nil, map[string]any{"trunk_before": current, "trunk": tip})
}

var agentName = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`)

// Joined is the answer to a join.
type Joined struct {
	Agent string `json:"agent"`
	Token string `json:"token"`
	Color int    `json:"color"`
}

// Join registers an agent and returns its bearer token. An empty name gets
// the next free "agent-N". The color is the agent's ordinal, counting from
// zero. A palette takes it modulo its size.
func (c *Coordinator) Join(name, model string) (Joined, error) {
	return c.join(name, model, false)
}

// JoinScripted registers an agent that is a script. Every event about it
// carries "scripted": true, so nobody mistakes it for a model at work.
func (c *Coordinator) JoinScripted(name, model string) (Joined, error) {
	return c.join(name, model, true)
}

func (c *Coordinator) join(name, model string, scripted bool) (Joined, error) {
	if len(model) > MaxText {
		return Joined{}, badRequest("model name is longer than %d bytes", MaxText)
	}
	raw := make([]byte, 32)
	if _, err := rand.Read(raw); err != nil {
		return Joined{}, err
	}
	token := hex.EncodeToString(raw)

	c.mu.Lock()
	if name == "" {
		for n := c.joined + 1; ; n++ {
			if name = fmt.Sprintf("agent-%d", n); c.agents[name] == nil {
				break
			}
		}
	} else if !agentName.MatchString(name) {
		c.mu.Unlock()
		return Joined{}, badRequest("agent name must be 1 to 64 letters, digits, dots, dashes or underscores")
	}
	if c.agents[name] != nil {
		c.mu.Unlock()
		return Joined{}, &Error{Code: AgentExists, Message: fmt.Sprintf("an agent named %q has already joined", name)}
	}
	agent := &Agent{Name: name, Model: model, Color: c.joined, Joined: c.now().UTC().Truncate(time.Millisecond), Scripted: scripted, seen: c.now()}
	c.joined++
	c.agents[name] = agent
	// Only a hash of the token is kept. A dump of the process memory or
	// of this map does not hand out working credentials.
	c.tokens[sha256.Sum256([]byte(token))] = name
	c.mu.Unlock()

	c.meter.SetModel(name, model)
	data := map[string]any{"name": name, "color": agent.Color, "model": model}
	if scripted {
		c.events.MarkScripted(name)
		data["scripted"] = true
	}
	c.events.Append(events.AgentJoin, name, nil, data)
	return Joined{Agent: name, Token: token, Color: agent.Color}, nil
}

// Authenticate returns the agent a bearer token belongs to. A valid token
// counts as activity and renews the agent's lease.
func (c *Coordinator) Authenticate(token string) (string, bool) {
	c.mu.Lock()
	name, ok := c.tokens[sha256.Sum256([]byte(token))]
	if ok {
		if a := c.agents[name]; a != nil {
			a.seen = c.now()
		}
	}
	c.mu.Unlock()
	if ok {
		c.table.Touch(name)
	}
	return name, ok
}

// Idle returns the agents that are not scripts and have made no request
// since before the cutoff, by name.
func (c *Coordinator) Idle(cutoff time.Time) []string {
	c.mu.RLock()
	defer c.mu.RUnlock()
	var out []string
	for name, a := range c.agents {
		if !a.Scripted && a.seen.Before(cutoff) {
			out = append(out, name)
		}
	}
	sort.Strings(out)
	return out
}

// Agents returns everyone who has joined and not left, by color.
func (c *Coordinator) Agents() []Agent {
	c.mu.RLock()
	defer c.mu.RUnlock()
	out := make([]Agent, 0, len(c.agents))
	for _, a := range c.agents {
		out = append(out, *a)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Color < out[j].Color })
	return out
}

// Leave removes an agent and releases everything it holds.
func (c *Coordinator) Leave(name string) ([]string, error) {
	released, err := c.table.Leave(name)
	if err != nil {
		return nil, landingError(err)
	}
	c.mu.Lock()
	agent := c.agents[name]
	delete(c.agents, name)
	for hash, owner := range c.tokens {
		if owner == name {
			delete(c.tokens, hash)
		}
	}
	c.mu.Unlock()
	if agent == nil {
		return released, nil
	}
	c.meter.Forget(name)
	c.unblock(name)
	c.events.Append(events.AgentLeave, name, nil, map[string]any{"name": name, "color": agent.Color, "model": agent.Model})
	return released, nil
}

func landingError(err error) error {
	if errors.Is(err, claims.ErrLanding) {
		return &Error{Code: LandingInProgress, Message: "one of the agent's commits is going through the gate, wait for it to finish"}
	}
	return err
}

// Holder says who has dibs on an entity.
type Holder struct {
	Agent   string    `json:"agent"`
	Intent  string    `json:"intent"`
	Expires time.Time `json:"expires"`
	// Via is the claimed entity when it is not the entity asked about: a
	// claim on the whole file covers everything in the file.
	Via string `json:"via,omitempty"`
}

// MapEntity is an entity of the index with its holder, if any.
type MapEntity struct {
	core.Entity
	Holder *Holder `json:"holder"`
}

// Map is the seating chart.
type Map struct {
	// Trunk is the commit of the trunk and Branch its name.
	Trunk  string `json:"trunk"`
	Branch string `json:"branch"`
	// IndexRev is the commit the entities were read from. It differs
	// from Trunk only after a failed index rebuild.
	IndexRev string `json:"index_rev"`
	// Seq is the number of the newest event when the chart was drawn. A
	// reader that follows the event stream from there misses nothing. It
	// may see a change twice, once here and once as an event.
	Seq      uint64           `json:"seq"`
	LeaseMS  int64            `json:"lease_ms"`
	Entities []MapEntity      `json:"entities"`
	Edges    []core.Edge      `json:"edges"`
	Holders  []claims.Claim   `json:"holders"`
	Queue    []claims.Waiting `json:"queue"`
	Agents   []Agent          `json:"agents"`
}

// MapQuery narrows the seating chart. The zero value is the whole chart.
type MapQuery struct {
	// Path keeps entities whose path starts with it.
	Path string
	// Name keeps entities with this name, or whose qualified name ends
	// in "."+Name, the way the command line resolves short forms.
	Name string
	// Held keeps only entities somebody holds, directly or through their
	// file.
	Held bool
}

func (q MapQuery) keeps(e core.Entity) bool {
	if !strings.HasPrefix(e.Path, q.Path) {
		return false
	}
	if q.Name != "" && e.Name != q.Name && !strings.HasSuffix(e.Name, "."+q.Name) {
		return false
	}
	return true
}

// Map returns the seating chart. With a prefix, only entities whose path
// starts with it are listed, with the edges and holders that touch them.
func (c *Coordinator) Map(prefix string) Map {
	return c.MapOf(MapQuery{Path: prefix})
}

// MapOf returns the part of the seating chart the query asks for: the
// entities it keeps, the edges between two kept entities (all edges that
// touch a kept entity when only Path is set), and the holders under Path.
// On a large repository the whole chart is tens of megabytes; a client
// that wants one name or the held entities asks for just those.
func (c *Coordinator) MapOf(q MapQuery) Map {
	prefix := q.Path
	// The event number is read first, so that it is never ahead of the
	// claims that follow.
	seq := c.events.Seq()
	all := c.table.Snapshot()
	queue := c.table.Queue()

	c.mu.RLock()
	defer c.mu.RUnlock()
	m := Map{
		Trunk: c.trunk, Branch: c.branch, IndexRev: c.index.Rev, Seq: seq, LeaseMS: c.lease.Milliseconds(),
		Entities: []MapEntity{}, Edges: []core.Edge{}, Holders: []claims.Claim{}, Queue: queue, Agents: []Agent{},
	}
	byEntity := make(map[string]claims.Claim, len(all))
	for _, cl := range all {
		byEntity[cl.Entity] = cl
		if strings.HasPrefix(entity.Path(cl.Entity), prefix) {
			m.Holders = append(m.Holders, cl)
		}
	}
	kept := map[string]bool{}
	for _, e := range c.index.Entities {
		if !q.keeps(e) {
			continue
		}
		me := MapEntity{Entity: e}
		if me.Refs == nil {
			me.Refs = []string{}
		}
		cl, held := byEntity[e.ID]
		if !held {
			cl, held = byEntity[entity.File(e.Path)]
		}
		if held {
			me.Holder = holderOf(e.ID, cl)
		} else if q.Held {
			continue
		}
		kept[e.ID] = true
		m.Entities = append(m.Entities, me)
	}
	narrow := q.Name != "" || q.Held
	for _, edge := range c.index.Edges {
		if narrow {
			if kept[edge.From] && kept[edge.To] {
				m.Edges = append(m.Edges, edge)
			}
			continue
		}
		if strings.HasPrefix(entity.Path(edge.From), prefix) || strings.HasPrefix(entity.Path(edge.To), prefix) {
			m.Edges = append(m.Edges, edge)
		}
	}
	for _, a := range c.agents {
		m.Agents = append(m.Agents, *a)
	}
	sort.Slice(m.Agents, func(i, j int) bool { return m.Agents[i].Color < m.Agents[j].Color })
	return m
}

func holderOf(id string, cl claims.Claim) *Holder {
	h := &Holder{Agent: cl.Agent, Intent: cl.Intent, Expires: cl.Expires}
	if cl.Entity != id {
		h.Via = cl.Entity
	}
	return h
}

// Who is the answer to "who has this entity".
type Who struct {
	Entity string  `json:"entity"`
	Holder *Holder `json:"holder"`
	// Inside lists the claims on entities of the file, when the question
	// was about a whole file.
	Inside []claims.Claim `json:"inside,omitempty"`
}

// Who returns the holder of one entity.
func (c *Coordinator) Who(id string) (Who, error) {
	if _, _, _, err := entity.Parse(id); err != nil {
		return Who{}, badRequest("%v", err)
	}
	w := Who{Entity: id}
	if cl, ok := c.table.Covering(id); ok {
		w.Holder = holderOf(id, cl)
	}
	if entity.IsFile(id) {
		for _, cl := range c.table.Inside(entity.Path(id)) {
			if cl.Entity != id {
				w.Inside = append(w.Inside, cl)
			}
		}
	}
	return w, nil
}

// GrantedEntity is one entity of a granted claim.
type GrantedEntity struct {
	ID string `json:"id"`
	// BodyHash is the hash of the entity's text on the trunk, which the
	// agent must be working from. It is null for an entity that does not
	// exist on the trunk yet.
	BodyHash *string `json:"body_hash"`
}

// Claimed is the answer to a claim request. Outcome says which of the
// fields below are set.
type Claimed struct {
	Outcome claims.Outcome
	LeaseMS int64

	// Granted: the entities with their trunk versions, the trunk commit
	// they are from, when the lease runs out, and who holds coupled
	// entities.
	Entities []GrantedEntity
	Trunk    string
	IndexRev string
	Expires  time.Time
	HeadsUp  []claims.HeadsUp

	// Denied and queued: what is in the way.
	Holders []claims.Blocker
	// Denied: free entities near the contested ones.
	Suggestions []string
	// Denied: Conflict when another agent is in the way, BudgetExhausted
	// when the run has spent its budget.
	Reason string
	// Queued: the place in line, from 1.
	Position int
}

// Reasons for a denied claim.
const (
	Conflict        = "conflict"
	BudgetExhausted = "budget_exhausted"
)

// Claim asks for dibs on the entities, all or nothing. With wait, a request
// that cannot be granted is queued, and Claim then blocks for up to patience
// in case the entities come free. Calling it again with the same entities
// keeps the place in the queue.
func (c *Coordinator) Claim(ctx context.Context, agent string, entities []string, intent string, wait bool, patience time.Duration) (Claimed, error) {
	if len(entities) == 0 {
		return Claimed{}, badRequest("name at least one entity")
	}
	if len(entities) > MaxEntities {
		return Claimed{}, badRequest("more than %d entities in one request", MaxEntities)
	}
	if len(intent) > MaxText {
		return Claimed{}, badRequest("intent is longer than %d bytes", MaxText)
	}
	for _, id := range entities {
		if _, _, _, err := entity.Parse(id); err != nil {
			return Claimed{}, badRequest("%v", err)
		}
	}

	if c.budget.exhausted() {
		// Work that has not started does not start. Claims already held
		// stay, so that paid-for work can still land.
		out := Claimed{Outcome: claims.Denied, Reason: BudgetExhausted, LeaseMS: c.lease.Milliseconds(), Holders: []claims.Blocker{}, Suggestions: []string{}}
		c.events.Append(events.ClaimDenied, agent, entities, map[string]any{
			"intent": intent, "reason": BudgetExhausted, "holders": out.Holders, "suggestions": out.Suggestions,
		})
		return out, nil
	}
	c.Follow(ctx)
	res := c.table.Request(agent, entities, intent, wait)
	if res.Outcome == claims.Queued && patience > 0 {
		// A long poll must end well before the lease does, or the
		// waiting itself would let the place in the queue run out.
		patience = min(patience, c.lease/2)
		timer := time.NewTimer(patience)
		defer timer.Stop()
		select {
		case <-res.Done:
		case <-timer.C:
		case <-ctx.Done():
		}
		var ok bool
		if res, ok = c.table.Resume(agent, res, intent); !ok {
			return Claimed{}, &Error{Code: RequestWithdrawn, Message: "the request was given up while it waited: the agent released it, asked for something else or left"}
		}
	}

	out := Claimed{Outcome: res.Outcome, LeaseMS: c.lease.Milliseconds()}
	switch res.Outcome {
	case claims.Granted:
		c.mu.RLock()
		out.Trunk, out.IndexRev = c.trunk, c.index.Rev
		for _, cl := range res.Claims {
			ge := GrantedEntity{ID: cl.Entity}
			if e, ok := c.byID[cl.Entity]; ok && e.BodyHash != "" {
				hash := e.BodyHash
				ge.BodyHash = &hash
			}
			out.Entities = append(out.Entities, ge)
		}
		c.mu.RUnlock()
		out.Expires = res.Claims[0].Expires
		out.HeadsUp = res.HeadsUp
		if out.HeadsUp == nil {
			out.HeadsUp = []claims.HeadsUp{}
		}
	case claims.Denied:
		out.Holders, out.Suggestions, out.Reason = res.Blockers, res.Suggestions, Conflict
		if out.Suggestions == nil {
			out.Suggestions = []string{}
		}
		c.events.Append(events.ClaimDenied, agent, entities, map[string]any{
			"intent": intent, "reason": Conflict, "holders": out.Holders, "suggestions": out.Suggestions,
		})
	case claims.Queued:
		out.Holders, out.Position = res.Blockers, res.Position
	}
	return out, nil
}

// Release gives back entities and returns the ones that were held.
func (c *Coordinator) Release(agent string, entities []string) ([]string, error) {
	if len(entities) == 0 {
		return nil, badRequest("name at least one entity")
	}
	released, err := c.table.Release(agent, entities)
	if err != nil {
		return nil, landingError(err)
	}
	if released == nil {
		released = []string{}
	}
	return released, nil
}

// Land takes a commit through the gate. The error is a *gate.Rejection when
// the gate turns the commit down.
func (c *Coordinator) Land(ctx context.Context, agent, commit string, keep bool) (*gate.Landed, error) {
	if commit == "" {
		return nil, badRequest("name the commit to land")
	}
	return c.gate.Land(ctx, gate.Request{Agent: agent, Commit: commit, Keep: keep})
}

// Cost stores the cumulative counters an agent harness reports.
func (c *Coordinator) Cost(agent string, cumulative receipt.Cost) error {
	if len(cumulative.Model) > MaxText {
		return badRequest("model name is longer than %d bytes", MaxText)
	}
	for name, n := range map[string]uint64{
		"input_tokens": cumulative.InputTokens, "output_tokens": cumulative.OutputTokens,
		"cache_read_tokens": cumulative.CacheReadTokens, "micro_usd": cumulative.MicroUSD, "wall_ms": cumulative.WallMS,
	} {
		// A receipt cannot carry a larger integer, so the counter is
		// refused here and not when the agent lands.
		if n > receipt.MaxSafeInteger {
			return badRequest("%s is larger than %d", name, uint64(receipt.MaxSafeInteger))
		}
	}
	stored := c.meter.Report(agent, cumulative)
	c.events.Append(events.CostSample, agent, nil, stored)
	if state, changed := c.budget.report(agent, cumulative.MicroUSD); changed && state.BudgetMicroUSD > 0 {
		c.events.Append(events.BudgetUpdate, agent, nil, state)
	}
	return nil
}

// Budget is the state of the run budget.
type Budget struct {
	BudgetMicroUSD    uint64 `json:"budget_micro_usd"`
	SpentMicroUSD     uint64 `json:"spent_micro_usd"`
	RemainingMicroUSD uint64 `json:"remaining_micro_usd"`
	Exhausted         bool   `json:"exhausted"`
	// ByAgent is what each agent has spent, including agents that left.
	ByAgent map[string]uint64 `json:"by_agent"`
}

// budget adds up what every agent reports. Reports are cumulative per
// agent; a report lower than the one before means the agent's harness
// started over, and what it had spent is kept.
type budget struct {
	mu    sync.Mutex
	limit uint64
	base  map[string]uint64
	last  map[string]uint64
}

func (b *budget) report(agent string, cumulative uint64) (Budget, bool) {
	b.mu.Lock()
	defer b.mu.Unlock()
	prev, seen := b.last[agent]
	if seen && cumulative < prev {
		b.base[agent] += prev
	}
	b.last[agent] = cumulative
	return b.state(), !seen || cumulative != prev
}

func (b *budget) state() Budget {
	out := Budget{BudgetMicroUSD: b.limit, ByAgent: map[string]uint64{}}
	for agent, n := range b.last {
		out.ByAgent[agent] = b.base[agent] + n
		out.SpentMicroUSD += b.base[agent] + n
	}
	if b.limit > 0 {
		out.Exhausted = out.SpentMicroUSD >= b.limit
		if !out.Exhausted {
			out.RemainingMicroUSD = b.limit - out.SpentMicroUSD
		}
	}
	return out
}

func (b *budget) exhausted() bool {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.limit > 0 && b.state().Exhausted
}

// Budget returns the state of the run budget.
func (c *Coordinator) Budget() Budget {
	c.budget.mu.Lock()
	defer c.budget.mu.Unlock()
	return c.budget.state()
}

// Edited is the answer to an edit report.
type Edited struct {
	Allowed bool   `json:"allowed"`
	Entity  string `json:"entity"`
	// Holder is who has the entity when the edit is not allowed, or null
	// when nobody has it.
	Holder *Holder `json:"holder,omitempty"`
}

// Edit records an edit by an agent, reported by its edit hook, and says
// whether the agent has dibs on the entity. An empty entity means the edit
// is outside every named entity, which is the whole-file entity.
func (c *Coordinator) Edit(agent, path, id string, added, removed int) (Edited, error) {
	if path == "" && id == "" {
		return Edited{}, badRequest("name the path or the entity that was edited")
	}
	if id == "" {
		id = entity.File(path)
	}
	idPath, _, _, err := entity.Parse(id)
	if err != nil {
		return Edited{}, badRequest("%v", err)
	}
	if path == "" {
		path = idPath
	}
	if added < 0 || removed < 0 {
		return Edited{}, badRequest("line counts cannot be negative")
	}
	data := map[string]any{"path": path, "entity": id, "added": added, "removed": removed}
	out := Edited{Entity: id}
	// The verdict and its event are one step for the claim table. Without
	// that, a lease could run out between the two and the log would show
	// an edit that was allowed on an entity nobody holds.
	c.table.Decide(agent, []string{id}, func(missing []claims.Blocker) {
		if len(missing) == 0 {
			out.Allowed = true
			c.events.Append(events.Edit, agent, []string{id}, data)
			return
		}
		data["holder"] = nil
		if b := missing[0]; b.Agent != "" {
			out.Holder = &Holder{Agent: b.Agent, Intent: b.Intent, Expires: b.Expires, Via: b.Via}
			data["holder"] = b.Agent
		}
		c.events.Append(events.EditBlocked, agent, []string{id}, data)
	})
	return out, nil
}

// Receipts returns the ledger entries after seq, as stored.
func (c *Coordinator) Receipts(after uint64) [][]byte {
	return c.ledger.Raw(after)
}

// PublicKey is the key that receipts are verified with.
type PublicKey struct {
	Alg       string `json:"alg"`
	KeyID     string `json:"key_id"`
	PublicKey string `json:"public_key"`
}

// PublicKey returns the ledger's verification key, base64 encoded.
func (c *Coordinator) PublicKey() PublicKey {
	signer := c.ledger.Signer()
	return PublicKey{Alg: "ed25519", KeyID: signer.KeyID(), PublicKey: base64.StdEncoding.EncodeToString(signer.PublicKey())}
}

// Config is how the coordinator was set up, as /v1/healthz reports it and
// run.start records it.
type Config struct {
	Branch  string `json:"branch"`
	Check   string `json:"check"`
	LeaseMS int64  `json:"lease_ms"`
	// ClaimsRequired is false under --no-claims: the gate lands commits
	// whether or not the agent holds dibs on what they change.
	ClaimsRequired bool `json:"claims_required"`
	// CheckRequired is false under --no-gate: commits land without the
	// check.
	CheckRequired bool `json:"check_required"`
	// Ablation names the switches in one word: "none", "no-claims",
	// "no-gate" or "no-claims,no-gate".
	Ablation string `json:"ablation"`
	// BudgetMicroUSD is the run budget, zero for none.
	BudgetMicroUSD uint64 `json:"budget_micro_usd"`
}

func ablation(skipClaims, skipCheck bool) string {
	switch {
	case skipClaims && skipCheck:
		return "no-claims,no-gate"
	case skipClaims:
		return "no-claims"
	case skipCheck:
		return "no-gate"
	}
	return "none"
}

// Config returns the coordinator's setup.
func (c *Coordinator) Config() Config { return c.config }

// Health is a liveness report.
type Health struct {
	OK       bool   `json:"ok"`
	Trunk    string `json:"trunk"`
	Seq      uint64 `json:"seq"`
	Receipts uint64 `json:"receipts"`
	Config   Config `json:"config"`
}

// Health reports that the coordinator is up, with the trunk commit, the
// newest event number and the number of receipts.
func (c *Coordinator) Health() Health {
	c.mu.RLock()
	trunk := c.trunk
	c.mu.RUnlock()
	last, _ := c.ledger.Last()
	return Health{OK: true, Trunk: trunk, Seq: c.events.Seq(), Receipts: last.Seq, Config: c.config}
}

// Stats summarizes the run so far from its events: blocked time per agent,
// queue wait and check time per landing. Spells still open are measured to
// now.
func (c *Coordinator) Stats() (stats.Summary, error) {
	c.statsMu.Lock()
	defer c.statsMu.Unlock()
	for {
		recs, err := c.events.Since(c.fold.Seq(), 1024)
		if err != nil {
			return stats.Summary{}, err
		}
		if len(recs) == 0 {
			break
		}
		for _, rec := range recs {
			if err := c.fold.AddJSON(rec.JSON); err != nil {
				return stats.Summary{}, err
			}
		}
	}
	return c.fold.Summary(c.now()), nil
}
