package extract

import (
	"bytes"
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/KarthikSubramanian07/Dibs/experiments/replay/corpus/internal/testrepo"
)

func mustRead(t *testing.T, path string) []byte {
	t.Helper()
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	return data
}

func TestRun(t *testing.T) {
	repo := testrepo.Build(t)
	ctx := context.Background()
	options := func(out string) Options {
		return Options{Repo: repo.Dir, Out: out, Name: "synthetic", Rev: "HEAD", Workers: 4, Command: "test"}
	}

	// The reference: one uninterrupted run.
	refDir := t.TempDir()
	ref, err := Run(ctx, options(refDir))
	if err != nil {
		t.Fatal(err)
	}
	want := mustRead(t, filepath.Join(refDir, CorpusFile))
	lines := bytes.SplitAfter(want, []byte("\n"))
	lines = lines[:len(lines)-1]
	if len(lines) != 20 || ref.Counts.Records != 20 {
		t.Fatalf("reference run wrote %d lines and counted %d records, want 20", len(lines), ref.Counts.Records)
	}

	// resume starts from a partial file with the given content and checks
	// that the finished corpus is byte for byte the reference.
	resume := func(t *testing.T, partial []byte, wantResumed int) {
		t.Helper()
		dir := t.TempDir()
		if err := os.WriteFile(filepath.Join(dir, PartialFile), partial, 0o644); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dir, StateFile), []byte(ref.GitVersion+"\n"), 0o644); err != nil {
			t.Fatal(err)
		}
		got, err := Run(ctx, options(dir))
		if err != nil {
			t.Fatal(err)
		}
		if data := mustRead(t, filepath.Join(dir, CorpusFile)); !bytes.Equal(data, want) {
			t.Errorf("resumed corpus differs from an uninterrupted run (%d bytes, want %d)", len(data), len(want))
		}
		if got.ResumedRecords != wantResumed {
			t.Errorf("resumed after %d records, want %d", got.ResumedRecords, wantResumed)
		}
		if got.Counts != ref.Counts || got.CorpusSHA256 != ref.CorpusSHA256 || got.CorpusBytes != ref.CorpusBytes {
			t.Errorf("summary after resume:\n got %+v %s\nwant %+v %s", got.Counts, got.CorpusSHA256, ref.Counts, ref.CorpusSHA256)
		}
		for _, name := range []string{PartialFile, StateFile} {
			if _, err := os.Stat(filepath.Join(dir, name)); !os.IsNotExist(err) {
				t.Errorf("%s is still there after a finished run: %v", name, err)
			}
		}
	}

	t.Run("resume after a clean stop", func(t *testing.T) {
		resume(t, bytes.Join(lines[:7], nil), 7)
	})
	t.Run("resume after a record cut in half", func(t *testing.T) {
		cut := append(bytes.Join(lines[:7], nil), lines[7][:len(lines[7])/2]...)
		resume(t, cut, 7)
	})
	t.Run("resume drops records that do not match the history", func(t *testing.T) {
		swapped := append(bytes.Join(lines[:4], nil), lines[5]...)
		swapped = append(swapped, lines[4]...)
		resume(t, swapped, 4)
	})
	t.Run("resume drops records of another repository name", func(t *testing.T) {
		other := bytes.ReplaceAll(bytes.Join(lines[:7], nil), []byte(`"repo":"synthetic"`), []byte(`"repo":"other"`))
		resume(t, other, 0)
	})
	t.Run("resume from a complete partial file", func(t *testing.T) {
		resume(t, want, 20)
	})
	t.Run("resume ignores records past the end of the history", func(t *testing.T) {
		resume(t, append(bytes.Clone(want), lines[0]...), 20)
	})

	t.Run("resume refuses records written by another git version", func(t *testing.T) {
		for name, state := range map[string][]byte{"other version": []byte("git version 0.99\n"), "no state file": nil} {
			dir := t.TempDir()
			if err := os.WriteFile(filepath.Join(dir, PartialFile), bytes.Join(lines[:7], nil), 0o644); err != nil {
				t.Fatal(err)
			}
			if state != nil {
				if err := os.WriteFile(filepath.Join(dir, StateFile), state, 0o644); err != nil {
					t.Fatal(err)
				}
			}
			if _, err := Run(ctx, options(dir)); err == nil || !strings.Contains(err.Error(), "--force") {
				t.Errorf("%s: got %v, want a refusal that points to --force", name, err)
			}
			opt := options(dir)
			opt.Force = true
			if got, err := Run(ctx, opt); err != nil || got.ResumedRecords != 0 {
				t.Errorf("%s: forced run: %+v, %v", name, got, err)
			}
			if data := mustRead(t, filepath.Join(dir, CorpusFile)); !bytes.Equal(data, want) {
				t.Errorf("%s: forced run produced a different corpus", name)
			}
		}
	})

	t.Run("a cancelled run reports the interruption and can be resumed", func(t *testing.T) {
		dir := t.TempDir()
		cancelled, cancel := context.WithCancel(ctx)
		cancel()
		opt := options(dir)
		if _, err := Run(cancelled, opt); !errors.Is(err, ErrInterrupted) {
			t.Fatalf("got %v, want ErrInterrupted", err)
		}
		if _, err := os.Stat(filepath.Join(dir, CorpusFile)); !os.IsNotExist(err) {
			t.Fatalf("an interrupted run left a finished corpus: %v", err)
		}
		if _, err := Run(ctx, opt); err != nil {
			t.Fatal(err)
		}
		if data := mustRead(t, filepath.Join(dir, CorpusFile)); !bytes.Equal(data, want) {
			t.Error("the corpus after an interruption differs from an uninterrupted run")
		}
	})

	t.Run("worker count does not change the output", func(t *testing.T) {
		for _, workers := range []int{1, 2, 7} {
			dir := t.TempDir()
			opt := options(dir)
			opt.Workers = workers
			if _, err := Run(ctx, opt); err != nil {
				t.Fatal(err)
			}
			if data := mustRead(t, filepath.Join(dir, CorpusFile)); !bytes.Equal(data, want) {
				t.Errorf("%d workers: corpus differs from the run with 4 workers", workers)
			}
		}
	})

	t.Run("limit keeps the oldest merges", func(t *testing.T) {
		dir := t.TempDir()
		opt := options(dir)
		opt.Limit = 5
		got, err := Run(ctx, opt)
		if err != nil {
			t.Fatal(err)
		}
		if data := mustRead(t, filepath.Join(dir, CorpusFile)); !bytes.Equal(data, bytes.Join(lines[:5], nil)) {
			t.Error("a limited corpus is not a prefix of the full corpus")
		}
		if got.Limit != 5 || got.Counts.Records != 5 || got.Counts.MergesTotal != 21 || got.Counts.OctopusSkipped != 1 {
			t.Errorf("summary of a limited run: limit %d, counts %+v", got.Limit, got.Counts)
		}
	})

	t.Run("an older revision gives a shorter history", func(t *testing.T) {
		var conflictMerge string
		for _, line := range strings.Split(repo.Git("log", "--format=%H%x09%s"), "\n") {
			if oid, subject, _ := strings.Cut(line, "\t"); subject == testrepo.Conflict {
				conflictMerge = oid
			}
		}
		dir := t.TempDir()
		opt := options(dir)
		opt.Rev = conflictMerge
		got, err := Run(ctx, opt)
		if err != nil {
			t.Fatal(err)
		}
		if got.Head != conflictMerge || got.Counts.Records != 2 || got.Counts.Mainline != 2 || got.Counts.GitConflicted != 1 {
			t.Errorf("history up to the conflicted merge: head %s, counts %+v", got.Head, got.Counts)
		}
		if data := mustRead(t, filepath.Join(dir, CorpusFile)); !bytes.Equal(data, bytes.Join(lines[:2], nil)) {
			t.Error("the corpus of an older revision is not the start of the full corpus")
		}
	})

	t.Run("a kept workspace can show what git produced", func(t *testing.T) {
		dir := t.TempDir()
		opt := options(dir)
		opt.KeepWork = true
		if _, err := Run(ctx, opt); err != nil {
			t.Fatal(err)
		}
		work := filepath.Join(dir, WorkDir)
		for _, line := range lines {
			if !bytes.Contains(line, []byte(`"subject":"`+testrepo.Conflict+`"`)) {
				continue
			}
			_, rest, _ := bytes.Cut(line, []byte(`"auto_tree":"`))
			tree := string(rest[:40])
			text := repo.Git("--git-dir="+work, "cat-file", "blob", tree+":c.c")
			if !strings.Contains(text, "<<<<<<<") || !strings.Contains(text, "c.c line 5 from the topic") {
				t.Errorf("auto_tree of the conflicted merge should hold c.c with conflict markers, got:\n%s", text)
			}
		}
	})

	t.Run("force replaces a finished corpus", func(t *testing.T) {
		opt := options(refDir)
		if _, err := Run(ctx, opt); err == nil || !strings.Contains(err.Error(), "--force") {
			t.Fatalf("a second run into the same directory: %v", err)
		}
		opt.Force = true
		if _, err := Run(ctx, opt); err != nil {
			t.Fatal(err)
		}
		if data := mustRead(t, filepath.Join(refDir, CorpusFile)); !bytes.Equal(data, want) {
			t.Error("a forced run produced a different corpus")
		}
	})

	t.Run("bad options are rejected", func(t *testing.T) {
		opt := options(t.TempDir())
		opt.Workers = 0
		if _, err := Run(ctx, opt); err == nil {
			t.Error("zero workers accepted")
		}
		opt = options(t.TempDir())
		opt.Rev = "no-such-branch"
		if _, err := Run(ctx, opt); err == nil || !strings.Contains(err.Error(), "no-such-branch") {
			t.Errorf("unknown revision: %v", err)
		}
	})
}

func TestRunOnHistoryWithoutMerges(t *testing.T) {
	repo := testrepo.New(t)
	repo.Write("a.c", testrepo.Lines("a", 3))
	repo.Commit("Only commit")
	dir := t.TempDir()
	got, err := Run(context.Background(), Options{Repo: repo.Dir, Out: dir, Name: "linear", Rev: "HEAD", Workers: 4})
	if err != nil {
		t.Fatal(err)
	}
	if got.Counts != (Counts{}) {
		t.Errorf("counts for a history without merges: %+v", got.Counts)
	}
	if data := mustRead(t, filepath.Join(dir, CorpusFile)); len(data) != 0 {
		t.Errorf("corpus should be empty, got %d bytes", len(data))
	}
}
