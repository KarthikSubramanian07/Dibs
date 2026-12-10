package verify

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"sort"
	"sync"

	"github.com/KarthikSubramanian07/Dibs/experiments/replay/corpus/internal/gitx"
	"github.com/KarthikSubramanian07/Dibs/experiments/replay/corpus/internal/record"
)

// Options configure one verification run.
type Options struct {
	// Repo is the repository the corpus was extracted from and Rev the
	// revision that was extracted.
	Repo, Rev string
	// Corpus is the path of the merges.jsonl file.
	Corpus string
	// Sample is how many records to take from each class of merges (see
	// Pick). All checks every record instead.
	Sample int
	All    bool
	// Workers is the number of records checked at once.
	Workers int
}

// Problem lists what is wrong with one record.
type Problem struct {
	Index    int
	Merge    string
	Messages []string
}

// Report is the outcome of a verification run.
type Report struct {
	// Records is the number of lines in the corpus and Expected the number
	// of two-parent merges in the history. A full corpus has both equal.
	Records, Expected int
	// Checked is how many records were compared with git field by field.
	Checked int
	// Listing is empty when the corpus lists the right merges in the right
	// order, and says what is wrong otherwise.
	Listing string
	// Problems holds the records that disagree with git, in corpus order.
	Problems []Problem
}

// OK reports whether nothing was found wrong.
func (r *Report) OK() bool { return r.Listing == "" && len(r.Problems) == 0 }

// Run checks a corpus file against its repository.
func Run(ctx context.Context, opt Options) (*Report, error) {
	if opt.Workers < 1 {
		return nil, fmt.Errorf("workers must be at least 1, got %d", opt.Workers)
	}
	work, err := os.MkdirTemp("", "dibs-corpus-verify-")
	if err != nil {
		return nil, err
	}
	defer os.RemoveAll(work)
	ws, err := gitx.Open(ctx, opt.Repo, work)
	if err != nil {
		return nil, err
	}
	head, err := ws.ResolveCommit(ctx, opt.Rev)
	if err != nil {
		return nil, err
	}
	if err := ws.WriteCommitGraph(ctx, head); err != nil {
		return nil, err
	}
	checker, err := New(ctx, ws, head)
	if err != nil {
		return nil, err
	}
	expected, err := TwoParentMerges(ctx, ws, head)
	if err != nil {
		return nil, err
	}

	// First pass: read only the fields needed to choose a sample and to
	// check that the corpus lists the right commits in the right order.
	var headers []Header
	if err := eachLine(opt.Corpus, func(index int, line []byte) error {
		var h Header
		if err := json.Unmarshal(line, &h); err != nil {
			return fmt.Errorf("%s line %d: %w", opt.Corpus, index+1, err)
		}
		headers = append(headers, h)
		return nil
	}); err != nil {
		return nil, err
	}
	report := &Report{Records: len(headers), Expected: len(expected)}
	report.Listing = checkListing(headers, expected)

	chosen := make(map[int]bool)
	if opt.All {
		for i := range headers {
			chosen[i] = true
		}
	} else {
		for _, i := range Pick(headers, opt.Sample) {
			chosen[i] = true
		}
	}
	report.Checked = len(chosen)

	// Second pass: decode the chosen records in full and check them.
	type job struct {
		index int
		rec   *record.Record
	}
	jobs := make(chan job)
	var mu sync.Mutex
	var workers sync.WaitGroup
	for i := 0; i < opt.Workers; i++ {
		workers.Add(1)
		go func() {
			defer workers.Done()
			for j := range jobs {
				if messages := checker.Check(ctx, j.rec); len(messages) > 0 {
					mu.Lock()
					report.Problems = append(report.Problems, Problem{Index: j.index, Merge: j.rec.Merge, Messages: messages})
					mu.Unlock()
				}
			}
		}()
	}
	readErr := eachLine(opt.Corpus, func(index int, line []byte) error {
		if !chosen[index] {
			return nil
		}
		rec := new(record.Record)
		if err := json.Unmarshal(line, rec); err != nil {
			return fmt.Errorf("%s line %d: %w", opt.Corpus, index+1, err)
		}
		select {
		case jobs <- job{index, rec}:
			return nil
		case <-ctx.Done():
			return ctx.Err()
		}
	})
	close(jobs)
	workers.Wait()
	if readErr != nil {
		return nil, readErr
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	sort.Slice(report.Problems, func(a, b int) bool { return report.Problems[a].Index < report.Problems[b].Index })
	return report, nil
}

// checkListing compares the commits in the corpus with the two-parent
// merges of the history. A corpus cut short with --limit is a prefix.
func checkListing(headers []Header, expected []string) string {
	if len(headers) > len(expected) {
		return fmt.Sprintf("corpus has %d records, the history has only %d two-parent merges", len(headers), len(expected))
	}
	for i, h := range headers {
		if h.Merge != expected[i] {
			return fmt.Sprintf("record %d is merge %s, history order has %s there", i, h.Merge, expected[i])
		}
	}
	return ""
}

// eachLine calls fn for every newline-terminated line of a file. Corpus
// lines can be many megabytes long, so no line length limit applies.
func eachLine(path string, fn func(index int, line []byte) error) error {
	file, err := os.Open(path)
	if err != nil {
		return err
	}
	defer file.Close()
	reader := bufio.NewReaderSize(file, 1<<20)
	for index := 0; ; index++ {
		line, err := reader.ReadBytes('\n')
		if errors.Is(err, io.EOF) {
			if len(line) > 0 {
				return fmt.Errorf("%s: last line has no newline, the file is incomplete", path)
			}
			return nil
		}
		if err != nil {
			return err
		}
		if err := fn(index, line); err != nil {
			return err
		}
	}
}
