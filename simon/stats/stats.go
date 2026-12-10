// Package stats turns an event log into the numbers that say whether the
// coordination cost anything: how long agents spent blocked after a denial,
// how long landings waited for their turn at the gate and how long the check
// took.
//
// Everything is computed from events alone, so a live server and a recorded
// events.jsonl give the same numbers for the same run.
package stats

import (
	"encoding/json"
	"sort"
	"time"

	"github.com/KarthikSubramanian07/Dibs/simon/events"
)

// MaxLandings is how many recent landings a summary lists one by one.
const MaxLandings = 200

const timestampStyle = "2006-01-02T15:04:05.000Z"

// Distribution summarizes a set of durations in milliseconds. Percentiles
// are nearest-rank.
type Distribution struct {
	Count int   `json:"count"`
	Total int64 `json:"total"`
	Max   int64 `json:"max"`
	P50   int64 `json:"p50"`
	P90   int64 `json:"p90"`
}

func distribution(samples []int64) Distribution {
	d := Distribution{Count: len(samples)}
	if len(samples) == 0 {
		return d
	}
	sorted := append([]int64(nil), samples...)
	sort.Slice(sorted, func(i, j int) bool { return sorted[i] < sorted[j] })
	for _, v := range sorted {
		d.Total += v
	}
	d.Max = sorted[len(sorted)-1]
	rank := func(p int) int64 { return sorted[(p*len(sorted)+99)/100-1] }
	d.P50, d.P90 = rank(50), rank(90)
	return d
}

// Agent is what one agent spent waiting and doing.
type Agent struct {
	Agent  string `json:"agent"`
	Grants int    `json:"grants"`
	// Denials and Queued count answers that were not grants.
	Denials int `json:"denials"`
	Queued  int `json:"queued"`
	// BlockedMS is the sum of the blocked spells that ended in a grant:
	// each runs from the first denial or queued answer to the agent's
	// next granted claim. BlockedSpells counts them.
	BlockedMS     int64 `json:"blocked_ms"`
	BlockedSpells int   `json:"blocked_spells"`
	// BlockedNowMS is the length so far of a spell that has not ended,
	// measured to the time of the summary. Zero when the agent is not
	// blocked.
	BlockedNowMS int64 `json:"blocked_now_ms"`
	Landed       int   `json:"landed"`
	Rejected     int   `json:"rejected"`
	// QueueWaitMS and CheckMS are sums over the agent's landings.
	QueueWaitMS int64 `json:"queue_wait_ms"`
	CheckMS     int64 `json:"check_ms"`
	// MicroUSD is the newest cumulative cost the agent reported.
	MicroUSD uint64 `json:"micro_usd"`
}

// Landing is one verdict of the gate.
type Landing struct {
	Seq         uint64 `json:"seq"`
	TS          string `json:"ts"`
	Agent       string `json:"agent"`
	Commit      string `json:"commit"`
	Outcome     string `json:"outcome"` // "landed" or "rejected"
	Reason      string `json:"reason,omitempty"`
	QueueWaitMS int64  `json:"queue_wait_ms"`
	GateMS      int64  `json:"gate_ms"`
	CheckMS     *int64 `json:"check_ms"`
}

// Summary is the answer of GET /v1/stats.
type Summary struct {
	// Seq is the newest event the summary covers.
	Seq uint64 `json:"seq"`
	// At is the time the open spells were measured to.
	At     string  `json:"at"`
	Agents []Agent `json:"agents"`
	// Blocked, QueueWait and Check summarize every finished spell and
	// every landing that got its turn.
	Blocked   Distribution `json:"blocked_ms"`
	QueueWait Distribution `json:"queue_wait_ms"`
	Check     Distribution `json:"check_ms"`
	Landed    int          `json:"landed"`
	// Rejected counts rejections by reason.
	Rejected map[string]int `json:"rejected"`
	// Landings lists the newest verdicts, oldest first.
	Landings []Landing `json:"landings"`
	// Budget is the newest budget.update, or null for a run without a
	// budget.
	Budget *Budget `json:"budget"`
}

// Budget is the run budget as the newest budget.update reported it.
type Budget struct {
	BudgetMicroUSD    int64 `json:"budget_micro_usd"`
	SpentMicroUSD     int64 `json:"spent_micro_usd"`
	RemainingMicroUSD int64 `json:"remaining_micro_usd"`
	Exhausted         bool  `json:"exhausted"`
}

// Fold accumulates a summary one event at a time. It is not safe for
// concurrent use.
type Fold struct {
	seq       uint64
	lastTS    time.Time
	agents    map[string]*Agent
	open      map[string]time.Time
	blocked   []int64
	queueWait []int64
	check     []int64
	landed    int
	rejected  map[string]int
	landings  []Landing
	budget    *Budget
}

// New returns an empty fold.
func New() *Fold {
	return &Fold{agents: map[string]*Agent{}, open: map[string]time.Time{}, rejected: map[string]int{}}
}

// Seq is the newest event folded in.
func (f *Fold) Seq() uint64 { return f.seq }

func (f *Fold) agent(name string) *Agent {
	a := f.agents[name]
	if a == nil {
		a = &Agent{Agent: name}
		f.agents[name] = a
	}
	return a
}

// AddJSON folds one encoded event.
func (f *Fold) AddJSON(line []byte) error {
	var ev events.Event
	if err := json.Unmarshal(line, &ev); err != nil {
		return err
	}
	f.Add(ev)
	return nil
}

// Add folds one decoded event. Data is expected in the form encoding/json
// produces, maps and float64 numbers.
func (f *Fold) Add(ev events.Event) {
	f.seq = ev.Seq
	ts, err := time.Parse(timestampStyle, ev.TS)
	if err == nil {
		f.lastTS = ts
	}
	data, _ := ev.Data.(map[string]any)
	switch ev.Type {
	case events.RunStart:
		// Claims and spells live in memory and end with the process.
		f.open = map[string]time.Time{}
	case events.AgentJoin:
		f.agent(ev.Agent)
	case events.AgentLeave:
		delete(f.open, ev.Agent)
	case events.ClaimDenied, events.ClaimQueued:
		a := f.agent(ev.Agent)
		if ev.Type == events.ClaimDenied {
			a.Denials++
		} else {
			a.Queued++
		}
		if _, ok := f.open[ev.Agent]; !ok && err == nil {
			f.open[ev.Agent] = ts
		}
	case events.ClaimGranted:
		a := f.agent(ev.Agent)
		a.Grants++
		delete(f.open, ev.Agent)
		if v, ok := number(data, "blocked_ms"); ok {
			a.BlockedMS += v
			a.BlockedSpells++
			f.blocked = append(f.blocked, v)
		}
	case events.LandLanded, events.LandRejected:
		a := f.agent(ev.Agent)
		l := Landing{Seq: ev.Seq, TS: ev.TS, Agent: ev.Agent}
		l.Commit, _ = data["commit"].(string)
		l.QueueWaitMS, _ = number(data, "queue_wait_ms")
		l.GateMS, _ = number(data, "gate_ms")
		if v, ok := number(data, "check_ms"); ok {
			l.CheckMS = &v
			a.CheckMS += v
			f.check = append(f.check, v)
		}
		a.QueueWaitMS += l.QueueWaitMS
		f.queueWait = append(f.queueWait, l.QueueWaitMS)
		if ev.Type == events.LandLanded {
			l.Outcome = "landed"
			a.Landed++
			f.landed++
		} else {
			l.Outcome = "rejected"
			l.Reason, _ = data["reason"].(string)
			a.Rejected++
			f.rejected[l.Reason]++
		}
		f.landings = append(f.landings, l)
		if len(f.landings) > MaxLandings {
			f.landings = f.landings[len(f.landings)-MaxLandings:]
		}
	case events.BudgetUpdate:
		b := &Budget{}
		b.BudgetMicroUSD, _ = number(data, "budget_micro_usd")
		b.SpentMicroUSD, _ = number(data, "spent_micro_usd")
		b.RemainingMicroUSD, _ = number(data, "remaining_micro_usd")
		b.Exhausted = data["exhausted"] == true
		f.budget = b
	case events.CostSample:
		if v, ok := number(data, "micro_usd"); ok {
			f.agent(ev.Agent).MicroUSD = uint64(v)
		}
	}
}

// Summary returns the numbers so far, with open spells measured to at. A
// zero at means the time of the newest event.
func (f *Fold) Summary(at time.Time) Summary {
	if at.IsZero() {
		at = f.lastTS
	}
	s := Summary{
		Seq: f.seq, At: at.UTC().Format(timestampStyle),
		Agents:    make([]Agent, 0, len(f.agents)),
		Blocked:   distribution(f.blocked),
		QueueWait: distribution(f.queueWait),
		Check:     distribution(f.check),
		Landed:    f.landed,
		Rejected:  make(map[string]int, len(f.rejected)),
		Landings:  append([]Landing{}, f.landings...),
		Budget:    f.budget,
	}
	for k, v := range f.rejected {
		s.Rejected[k] = v
	}
	names := make([]string, 0, len(f.agents))
	for name := range f.agents {
		names = append(names, name)
	}
	sort.Strings(names)
	for _, name := range names {
		a := *f.agents[name]
		if since, ok := f.open[name]; ok {
			a.BlockedNowMS = max(at.Sub(since).Milliseconds(), 0)
		}
		s.Agents = append(s.Agents, a)
	}
	return s
}

// number reads an integer member of event data.
func number(data map[string]any, key string) (int64, bool) {
	switch v := data[key].(type) {
	case float64:
		return int64(v), true
	case int64:
		return v, true
	case int:
		return int64(v), true
	case json.Number:
		n, err := v.Int64()
		return n, err == nil
	}
	return 0, false
}
