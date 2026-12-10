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

// Settle returns what a receipt for the agent should carry, the cost since
// its last landing and the number of rejections since then, and starts the
// next period.
func (m *Meter) Settle(agent string) (receipt.Cost, uint64) {
	m.mu.Lock()
	defer m.mu.Unlock()
	now, before := m.latest[agent], m.settled[agent]
	delta := receipt.Cost{
		Model:           now.Model,
		InputTokens:     since(now.InputTokens, before.InputTokens),
		OutputTokens:    since(now.OutputTokens, before.OutputTokens),
		CacheReadTokens: since(now.CacheReadTokens, before.CacheReadTokens),
		MicroUSD:        since(now.MicroUSD, before.MicroUSD),
		WallMS:          since(now.WallMS, before.WallMS),
	}
	rejected := m.rejected[agent]
	m.settled[agent] = now
	delete(m.rejected, agent)
	return delta, rejected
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
