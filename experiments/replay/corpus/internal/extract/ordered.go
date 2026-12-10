package extract

import (
	"context"
	"sync"
)

// task computes the result for one index. Each worker has its own task,
// bound to that worker's git processes.
type task[T any] func(ctx context.Context, index int) (T, error)

// runOrdered computes results for the indexes [0, n) on one goroutine per
// task and hands them to emit in index order, whatever order they finish in.
//
// At most window indexes are in flight or waiting to be emitted at any time.
// That bounds memory when one slow index holds back many finished ones, and
// it is what lets the output file be a plain prefix of the final file at
// every moment, which is what makes a run resumable.
//
// It returns the first error from a task or from emit, or the context's
// error if the context ended first. Results already emitted stay emitted.
func runOrdered[T any](ctx context.Context, n, window int, tasks []task[T], emit func(index int, value T) error) error {
	if window < len(tasks) {
		window = len(tasks)
	}
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()

	type result struct {
		index int
		value T
		err   error
	}
	jobs := make(chan int)
	results := make(chan result, len(tasks))
	slots := make(chan struct{}, window)

	var workers sync.WaitGroup
	for _, run := range tasks {
		workers.Add(1)
		go func() {
			defer workers.Done()
			for index := range jobs {
				value, err := run(ctx, index)
				results <- result{index, value, err}
			}
		}()
	}
	go func() {
		defer close(jobs)
		for index := 0; index < n && ctx.Err() == nil; index++ {
			select {
			case slots <- struct{}{}:
			case <-ctx.Done():
				return
			}
			select {
			case jobs <- index:
			case <-ctx.Done():
				return
			}
		}
	}()
	go func() {
		workers.Wait()
		close(results)
	}()

	pending := make(map[int]T)
	next := 0
	var failure error
	for r := range results {
		if failure != nil {
			continue // drain so that the workers can exit
		}
		if r.err != nil {
			failure = r.err
			cancel()
			continue
		}
		pending[r.index] = r.value
		for {
			value, ok := pending[next]
			if !ok {
				break
			}
			delete(pending, next)
			if err := emit(next, value); err != nil {
				failure = err
				cancel()
				break
			}
			next++
			<-slots
		}
	}
	if failure != nil {
		return failure
	}
	if next < n {
		return ctx.Err()
	}
	return nil
}
