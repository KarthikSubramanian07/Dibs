package pass

import (
	"context"
	"sync"
)

// turnstile lets one landing through at a time, in arrival order. A plain
// mutex would also serialize landings, but it does not promise an order, and
// the protocol does.
type turnstile struct {
	mu      sync.Mutex
	busy    bool
	waiting []chan struct{}
}

// enter blocks until it is the caller's turn or ctx is done.
func (t *turnstile) enter(ctx context.Context) error {
	t.mu.Lock()
	if !t.busy {
		t.busy = true
		t.mu.Unlock()
		return nil
	}
	ch := make(chan struct{})
	t.waiting = append(t.waiting, ch)
	t.mu.Unlock()

	select {
	case <-ch:
		return nil
	case <-ctx.Done():
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	for i, w := range t.waiting {
		if w == ch {
			t.waiting = append(t.waiting[:i], t.waiting[i+1:]...)
			return ctx.Err()
		}
	}
	// The turn was handed over at the same moment the caller gave up.
	// It is the caller's now, so pass it on.
	t.passOn()
	return ctx.Err()
}

// leave ends the caller's turn.
func (t *turnstile) leave() {
	t.mu.Lock()
	defer t.mu.Unlock()
	t.passOn()
}

func (t *turnstile) passOn() {
	if len(t.waiting) == 0 {
		t.busy = false
		return
	}
	next := t.waiting[0]
	t.waiting = t.waiting[1:]
	close(next)
}
