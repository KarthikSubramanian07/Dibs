package main

import (
	"bytes"
	"context"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"sort"
	"strings"
	"testing"
	"time"

	"github.com/KarthikSubramanian07/Dibs/experiments/replay/corpus/internal/extract"
	"github.com/KarthikSubramanian07/Dibs/experiments/replay/corpus/internal/record"
	"github.com/KarthikSubramanian07/Dibs/experiments/replay/corpus/internal/testrepo"
)

// want is what the synthetic history was written to produce for one merge.
type want struct {
	clean, matches, mainline bool
	bases                    int
	conflicts                []string
	both                     []string
	// attr is the outcome with .gitattributes applied, where it differs.
	attr *wantAttr
}

type wantAttr struct {
	clean, matches bool
	conflicts      []string
}

// scenarios lists every two-parent merge of the synthetic history by its
// subject. The octopus merge is absent on purpose.
var scenarios = map[string]want{
	testrepo.Clean:        {clean: true, matches: true, mainline: true, bases: 1, both: []string{"a.c"}},
	testrepo.Conflict:     {mainline: true, bases: 1, conflicts: []string{"c.c"}, both: []string{"c.c"}},
	testrepo.HandEdited:   {clean: true, mainline: true, bases: 1, both: []string{"d.c"}},
	testrepo.Cross1:       {clean: true, matches: true, mainline: true, bases: 1},
	testrepo.Cross2:       {clean: true, matches: true, bases: 1},
	testrepo.Cross3:       {clean: true, matches: true, mainline: true, bases: 2, both: []string{"z.c"}},
	testrepo.AddAdd:       {mainline: true, bases: 1, conflicts: []string{"new.c"}, both: []string{"new.c"}},
	testrepo.DeleteModify: {mainline: true, bases: 1, conflicts: []string{"e.c"}, both: []string{"e.c"}},
	testrepo.ModifyDelete: {mainline: true, bases: 1, conflicts: []string{"k.c"}, both: []string{"k.c"}},
	testrepo.Unrelated:    {clean: true, matches: true, mainline: true, bases: 0},
	testrepo.BackMerge:    {clean: true, matches: true, bases: 1, both: []string{"long.c"}},
	testrepo.LongTopic:    {clean: true, matches: true, mainline: true, bases: 1},
	testrepo.Modes:        {clean: true, matches: true, mainline: true, bases: 1, both: []string{"mode.txt", "run.sh"}},
	testrepo.OddPath:      {mainline: true, bases: 1, conflicts: []string{testrepo.OddPathName}, both: []string{testrepo.OddPathName}},
	testrepo.FastForward:  {clean: true, matches: true, mainline: true, bases: 1},
	testrepo.Gitlink:      {mainline: true, bases: 1, conflicts: []string{"sub"}, both: []string{"sub"}},
	testrepo.RenameModify: {clean: true, matches: true, mainline: true, bases: 1, both: []string{"old.c"}},
	testrepo.Identical:    {clean: true, matches: true, mainline: true, bases: 1},
	testrepo.Binary:       {mainline: true, bases: 1, conflicts: []string{"blob.bin"}, both: []string{"blob.bin"}},
	testrepo.MultiFile:    {mainline: true, bases: 1, conflicts: []string{"m1.c", "m3.c"}, both: []string{"m1.c", "m2.c", "m3.c"}},
	testrepo.UnionAttr: {mainline: true, bases: 1, conflicts: []string{"notes.txt"}, both: []string{"notes.txt"},
		attr: &wantAttr{clean: true, matches: true, conflicts: []string{}}},
	testrepo.NoMergeAttr: {clean: true, matches: true, mainline: true, bases: 1, both: []string{"data.txt"},
		attr: &wantAttr{conflicts: []string{"data.txt"}}},
	testrepo.LateAttr: {mainline: true, bases: 1, conflicts: []string{"late.txt"}, both: []string{"late.txt"}},
}

// corpus runs the command the way a user would and returns its exit status
// and what it printed.
func corpus(args ...string) (status int, stdout, stderr string) {
	var out, errOut bytes.Buffer
	status = run(context.Background(), append([]string{"corpus"}, args...), &out, &errOut)
	return status, out.String(), errOut.String()
}

func readCorpus(t *testing.T, path string) (lines [][]byte, records []record.Record) {
	t.Helper()
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	for _, line := range bytes.SplitAfter(data, []byte("\n")) {
		if len(line) == 0 {
			continue
		}
		var r record.Record
		if err := json.Unmarshal(line, &r); err != nil {
			t.Fatalf("corpus line is not JSON: %v\n%s", err, line)
		}
		lines = append(lines, line)
		records = append(records, r)
	}
	return lines, records
}

func TestSyntheticHistory(t *testing.T) {
	repo := testrepo.Build(t)
	objectsBefore := repo.Git("count-objects", "-v")
	out := t.TempDir()
	status, stdout, stderr := corpus("extract", "--repo", repo.Dir, "--out", out, "--name", "synthetic")
	if status != 0 {
		t.Fatalf("extract exited %d\n%s%s", status, stdout, stderr)
	}
	corpusPath := filepath.Join(out, extract.CorpusFile)
	lines, records := readCorpus(t, corpusPath)
	bySubject := make(map[string]*record.Record)
	for i := range records {
		bySubject[records[i].Subject] = &records[i]
	}

	t.Run("covers every two-parent merge once", func(t *testing.T) {
		if len(records) != len(scenarios) || len(bySubject) != len(scenarios) {
			t.Fatalf("got %d records with %d distinct subjects, want %d", len(records), len(bySubject), len(scenarios))
		}
		if bySubject[testrepo.Octopus] != nil {
			t.Error("the octopus merge is in the corpus")
		}
		for subject := range scenarios {
			if bySubject[subject] == nil {
				t.Errorf("no record for %q", subject)
			}
		}
	})
	if t.Failed() {
		t.FailNow() // the remaining checks look records up by subject
	}

	t.Run("records say what the scenarios were built to produce", func(t *testing.T) {
		for subject, w := range scenarios {
			r := bySubject[subject]
			if r == nil {
				continue
			}
			got := want{clean: r.Git.Clean, matches: r.Git.MatchesAuto, mainline: r.Mainline, bases: r.Bases,
				conflicts: r.Git.ConflictFiles}
			for _, b := range r.Both {
				got.both = append(got.both, b.Path)
			}
			if w.conflicts == nil {
				w.conflicts = []string{}
			}
			if a := r.Git.Attributes; a != nil {
				got.attr = &wantAttr{clean: a.Clean, matches: a.MatchesAuto, conflicts: a.ConflictFiles}
				if a.Error != "" || a.AutoTree == nil || (r.Git.AutoTree != nil && *a.AutoTree == *r.Git.AutoTree) {
					t.Errorf("%s: attributes block %+v next to plain tree %v", subject, a, r.Git.AutoTree)
				}
			}
			if !reflect.DeepEqual(got, w) {
				t.Errorf("%s:\n got %+v %+v\nwant %+v %+v", subject, got, got.attr, w, w.attr)
			}
			if r.Repo != "synthetic" || r.Git.Error != "" {
				t.Errorf("%s: repo %q, error %q", subject, r.Repo, r.Git.Error)
			}
		}
	})

	t.Run("every field agrees with manual git commands", func(t *testing.T) {
		o := newOracle(t, repo)
		for i := range records {
			o.check(&records[i])
		}
	})

	t.Run("records appear in history order", func(t *testing.T) {
		wantOrder := strings.Fields(repo.Git("rev-list", "--topo-order", "--reverse", "--min-parents=2", "--max-parents=2", "HEAD"))
		var got []string
		for _, r := range records {
			got = append(got, r.Merge)
		}
		if !reflect.DeepEqual(got, wantOrder) {
			t.Errorf("order differs from git rev-list:\n got %v\nwant %v", got, wantOrder)
		}
	})

	t.Run("special cases", func(t *testing.T) { checkSpecialCases(t, bySubject) })

	t.Run("lines follow the documented JSON shape", func(t *testing.T) {
		for _, line := range lines {
			if !bytes.HasPrefix(line, []byte(`{"repo":"synthetic","merge":"`)) || !bytes.HasSuffix(line, []byte("}\n")) {
				t.Errorf("unexpected line framing: %.60s", line)
			}
			var generic map[string]any
			if err := json.Unmarshal(line, &generic); err != nil {
				t.Fatal(err)
			}
			for _, key := range []string{"ours", "theirs", "both"} {
				if _, ok := generic[key].([]any); !ok {
					t.Errorf("%q is %T, want an array", key, generic[key])
				}
			}
			git := generic["git"].(map[string]any)
			if _, ok := git["conflict_files"].([]any); !ok {
				t.Errorf("git.conflict_files is %T, want an array", git["conflict_files"])
			}
			if _, present := generic["base"]; !present {
				t.Error("base is missing; it must be present, null when there is no merge base")
			}
		}
	})

	t.Run("summary counts match the scenarios", func(t *testing.T) {
		data, err := os.ReadFile(filepath.Join(out, extract.SummaryFile))
		if err != nil {
			t.Fatal(err)
		}
		var s extract.Summary
		if err := json.Unmarshal(data, &s); err != nil {
			t.Fatal(err)
		}
		wantCounts := extract.Counts{MergesTotal: len(scenarios) + 1, OctopusSkipped: 1, Records: len(scenarios)}
		for _, w := range scenarios {
			if w.mainline {
				wantCounts.Mainline++
			}
			if w.bases == 0 {
				wantCounts.NoBase++
			}
			if w.bases > 1 {
				wantCounts.MultiBase++
			}
			if w.clean {
				wantCounts.GitClean++
				if !w.matches {
					wantCounts.CleanHandEdited++
				}
			} else {
				wantCounts.GitConflicted++
			}
			if len(w.both) > 0 {
				wantCounts.WithBothChanged++
			}
			attr := wantAttr{clean: w.clean, matches: w.matches}
			if w.attr != nil {
				attr = *w.attr
				wantCounts.WithAttributes.Differ++
			}
			if attr.clean {
				wantCounts.WithAttributes.GitClean++
				if !attr.matches {
					wantCounts.WithAttributes.CleanHandEdited++
				}
			} else {
				wantCounts.WithAttributes.GitConflicted++
			}
		}
		if s.Counts != wantCounts {
			t.Errorf("counts:\n got %+v\nwant %+v", s.Counts, wantCounts)
		}
		if s.Repo != "synthetic" || s.Head != repo.Git("rev-parse", "HEAD") || s.Rev != "HEAD" {
			t.Errorf("summary identifies %q at %s (%s)", s.Repo, s.Head, s.Rev)
		}
		if !strings.HasPrefix(s.Command, "corpus extract --repo ") || !strings.Contains(s.GitVersion, "git version") || s.Extractor == "" {
			t.Errorf("provenance: command %q, git %q, extractor %q", s.Command, s.GitVersion, s.Extractor)
		}
		if _, err := time.Parse(record.DateLayout, s.ExtractedAt); err != nil {
			t.Errorf("extracted_at %q is not an ISO 8601 UTC time", s.ExtractedAt)
		}
		info, err := os.Stat(corpusPath)
		if err != nil {
			t.Fatal(err)
		}
		if s.CorpusBytes != info.Size() || len(s.CorpusSHA256) != 64 {
			t.Errorf("summary says %d bytes with hash %q, file has %d bytes", s.CorpusBytes, s.CorpusSHA256, info.Size())
		}
		if _, err := os.Stat(filepath.Join(out, extract.WorkDir)); !os.IsNotExist(err) {
			t.Errorf("the workspace was not removed after a finished run: %v", err)
		}
	})

	t.Run("the source repository gains no objects", func(t *testing.T) {
		if got := repo.Git("status", "--porcelain"); got != "" {
			t.Errorf("working tree changed:\n%s", got)
		}
		if got := repo.Git("count-objects", "-v"); got != objectsBefore {
			t.Errorf("object counts changed:\nbefore:\n%s\nafter:\n%s", objectsBefore, got)
		}
	})

	t.Run("verify accepts the corpus", func(t *testing.T) {
		status, stdout, stderr := corpus("verify", "--repo", repo.Dir, "--corpus", corpusPath, "--all")
		if status != 0 || !strings.Contains(stdout, "23 correct, 0 wrong") {
			t.Fatalf("verify exited %d\n%s%s", status, stdout, stderr)
		}
	})

	t.Run("verify rejects a corpus that was tampered with", func(t *testing.T) {
		tamper := func(name string, edit func([][]byte) [][]byte, wantText string) {
			t.Run(name, func(t *testing.T) {
				copied := make([][]byte, len(lines))
				for i := range lines {
					copied[i] = bytes.Clone(lines[i])
				}
				path := filepath.Join(t.TempDir(), "merges.jsonl")
				if err := os.WriteFile(path, bytes.Join(edit(copied), nil), 0o644); err != nil {
					t.Fatal(err)
				}
				status, stdout, _ := corpus("verify", "--repo", repo.Dir, "--corpus", path, "--all")
				if status != 1 || !strings.Contains(stdout, wantText) {
					t.Errorf("verify exited %d, output lacks %q:\n%s", status, wantText, stdout)
				}
			})
		}
		replaceIn := func(subject, old, new string) func([][]byte) [][]byte {
			return func(ls [][]byte) [][]byte {
				for i, l := range ls {
					if bytes.Contains(l, []byte(`"subject":"`+subject+`"`)) {
						if !bytes.Contains(l, []byte(old)) {
							t.Fatalf("%s: line has no %s", subject, old)
						}
						ls[i] = bytes.Replace(l, []byte(old), []byte(new), 1)
					}
				}
				return ls
			}
		}
		conflict := bySubject[testrepo.Conflict]
		tamper("flipped clean flag", replaceIn(testrepo.Conflict, `"clean":false`, `"clean":true`), "git.clean")
		tamper("wrong blob id", replaceIn(testrepo.Conflict, `"result":"`+*conflict.Both[0].Result, `"result":"`+*conflict.Both[0].Ours), "both[0]")
		tamper("wrong status", replaceIn(testrepo.Clean, `"status":"A"`, `"status":"M"`), "theirs[1]")
		tamper("wrong base count", replaceIn(testrepo.Cross3, `"bases":2`, `"bases":1`), "bases")
		tamper("wrong mainline flag", replaceIn(testrepo.Cross2, `"mainline":false`, `"mainline":true`), "mainline")
		tamper("wrong date", replaceIn(testrepo.Clean, `"date":"2023`, `"date":"2024`), "date")
		tamper("dropped conflict", replaceIn(testrepo.MultiFile, `"conflict_files":["m1.c","m3.c"]`, `"conflict_files":["m1.c"]`), "git.conflict_files")
		tamper("dropped attributes block", func(ls [][]byte) [][]byte {
			for i, l := range ls {
				if before, rest, ok := bytes.Cut(l, []byte(`,"attributes":{`)); ok && bytes.Contains(l, []byte(testrepo.UnionAttr)) {
					_, after, _ := bytes.Cut(rest, []byte(`}`))
					ls[i] = append(bytes.Clone(before), after...)
				}
			}
			return ls
		}, "git.attributes")
		tamper("wrong attributes verdict", replaceIn(testrepo.NoMergeAttr, `"attributes":{"clean":false`, `"attributes":{"clean":true`), "git.attributes")
		tamper("missing record", func(ls [][]byte) [][]byte { return append(ls[:3], ls[4:]...) }, "history order has")
		tamper("swapped records", func(ls [][]byte) [][]byte { ls[5], ls[6] = ls[6], ls[5]; return ls }, "history order has")
	})

	t.Run("an existing corpus is not overwritten without --force", func(t *testing.T) {
		status, _, stderr := corpus("extract", "--repo", repo.Dir, "--out", out, "--name", "synthetic")
		if status != 1 || !strings.Contains(stderr, "--force") {
			t.Fatalf("second extract exited %d: %s", status, stderr)
		}
		before, err := os.ReadFile(corpusPath)
		if err != nil {
			t.Fatal(err)
		}
		if status, _, stderr := corpus("extract", "--repo", repo.Dir, "--out", out, "--name", "synthetic", "--force", "--workers", "1"); status != 0 {
			t.Fatalf("forced extract exited %d: %s", status, stderr)
		}
		after, err := os.ReadFile(corpusPath)
		if err != nil {
			t.Fatal(err)
		}
		if !bytes.Equal(before, after) {
			t.Error("a second extraction with one worker produced different bytes")
		}
	})
}

// checkSpecialCases looks at the details that make each scenario worth
// having, beyond the flags in the scenario table.
func checkSpecialCases(t *testing.T, by map[string]*record.Record) {
	deref := func(s *string) string {
		if s == nil {
			return "null"
		}
		return *s
	}
	find := func(list []record.Change, path string) *record.Change {
		for i := range list {
			if list[i].Path == path {
				return &list[i]
			}
		}
		t.Errorf("no entry for %q", path)
		return &record.Change{}
	}

	if r := by[testrepo.HandEdited]; deref(r.Git.AutoTree) == r.Git.MergeTree {
		t.Error("hand-edited merge: auto_tree equals merge_tree")
	}
	if r := by[testrepo.Clean]; deref(r.Git.AutoTree) != r.Git.MergeTree {
		t.Error("clean merge: auto_tree differs from merge_tree")
	} else if b := r.Both[0]; b.GitConflict || deref(b.Result) == deref(b.Ours) || deref(b.Result) == deref(b.Theirs) {
		t.Errorf("clean merge: a.c should hold a merged text that neither side had: %+v", b)
	}
	if b := by[testrepo.DeleteModify].Both[0]; b.Ours == nil || b.Theirs != nil || b.Result != nil || !b.GitConflict {
		t.Errorf("delete/modify: want ours kept, theirs and result null: %+v", b)
	}
	if b := by[testrepo.ModifyDelete].Both[0]; b.Ours != nil || b.Theirs == nil || deref(b.Result) != deref(b.Theirs) {
		t.Errorf("modify/delete: want ours null and result equal to theirs: %+v", b)
	}
	if r := by[testrepo.AddAdd]; r.Both[0].Base != nil {
		t.Errorf("add/add: base should be null: %+v", r.Both[0])
	} else if o, th := find(r.Ours, "same.h"), find(r.Theirs, "same.h"); o.Status != "A" || th.Status != "A" || deref(o.Side) != deref(th.Side) {
		t.Errorf("add/add: same.h should be added identically by both sides: %+v %+v", o, th)
	}
	if r := by[testrepo.Unrelated]; r.Base != nil || len(r.Theirs) != 1 || r.Theirs[0].Path != "imported/lib.c" {
		t.Errorf("unrelated histories: base %s, theirs %+v", deref(r.Base), r.Theirs)
	} else {
		for _, c := range r.Ours {
			if c.Status != "A" || c.Base != nil {
				t.Errorf("unrelated histories: %q should be an addition: %+v", c.Path, c)
			}
		}
	}
	if r := by[testrepo.FastForward]; deref(r.Base) != r.P1 || len(r.Ours) != 0 || len(r.Theirs) != 1 {
		t.Errorf("fast-forward merge: base %s, p1 %s, ours %d, theirs %d", deref(r.Base), r.P1, len(r.Ours), len(r.Theirs))
	}

	modes := by[testrepo.Modes]
	if b := modes.Both[0]; deref(b.Theirs) != deref(b.Base) || b.TheirsMode != "100755" || b.ResultMode != "100755" ||
		b.OursMode != "" || b.BaseMode != "" || deref(b.Result) != deref(b.Ours) {
		t.Errorf("mode.txt: theirs changed only the mode, ours only the text: %+v", b)
	}
	if b := modes.Both[1]; b.BaseMode != "100755" || b.OursMode != "100755" || b.TheirsMode != "100755" || b.ResultMode != "100755" {
		t.Errorf("run.sh: every version is executable: %+v", b)
	}
	if c := find(modes.Theirs, "link"); c.Status != "M" || c.BaseMode != "120000" || c.SideMode != "120000" {
		t.Errorf("link: a retargeted symbolic link: %+v", c)
	}
	if c := find(modes.Theirs, "mode.txt"); c.Status != "M" || deref(c.Base) != deref(c.Side) || c.SideMode != "100755" {
		t.Errorf("mode.txt in theirs: %+v", c)
	}
	if c := find(modes.Theirs, "kind.txt"); c.Status != "T" || c.BaseMode != "" || c.SideMode != "120000" {
		t.Errorf("kind.txt: a file that became a symbolic link: %+v", c)
	}
	find(modes.Theirs, testrepo.SpacePathName)

	if b := by[testrepo.Gitlink].Both[0]; b.BaseMode != "160000" || b.OursMode != "160000" || b.TheirsMode != "160000" ||
		deref(b.Base) != strings.Repeat("1", 40) || deref(b.Ours) != strings.Repeat("3", 40) ||
		deref(b.Theirs) != strings.Repeat("2", 40) || deref(b.Result) != strings.Repeat("3", 40) {
		t.Errorf("submodule pointer: %+v", b)
	}
	if b := by[testrepo.RenameModify].Both[0]; b.Ours == nil || b.Theirs != nil || b.Result != nil || b.GitConflict {
		t.Errorf("rename against edit: the old path is edited by ours, gone in theirs and in the result: %+v", b)
	}
	if r := by[testrepo.Identical]; len(r.Both) != 0 || find(r.Ours, "gone.c").Status != "D" || find(r.Theirs, "gone.c").Status != "D" ||
		deref(find(r.Ours, "same.c").Side) != deref(find(r.Theirs, "same.c").Side) {
		t.Errorf("identical changes must not count as both-changed: %+v", r.Both)
	}
	if got := by[testrepo.MultiFile].Both; len(got) == 3 && (!got[0].GitConflict || got[1].GitConflict || !got[2].GitConflict) {
		t.Errorf("three files, the middle one merges: %+v", got)
	}
}

// oracle answers questions about the synthetic repository with ordinary,
// one-shot git commands: rev-parse, merge-base, diff, ls-tree, and a real
// "git merge" in a scratch clone. It shares no code with the extractor.
type oracle struct {
	t     *testing.T
	repo  *testrepo.Repo
	clone *testrepo.Repo
	empty string
}

func newOracle(t *testing.T, repo *testrepo.Repo) *oracle {
	clone := testrepo.New(t)
	clone.Git("fetch", "--quiet", repo.Dir, "+refs/heads/*:refs/remotes/origin/*")
	return &oracle{t: t, repo: repo, clone: clone, empty: repo.Git("hash-object", "-t", "tree", os.DevNull)}
}

// object returns the id and mode of a path in a commit, or empty strings.
func (o *oracle) object(rev, path string) (id, mode string) {
	if rev == "" {
		return "", ""
	}
	out := o.repo.Git("--literal-pathspecs", "ls-tree", "-z", rev, "--", path)
	if out == "" {
		return "", ""
	}
	meta, _, _ := strings.Cut(strings.TrimSuffix(out, "\x00"), "\t")
	f := strings.Fields(meta)
	if f[1] == "tree" {
		return "", ""
	}
	return f[2], f[0]
}

// nameStatus runs "git diff --name-status" and returns status and path pairs.
func (o *oracle) nameStatus(from, to string) [][2]string {
	if from == "" {
		from = o.empty
	}
	out := o.repo.Git("diff", "--no-renames", "--name-status", "-z", from, to)
	f := strings.Split(strings.TrimSuffix(out, "\x00"), "\x00")
	var pairs [][2]string
	for i := 0; i+1 < len(f); i += 2 {
		pairs = append(pairs, [2]string{f[i], f[i+1]})
	}
	return pairs
}

// realMerge checks out the first parent in the scratch clone, runs
// "git merge" with the second, and reports what happened. With plain set,
// the clone's info/attributes file forces the ordinary text merge for every
// path, which overrides whatever .gitattributes in the checkout says.
func (o *oracle) realMerge(p1, p2 string, plain bool) (clean bool, tree string, unmerged []string) {
	override := filepath.Join(o.clone.Dir, ".git", "info", "attributes")
	if plain {
		if err := os.MkdirAll(filepath.Dir(override), 0o755); err != nil {
			o.t.Fatal(err)
		}
		if err := os.WriteFile(override, []byte("* merge\n"), 0o644); err != nil {
			o.t.Fatal(err)
		}
	} else if err := os.Remove(override); err != nil && !os.IsNotExist(err) {
		o.t.Fatal(err)
	}
	o.clone.Git("checkout", "--quiet", "--force", "--detach", p1)
	_, err := o.clone.TryGit("merge", "--no-ff", "--no-commit", "--allow-unrelated-histories", p2)
	clean = err == nil
	seen := make(map[string]bool)
	for _, entry := range strings.Split(o.clone.Git("ls-files", "--unmerged", "-z"), "\x00") {
		if _, path, ok := strings.Cut(entry, "\t"); ok && !seen[path] {
			seen[path] = true
			unmerged = append(unmerged, path)
		}
	}
	sort.Strings(unmerged)
	if clean {
		tree = o.clone.Git("write-tree")
	}
	if _, err := o.clone.TryGit("merge", "--abort"); err != nil {
		// Nothing to abort when the merge was already up to date.
		o.clone.Git("reset", "--quiet", "--hard")
	}
	return clean, tree, unmerged
}

func (o *oracle) check(r *record.Record) {
	t := o.t
	fail := func(format string, args ...any) {
		t.Helper()
		t.Errorf(r.Subject+": "+format, args...)
	}
	str := func(s *string) string {
		if s == nil {
			return ""
		}
		return *s
	}
	mode := func(m string, id *string) string {
		if id != nil && m == "" {
			return record.RegularMode
		}
		return m
	}

	// Identity of the commit.
	if got := strings.Fields(o.repo.Git("rev-list", "--parents", "-n", "1", r.Merge)); len(got) != 3 || got[1] != r.P1 || got[2] != r.P2 {
		fail("parents %s %s, git says %v", r.P1, r.P2, got)
	}
	if got := o.repo.Git("rev-parse", r.Merge+"^{tree}"); got != r.Git.MergeTree {
		fail("merge_tree %s, git says %s", r.Git.MergeTree, got)
	}
	if got := o.gitUTC("show", "-s", "--format=%cd", "--date=format-local:%Y-%m-%dT%H:%M:%SZ", r.Merge); got != r.Date {
		fail("date %s, git says %s", r.Date, got)
	}
	if got := o.repo.Git("show", "-s", "--format=%s", r.Merge); got != r.Subject {
		fail("subject %q, git says %q", r.Subject, got)
	}
	onMainline := strings.Contains("\n"+o.repo.Git("rev-list", "--first-parent", "HEAD")+"\n", "\n"+r.Merge+"\n")
	if onMainline != r.Mainline {
		fail("mainline %v, git says %v", r.Mainline, onMainline)
	}

	// Merge bases.
	basesOut, _ := o.repo.TryGit("merge-base", "--all", r.P1, r.P2)
	bases := strings.Fields(basesOut)
	if len(bases) != r.Bases {
		fail("bases %d, git says %d", r.Bases, len(bases))
	}
	base := ""
	if len(bases) > 0 {
		base = bases[0]
	}
	if base != str(r.Base) {
		fail("base %q, git says %q", str(r.Base), base)
	}

	// Each side against the base.
	for _, side := range []struct {
		name string
		rev  string
		got  []record.Change
	}{{"ours", r.P1, r.Ours}, {"theirs", r.P2, r.Theirs}} {
		pairs := o.nameStatus(base, side.rev)
		if len(pairs) != len(side.got) {
			fail("%s has %d entries, git diff has %d", side.name, len(side.got), len(pairs))
			continue
		}
		for i, c := range side.got {
			if pairs[i] != [2]string{c.Status, c.Path} {
				fail("%s[%d] is %s %q, git diff says %v", side.name, i, c.Status, c.Path, pairs[i])
			}
			baseID, baseMode := o.object(base, c.Path)
			sideID, sideMode := o.object(side.rev, c.Path)
			if baseID != str(c.Base) || sideID != str(c.Side) || baseMode != mode(c.BaseMode, c.Base) || sideMode != mode(c.SideMode, c.Side) {
				fail("%s[%d] %q: record %s/%s %s/%s, git %s/%s %s/%s", side.name, i, c.Path,
					str(c.Base), c.BaseMode, str(c.Side), c.SideMode, baseID, baseMode, sideID, sideMode)
			}
		}
	}

	// What git does when asked to merge for real: once with attributes
	// overridden, which the plain verdict must match, and once as a person
	// would run it, which the verdict with attributes must match.
	clean, tree, unmerged := o.realMerge(r.P1, r.P2, true)
	if clean != r.Git.Clean {
		fail("clean %v, git merge says %v", r.Git.Clean, clean)
	}
	if unmerged == nil {
		unmerged = []string{}
	}
	if !reflect.DeepEqual(unmerged, r.Git.ConflictFiles) {
		fail("conflict_files %q, git merge leaves %q unmerged", r.Git.ConflictFiles, unmerged)
	}
	if clean && tree != str(r.Git.AutoTree) {
		fail("auto_tree %s, git merge wrote %s", str(r.Git.AutoTree), tree)
	}
	if want := clean && tree == r.Git.MergeTree; want != r.Git.MatchesAuto {
		fail("matches_auto %v, expected %v", r.Git.MatchesAuto, want)
	}
	effective := r.Git.Effective()
	attrClean, attrTree, attrUnmerged := o.realMerge(r.P1, r.P2, false)
	if attrUnmerged == nil {
		attrUnmerged = []string{}
	}
	if attrClean != effective.Clean || !reflect.DeepEqual(attrUnmerged, effective.ConflictFiles) ||
		(attrClean && attrTree != str(effective.AutoTree)) || (attrClean && attrTree == r.Git.MergeTree) != effective.MatchesAuto {
		fail("with attributes: record %+v (tree %s), git merge: clean %v, tree %s, unmerged %q",
			effective, str(effective.AutoTree), attrClean, attrTree, attrUnmerged)
	}

	// Paths changed by both sides.
	theirs := make(map[string]bool)
	for _, p := range o.nameStatus(base, r.P2) {
		theirs[p[1]] = true
	}
	var wantBoth []string
	for _, p := range o.nameStatus(base, r.P1) {
		oursID, oursMode := o.object(r.P1, p[1])
		theirsID, theirsMode := o.object(r.P2, p[1])
		if theirs[p[1]] && (oursID != theirsID || oursMode != theirsMode) {
			wantBoth = append(wantBoth, p[1])
		}
	}
	if len(wantBoth) != len(r.Both) {
		fail("both has %d entries, git says %q", len(r.Both), wantBoth)
		return
	}
	for i, b := range r.Both {
		if b.Path != wantBoth[i] {
			fail("both[%d] is %q, expected %q", i, b.Path, wantBoth[i])
		}
		for _, v := range []struct {
			field string
			rev   string
			id    *string
			mode  string
		}{{"base", base, b.Base, b.BaseMode}, {"ours", r.P1, b.Ours, b.OursMode},
			{"theirs", r.P2, b.Theirs, b.TheirsMode}, {"result", r.Merge, b.Result, b.ResultMode}} {
			id, m := o.object(v.rev, b.Path)
			if id != str(v.id) || m != mode(v.mode, v.id) {
				fail("both[%d] %q %s: record %s %s, git %s %s", i, b.Path, v.field, str(v.id), v.mode, id, m)
			}
		}
		if want := sort.SearchStrings(unmerged, b.Path); (want < len(unmerged) && unmerged[want] == b.Path) != b.GitConflict {
			fail("both[%d] %q: git_conflict %v, unmerged paths %q", i, b.Path, b.GitConflict, unmerged)
		}
	}
}

// gitUTC runs git with the time zone set to UTC, for date formatting.
func (o *oracle) gitUTC(args ...string) string {
	o.t.Helper()
	cmd := exec.Command("git", args...)
	cmd.Dir = o.repo.Dir
	cmd.Env = append(os.Environ(), "TZ=UTC", "GIT_CONFIG_GLOBAL="+os.DevNull, "GIT_CONFIG_NOSYSTEM=1")
	out, err := cmd.Output()
	if err != nil {
		o.t.Fatalf("git %v: %v", args, err)
	}
	return strings.TrimSpace(string(out))
}

func TestUsageErrors(t *testing.T) {
	for _, args := range [][]string{
		{},
		{"frobnicate"},
		{"extract"},
		{"extract", "--repo", "x"},
		{"extract", "--repo", "x", "--out", "y", "stray"},
		{"extract", "--no-such-flag"},
		{"verify", "--repo", "x"},
	} {
		if status, _, stderr := corpus(args...); status != 2 || stderr == "" {
			t.Errorf("corpus %v: exit status %d, stderr %q; want 2 and a message", args, status, stderr)
		}
	}
	if status, stdout, _ := corpus("help"); status != 0 || !strings.Contains(stdout, "corpus extract") {
		t.Errorf("corpus help: exit status %d, stdout %q", status, stdout)
	}
	if status, _, stderr := corpus("extract", "--repo", t.TempDir(), "--out", t.TempDir()); status != 1 || !strings.Contains(stderr, "not a git repository") {
		t.Errorf("extract from a plain directory: exit status %d, stderr %q", status, stderr)
	}
}

func TestQuote(t *testing.T) {
	got := quote([]string{"corpus", "extract", "--repo", "/a b/c", "--name", "it's", ""})
	if want := `corpus extract --repo '/a b/c' --name 'it'\''s' ''`; got != want {
		t.Errorf("quote: got %s, want %s", got, want)
	}
}
