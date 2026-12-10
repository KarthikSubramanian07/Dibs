// Package extract turns the merge history of a git repository into a merge
// corpus: one JSON line per two-parent merge commit, in history order.
package extract

import (
	"bufio"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"hash"
	"io"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/KarthikSubramanian07/Dibs/experiments/replay/corpus/internal/gitx"
	"github.com/KarthikSubramanian07/Dibs/experiments/replay/corpus/internal/record"
)

// File names inside the output directory.
const (
	CorpusFile  = "merges.jsonl"
	PartialFile = "merges.jsonl.partial"
	StateFile   = "merges.jsonl.partial.state"
	SummaryFile = "summary.json"
	WorkDir     = "work.git"
)

// Options configure one extraction.
type Options struct {
	// Repo is the source repository. Out is the directory that receives
	// the corpus, the summary and the temporary workspace.
	Repo, Out string
	// Name is stored in every record. Rev selects the history to walk.
	Name, Rev string
	// Workers is the number of merges processed at once.
	Workers int
	// Limit stops after that many two-parent merges when it is positive.
	Limit int
	// Force discards an existing corpus instead of refusing to run.
	Force bool
	// KeepWork leaves the workspace in place after a finished run, so that
	// the trees named by auto_tree can still be read.
	KeepWork bool
	// Command and Extractor are recorded in the summary: the command line
	// of this run and the commit the extractor was built from.
	Command, Extractor string
	// Progress receives one line every few seconds. It may be nil.
	Progress io.Writer
}

// ErrInterrupted is returned when the context ends before the corpus is
// complete. The partial file is kept and the next run continues from it.
var ErrInterrupted = errors.New("interrupted before the corpus was complete; run the same command again to resume")

// Run extracts the corpus. It is safe to stop it at any point: the records
// are written in order to a partial file, and a later run with the same
// options checks that file against the history and continues after the last
// complete record.
func Run(ctx context.Context, opt Options) (*Summary, error) {
	summary, err := run(ctx, opt)
	if err != nil && ctx.Err() != nil {
		// Whatever failed, it failed because the run was told to stop.
		return nil, ErrInterrupted
	}
	return summary, err
}

func run(ctx context.Context, opt Options) (*Summary, error) {
	started := time.Now()
	if opt.Workers < 1 {
		return nil, fmt.Errorf("workers must be at least 1, got %d", opt.Workers)
	}
	if err := os.MkdirAll(opt.Out, 0o755); err != nil {
		return nil, err
	}
	final := filepath.Join(opt.Out, CorpusFile)
	partial := filepath.Join(opt.Out, PartialFile)
	statePath := filepath.Join(opt.Out, StateFile)
	summaryPath := filepath.Join(opt.Out, SummaryFile)
	if opt.Force {
		for _, p := range []string{final, partial, statePath, summaryPath} {
			if err := os.Remove(p); err != nil && !errors.Is(err, os.ErrNotExist) {
				return nil, err
			}
		}
	} else if _, err := os.Stat(final); err == nil {
		return nil, fmt.Errorf("%s already exists; pass --force to extract it again", final)
	}

	ws, err := gitx.Open(ctx, opt.Repo, filepath.Join(opt.Out, WorkDir))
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
	all, err := listMerges(ctx, ws, head)
	if err != nil {
		return nil, err
	}
	mainline, err := listMainline(ctx, ws, head)
	if err != nil {
		return nil, err
	}

	counts := Counts{MergesTotal: len(all)}
	merges := make([]Merge, 0, len(all))
	for _, m := range all {
		if len(m.Parents) != 2 {
			counts.OctopusSkipped++
			continue
		}
		merges = append(merges, m)
	}
	if opt.Limit > 0 && opt.Limit < len(merges) {
		merges = merges[:opt.Limit]
	}

	if err := checkState(partial, statePath, ws.Version()); err != nil {
		return nil, err
	}
	out, err := openPartial(partial, opt.Name, merges, &counts)
	if err != nil {
		return nil, err
	}
	resumed := counts.Records
	todo := merges[resumed:]

	tasks := make([]task[*record.Record], 0, opt.Workers)
	var closers []func()
	defer func() {
		for _, c := range closers {
			c()
		}
	}()
	for i := 0; i < opt.Workers && i < len(todo); i++ {
		w, err := newWorker(ws, opt.Name, mainline)
		if err != nil {
			_ = out.close()
			return nil, err
		}
		closers = append(closers, w.close)
		tasks = append(tasks, func(ctx context.Context, index int) (*record.Record, error) {
			return w.extract(ctx, todo[index])
		})
	}

	progress := newProgress(opt.Progress, opt.Name, len(merges), resumed)
	runErr := runOrdered(ctx, len(todo), 16*opt.Workers, tasks, func(_ int, r *record.Record) error {
		if err := out.append(r); err != nil {
			return err
		}
		counts.add(r)
		progress.tick(counts.Records)
		return nil
	})
	if err := out.close(); err != nil && runErr == nil {
		runErr = err
	}
	if runErr != nil {
		return nil, runErr
	}

	if err := os.Rename(partial, final); err != nil {
		return nil, err
	}
	if err := os.Remove(statePath); err != nil {
		return nil, err
	}
	summary := &Summary{
		Repo:           opt.Name,
		Source:         ws.Source(),
		Rev:            opt.Rev,
		Head:           head,
		Limit:          opt.Limit,
		Counts:         counts,
		ExtractedAt:    time.Now().UTC().Format(record.DateLayout),
		Command:        opt.Command,
		Extractor:      opt.Extractor,
		GitVersion:     ws.Version(),
		Workers:        opt.Workers,
		WallSeconds:    float64(time.Since(started).Milliseconds()) / 1000,
		ResumedRecords: resumed,
		CorpusBytes:    out.size,
		CorpusSHA256:   hex.EncodeToString(out.hash.Sum(nil)),
	}
	if err := summary.write(summaryPath); err != nil {
		return nil, err
	}
	if !opt.KeepWork {
		if err := os.RemoveAll(ws.Dir()); err != nil {
			return nil, err
		}
	}
	progress.done(counts.Records)
	return summary, nil
}

// worker owns the git processes that one goroutine talks to.
type worker struct {
	ws       *gitx.Workspace
	repo     string
	mainline map[string]bool
	cat      *gitx.CatFile
	diff     *gitx.DiffTree
	merge    *gitx.MergeTree
}

func newWorker(ws *gitx.Workspace, repo string, mainline map[string]bool) (*worker, error) {
	cat, err := ws.CatFile()
	if err != nil {
		return nil, err
	}
	diff, err := ws.DiffTree()
	if err != nil {
		_ = cat.Close()
		return nil, err
	}
	return &worker{ws: ws, repo: repo, mainline: mainline, cat: cat, diff: diff, merge: ws.MergeTree()}, nil
}

// close stops the worker's processes. Their exit status carries no
// information once every answer has been read.
func (w *worker) close() {
	_ = w.cat.Close()
	_ = w.diff.Close()
	_ = w.merge.Close()
}

// extract builds the record for one two-parent merge.
func (w *worker) extract(ctx context.Context, m Merge) (*record.Record, error) {
	p1, p2 := m.Parents[0], m.Parents[1]
	bases, err := w.ws.MergeBases(ctx, p1, p2)
	if err != nil {
		return nil, fmt.Errorf("merge %s: %w", m.OID, err)
	}
	r := &record.Record{
		Repo:     w.repo,
		Merge:    m.OID,
		P1:       p1,
		P2:       p2,
		Bases:    len(bases),
		Date:     m.Date,
		Subject:  m.Subject,
		Mainline: w.mainline[m.OID],
		Git:      record.GitMerge{MergeTree: m.Tree},
	}

	// With no common ancestor every file of each parent counts as added,
	// which is the diff against the empty tree.
	baseTree := w.ws.EmptyTree()
	if len(bases) > 0 {
		r.Base = &bases[0]
		if baseTree, err = w.cat.Tree(bases[0]); err != nil {
			return nil, fmt.Errorf("merge %s: %w", m.OID, err)
		}
	}
	var s sides
	for _, d := range []struct {
		commit string
		into   *[]gitx.RawChange
	}{{p1, &s.ours}, {p2, &s.theirs}} {
		tree, err := w.cat.Tree(d.commit)
		if err != nil {
			return nil, fmt.Errorf("merge %s: %w", m.OID, err)
		}
		if *d.into, err = w.diff.Diff(baseTree, tree); err != nil {
			return nil, fmt.Errorf("merge %s: %w", m.OID, err)
		}
	}
	if s.merged, err = w.diff.Diff(baseTree, m.Tree); err != nil {
		return nil, fmt.Errorf("merge %s: %w", m.OID, err)
	}

	// A pair that git cannot merge at all is recorded, not fatal: one odd
	// merge in tens of thousands should not cost the whole corpus.
	var conflicts []string
	res, err := w.merge.Merge(p1, p2)
	if err != nil {
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		r.Git.Error = err.Error()
	} else {
		conflicts = res.Conflicts
		r.Git.Clean = res.Clean
		r.Git.AutoTree = &res.Tree
		r.Git.MatchesAuto = res.Clean && res.Tree == m.Tree
	}
	r.Git.ConflictFiles = cleanPaths(conflicts)

	// The same merge once more, now with the .gitattributes of the first
	// parent applied. It is stored only where it changes the outcome.
	failure := ""
	withAttr, err := w.ws.MergeOnce(ctx, p1, p2, p1)
	if err != nil {
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		failure = err.Error()
	}
	r.Git.Attributes = record.NewAttrMerge(&r.Git, withAttr.Clean, withAttr.Tree, cleanPaths(withAttr.Conflicts), failure, m.Tree)

	r.Ours = changes(s.ours)
	r.Theirs = changes(s.theirs)
	r.Both = bothChanged(s, conflicts)
	return r, nil
}

// checkState guards a resume against the one thing the records themselves
// cannot show: which git produced them. Merge results can differ between
// git releases, and a corpus must not mix them. The state file names the
// git version of the run that started the partial file. A partial file
// with a missing or different state is refused.
func checkState(partial, statePath, gitVersion string) error {
	want := []byte(gitVersion + "\n")
	info, err := os.Stat(partial)
	if errors.Is(err, os.ErrNotExist) || (err == nil && info.Size() == 0) {
		return os.WriteFile(statePath, want, 0o644)
	}
	if err != nil {
		return err
	}
	got, err := os.ReadFile(statePath)
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	if !bytes.Equal(got, want) {
		return fmt.Errorf("%s was started with %q, this run uses %q; pass --force to start over",
			partial, strings.TrimSpace(string(got)), gitVersion)
	}
	return nil
}

// output appends records to the partial file and keeps a running hash of
// everything in it.
type output struct {
	file *os.File
	buf  *bufio.Writer
	hash hash.Hash
	size int64
	// unflushed counts records since the last flush. Flushing often keeps
	// the loss small if the process is killed without warning.
	unflushed int
}

// openPartial opens the partial file for appending. If an earlier run left
// records in it, they are checked against the expected merges, counted, and
// kept. Anything after the last complete, matching record is cut off.
func openPartial(path, repo string, merges []Merge, counts *Counts) (*output, error) {
	file, err := os.OpenFile(path, os.O_RDWR|os.O_CREATE, 0o644)
	if err != nil {
		return nil, err
	}
	out := &output{file: file, hash: sha256.New()}
	reader := bufio.NewReaderSize(file, 1<<20)
	for counts.Records < len(merges) {
		line, err := reader.ReadBytes('\n')
		if err != nil {
			if errors.Is(err, io.EOF) {
				break // no newline: the record was cut short
			}
			_ = file.Close()
			return nil, err
		}
		var r record.Record
		want := merges[counts.Records]
		if json.Unmarshal(line, &r) != nil || r.Repo != repo || r.Merge != want.OID ||
			r.P1 != want.Parents[0] || r.P2 != want.Parents[1] {
			break
		}
		counts.add(&r)
		out.hash.Write(line)
		out.size += int64(len(line))
	}
	if err := file.Truncate(out.size); err != nil {
		_ = file.Close()
		return nil, err
	}
	if _, err := file.Seek(out.size, io.SeekStart); err != nil {
		_ = file.Close()
		return nil, err
	}
	out.buf = bufio.NewWriterSize(file, 1<<20)
	return out, nil
}

func (o *output) append(r *record.Record) error {
	line, err := r.Marshal()
	if err != nil {
		return err
	}
	if bytes.IndexByte(line, '\n') != len(line)-1 {
		return fmt.Errorf("record for %s does not encode to one line", r.Merge)
	}
	if _, err := o.buf.Write(line); err != nil {
		return err
	}
	o.hash.Write(line)
	o.size += int64(len(line))
	if o.unflushed++; o.unflushed >= 64 {
		o.unflushed = 0
		return o.buf.Flush()
	}
	return nil
}

func (o *output) close() error {
	flushErr := o.buf.Flush()
	syncErr := o.file.Sync()
	closeErr := o.file.Close()
	return errors.Join(flushErr, syncErr, closeErr)
}

// progress prints how far a run is. It writes at most one line every two
// seconds so that a log of a long run stays short.
type progress struct {
	w       io.Writer
	name    string
	total   int
	resumed int
	started time.Time
	last    time.Time
}

func newProgress(w io.Writer, name string, total, resumed int) *progress {
	now := time.Now()
	p := &progress{w: w, name: name, total: total, resumed: resumed, started: now, last: now}
	if w != nil && resumed > 0 {
		fmt.Fprintf(w, "%s: resuming after %d of %d merges\n", name, resumed, total)
	}
	return p
}

func (p *progress) tick(done int) {
	if p.w == nil || time.Since(p.last) < 2*time.Second {
		return
	}
	p.last = time.Now()
	rate := float64(done-p.resumed) / time.Since(p.started).Seconds()
	fmt.Fprintf(p.w, "%s: %d of %d merges, %.0f per second\n", p.name, done, p.total, rate)
}

func (p *progress) done(records int) {
	if p.w != nil {
		fmt.Fprintf(p.w, "%s: wrote %d merges in %s\n", p.name, records, time.Since(p.started).Round(time.Millisecond))
	}
}
