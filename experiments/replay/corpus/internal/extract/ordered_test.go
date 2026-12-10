package extract

import (
	"context"
	"errors"
	"math/rand"
	"sync/atomic"
	"testing"
	"testing/quick"
	"time"
)

// TestRunOrderedProperty checks, for random sizes, worker counts, windows
// and finishing orders, that every index is emitted exactly once, in order,
// with its own value, and that the window bounds the work in flight.
func TestRunOrderedProperty(t *testing.T) {
	property := func(seed int64, sizeRaw, workersRaw, windowRaw uint8) bool {
		n := int(sizeRaw) % 120
		workers := int(workersRaw)%8 + 1
		window := int(windowRaw)%24 + 1
		limit := window
		if limit < workers {
			limit = workers
		}
		// Delays are fixed up front so that tasks need no shared generator.
		rng := rand.New(rand.NewSource(seed))
		delays := make([]time.Duration, n)
		for i := range delays {
			delays[i] = time.Duration(rng.Intn(300)) * time.Microsecond
		}

		var inFlight, peak atomic.Int64
		tasks := make([]task[int], workers)
		for w := range tasks {
			tasks[w] = func(_ context.Context, index int) (int, error) {
				now := inFlight.Add(1)
				for {
					old := peak.Load()
					if now <= old || peak.CompareAndSwap(old, now) {
						break
					}
				}
				time.Sleep(delays[index])
				return index * 7, nil
			}
		}
		next := 0
		ordered := true
		err := runOrdered(context.Background(), n, window, tasks, func(index, value int) error {
			if index != next || value != index*7 {
				ordered = false
			}
			next++
			inFlight.Add(-1)
			return nil
		})
		return err == nil && ordered && next == n && peak.Load() <= int64(limit)
	}
	if err := quick.Check(property, &quick.Config{MaxCount: 60}); err != nil {
		t.Error(err)
	}
}

func TestRunOrderedStopsAtFirstError(t *testing.T) {
	boom := errors.New("boom")
	tasks := make([]task[int], 4)
	for w := range tasks {
		tasks[w] = func(_ context.Context, index int) (int, error) {
			if index == 37 {
				return 0, boom
			}
			return index, nil
		}
	}
	var emitted []int
	err := runOrdered(context.Background(), 500, 8, tasks, func(index, _ int) error {
		emitted = append(emitted, index)
		return nil
	})
	if !errors.Is(err, boom) {
		t.Fatalf("got %v, want the task's error", err)
	}
	if len(emitted) > 37 {
		t.Errorf("%d results were emitted, index 37 failed", len(emitted))
	}
	for i, index := range emitted {
		if index != i {
			t.Fatalf("emitted %v, want a prefix of the indexes", emitted)
		}
	}
}

func TestRunOrderedReturnsEmitError(t *testing.T) {
	full := errors.New("disk full")
	calls := 0
	err := runOrdered(context.Background(), 100, 4, []task[int]{
		func(_ context.Context, index int) (int, error) { return index, nil },
	}, func(index, _ int) error {
		calls++
		if index == 10 {
			return full
		}
		return nil
	})
	if !errors.Is(err, full) || calls != 11 {
		t.Errorf("got %v after %d emits, want the emit error after 11", err, calls)
	}
}

func TestRunOrderedCancel(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	tasks := make([]task[int], 3)
	for w := range tasks {
		tasks[w] = func(_ context.Context, index int) (int, error) {
			time.Sleep(100 * time.Microsecond)
			return index, nil
		}
	}
	var emitted []int
	err := runOrdered(ctx, 100000, 6, tasks, func(index, _ int) error {
		emitted = append(emitted, index)
		if index == 25 {
			cancel()
		}
		return nil
	})
	if !errors.Is(err, context.Canceled) {
		t.Fatalf("got %v, want context.Canceled", err)
	}
	// Work already handed out may still finish, so a few more results can
	// follow index 25, but nowhere near the hundred thousand asked for.
	if len(emitted) < 26 || len(emitted) > 1000 {
		t.Errorf("%d results emitted; the run was cancelled at index 25", len(emitted))
	}
	for i, index := range emitted {
		if index != i {
			t.Fatalf("emitted %v, want a prefix of the indexes", emitted)
		}
	}
}

func TestRunOrderedEmpty(t *testing.T) {
	err := runOrdered(context.Background(), 0, 4, []task[int]{}, func(int, int) error {
		t.Error("emit called for an empty run")
		return nil
	})
	if err != nil {
		t.Errorf("empty run: %v", err)
	}
}
