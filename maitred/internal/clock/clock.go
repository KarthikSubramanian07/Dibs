// Package clock provides a clock that only moves when a test tells it to.
package clock

import (
	"sync"
	"time"
)

// Manual is a clock for tests. It is safe for concurrent use.
type Manual struct {
	mu sync.Mutex
	t  time.Time
}

// NewManual returns a clock set to a fixed moment.
func NewManual() *Manual {
	return &Manual{t: time.Date(2026, 12, 10, 8, 0, 0, 0, time.UTC)}
}

// Now returns the current time of the clock.
func (m *Manual) Now() time.Time {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.t
}

// Advance moves the clock forward.
func (m *Manual) Advance(d time.Duration) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.t = m.t.Add(d)
}
