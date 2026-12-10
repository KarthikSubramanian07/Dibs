// Package cost keeps the token and money counters that agents report and
// turns them into the per-landing cost on a receipt.
//
// An agent harness posts cumulative counters. A receipt carries the
// difference between the counters now and the counters at the agent's last
// landing, so the costs on an agent's receipts add up to what it reported.
package cost

import (
	"sync"

	"github.com/KarthikSubramanian07/Dibs/maitred/receipt"
)

// Meter tracks the counters of every agent. It is safe for concurrent use.
type Meter struct {
	mu       sync.Mutex
	latest   map[string]receipt.Cost // newest cumulative counters
	settled  map[string]receipt.Cost // cumulative counters at the last landing
	rejected map[string]uint64       // rejections since the last landing
}

// NewMeter returns an empty meter.
func NewMeter() *Meter {
	return &Meter{
		latest:   map[string]receipt.Cost{},
		settled:  map[string]receipt.Cost{},
		rejected: map[string]uint64{},
	}
}

// SetModel records the model an agent runs on, for agents that land before
// they report any counters.
func (m *Meter) SetModel(agent, model string) {
	m.mu.Lock()
	defer m.mu.Unlock()
	c := m.latest[agent]
	c.Model = model
	m.latest[agent] = c
}

// Report stores the cumulative counters of an agent. An empty model keeps
// the one already known.
func (m *Meter) Report(agent string, cumulative receipt.Cost) receipt.Cost {
	m.mu.Lock()
	defer m.mu.Unlock()
	if cumulative.Model == "" {
		cumulative.Model = m.latest[agent].Model
	}
	m.latest[agent] = cumulative
	return cumulative
}

// Reject counts one landing that the pass rejected.
func (m *Meter) Reject(agent string) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.rejected[agent]++
}

// Bill is what the next receipt of an agent should carry.
type Bill struct {
	// Cost is what the agent spent since its last landing.
	Cost receipt.Cost
	// RejectedBefore counts the landings the pass rejected since then.
	RejectedBefore uint64
	// through is the cumulative reading the bill runs up to.
	through receipt.Cost
}

// Bill works out the next receipt's cost without closing the period. The
// pass asks for the bill before it moves the trunk and calls Paid once the
// receipt exists, so a landing that fails late loses nothing.
func (m *Meter) Bill(agent string) Bill {
	m.mu.Lock()
	defer m.mu.Unlock()
	now, before := m.latest[agent], m.settled[agent]
	return Bill{
		Cost: receipt.Cost{
			Model:           now.Model,
			InputTokens:     since(now.InputTokens, before.InputTokens),
			OutputTokens:    since(now.OutputTokens, before.OutputTokens),
			CacheReadTokens: since(now.CacheReadTokens, before.CacheReadTokens),
			MicroUSD:        since(now.MicroUSD, before.MicroUSD),
			WallMS:          since(now.WallMS, before.WallMS),
		},
		RejectedBefore: m.rejected[agent],
		through:        now,
	}
}

// Paid starts the next period after a bill went onto a receipt. Counters
// reported after the bill was drawn up belong to the next receipt.
func (m *Meter) Paid(agent string, bill Bill) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.settled[agent] = bill.through
	delete(m.rejected, agent)
}

// Forget drops everything known about an agent that has left.
func (m *Meter) Forget(agent string) {
	m.mu.Lock()
	defer m.mu.Unlock()
	delete(m.latest, agent)
	delete(m.settled, agent)
	delete(m.rejected, agent)
}

// since is the growth of a cumulative counter. A counter that went down was
// restarted by the harness, and everything it shows now is new.
func since(now, before uint64) uint64 {
	if now < before {
		return now
	}
	return now - before
}
