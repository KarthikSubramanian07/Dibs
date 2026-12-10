package verify

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/KarthikSubramanian07/Dibs/experiments/replay/corpus/internal/gitx"
	"github.com/KarthikSubramanian07/Dibs/experiments/replay/corpus/internal/record"
)

// Checker compares records with what git reports for the same commits.
type Checker struct {
	ws       *gitx.Workspace
	mainline map[string]bool
}

// New prepares a checker for the history that ends at head.
func New(ctx context.Context, ws *gitx.Workspace, head string) (*Checker, error) {
	out, err := ws.Output(ctx, "log", "--first-parent", "--format=%H", "--end-of-options", head)
	if err != nil {
		return nil, err
	}
	mainline := make(map[string]bool)
	for _, oid := range strings.Fields(string(out)) {
		mainline[oid] = true
	}
	return &Checker{ws: ws, mainline: mainline}, nil
}

// TwoParentMerges lists the commits a full corpus must contain, in order.
func TwoParentMerges(ctx context.Context, ws *gitx.Workspace, head string) ([]string, error) {
	out, err := ws.Output(ctx, "rev-list", "--min-parents=2", "--max-parents=2",
		"--topo-order", "--reverse", "--end-of-options", head)
	if err != nil {
		return nil, err
	}
	return strings.Fields(string(out)), nil
}

// Check returns one message for every field of the record that disagrees
// with git. An empty result means the record is correct.
func (c *Checker) Check(ctx context.Context, r *record.Record) []string {
	var problems []string
	fail := func(format string, args ...any) {
		problems = append(problems, fmt.Sprintf(format, args...))
	}
	for _, oid := range []string{r.Merge, r.P1, r.P2} {
		if !gitx.IsHex(oid) {
			return []string{fmt.Sprintf("merge, p1 or p2 is not an object id: %q", oid)}
		}
	}

	commit, err := c.commit(ctx, r.Merge)
	if err != nil {
		return []string{err.Error()}
	}
	if len(commit.parents) != 2 || commit.parents[0] != r.P1 || commit.parents[1] != r.P2 {
		fail("parents: record has %s %s, commit has %v", r.P1, r.P2, commit.parents)
	}
	if commit.tree != r.Git.MergeTree {
		fail("git.merge_tree: record has %s, commit has %s", r.Git.MergeTree, commit.tree)
	}
	if commit.date != r.Date {
		fail("date: record has %s, commit has %s", r.Date, commit.date)
	}
	if subject, err := c.ws.Output(ctx, "log", "-1", "--encoding=UTF-8", "--format=%s", r.Merge); err != nil {
		fail("subject: %v", err)
	} else if want := strings.ToValidUTF8(strings.TrimSuffix(string(subject), "\n"), "�"); want != r.Subject {
		fail("subject: record has %q, git has %q", r.Subject, want)
	}
	if c.mainline[r.Merge] != r.Mainline {
		fail("mainline: record has %v, first-parent walk says %v", r.Mainline, c.mainline[r.Merge])
	}

	bases, err := c.ws.MergeBases(ctx, r.P1, r.P2)
	if err != nil {
		return append(problems, err.Error())
	}
	if len(bases) != r.Bases {
		fail("bases: record has %d, git merge-base --all prints %d", r.Bases, len(bases))
	}
	switch {
	case len(bases) == 0 && r.Base != nil:
		fail("base: record has %s, git finds no merge base", *r.Base)
	case len(bases) > 0 && (r.Base == nil || *r.Base != bases[0]):
		fail("base: record has %s, git prints %s first", show(r.Base), bases[0])
	}
	for _, parent := range []string{r.P1, r.P2} {
		if r.Base == nil || !gitx.IsHex(*r.Base) {
			break
		}
		if _, err := c.ws.Output(ctx, "merge-base", "--is-ancestor", *r.Base, parent); err != nil {
			fail("base: %s is not an ancestor of %s", *r.Base, parent)
		}
	}

	merged, err := c.ws.MergeOnce(ctx, r.P1, r.P2, "")
	plain := record.GitMerge{} // what the verifier itself finds, for the attributes check below
	var conflicts []string
	switch {
	case err != nil && r.Git.Error == "":
		plain.Error = err.Error()
		fail("git: merge-tree fails (%v) but the record has no error", err)
	case err != nil:
		plain.Error = err.Error()
	case err == nil && r.Git.Error != "":
		fail("git.error: record has %q, merge-tree succeeds", r.Git.Error)
	case err == nil:
		conflicts = merged.Conflicts
		plain.Clean, plain.AutoTree = merged.Clean, &merged.Tree
		if merged.Clean != r.Git.Clean {
			fail("git.clean: record has %v, merge-tree says %v", r.Git.Clean, merged.Clean)
		}
		if r.Git.AutoTree == nil || *r.Git.AutoTree != merged.Tree {
			fail("git.auto_tree: record has %s, merge-tree wrote %s", show(r.Git.AutoTree), merged.Tree)
		}
		if want := merged.Clean && merged.Tree == commit.tree; want != r.Git.MatchesAuto {
			fail("git.matches_auto: record has %v, expected %v", r.Git.MatchesAuto, want)
		}
	}
	wantConflicts := make([]string, 0, len(conflicts))
	for _, p := range conflicts {
		wantConflicts = append(wantConflicts, record.CleanPath(p))
	}
	sort.Strings(wantConflicts)
	compare(fail, "git.conflict_files", r.Git.ConflictFiles, wantConflicts)
	plain.ConflictFiles = wantConflicts

	// The merge with the first parent's attributes applied. The block must
	// be present exactly when that merge differs from the plain one.
	withAttr, err := c.ws.MergeOnce(ctx, r.P1, r.P2, r.P1)
	failure := ""
	if err != nil {
		failure = err.Error()
	}
	attrConflicts := make([]string, 0, len(withAttr.Conflicts))
	for _, p := range withAttr.Conflicts {
		attrConflicts = append(attrConflicts, record.CleanPath(p))
	}
	sort.Strings(attrConflicts)
	wantAttr := record.NewAttrMerge(&plain, withAttr.Clean, withAttr.Tree, attrConflicts, failure, commit.tree)
	if wantAttr != nil && wantAttr.Error != "" && r.Git.Attributes != nil && r.Git.Attributes.Error != "" {
		// Both fail. The messages name process details and need not match.
		wantAttr.Error = r.Git.Attributes.Error
	}
	if got, want := mustJSON(r.Git.Attributes), mustJSON(wantAttr); got != want {
		fail("git.attributes: record has %s, git gives %s", got, want)
	}

	trees := make([]Tree, 4)
	for i, rev := range []string{first(bases), r.P1, r.P2, r.Merge} {
		if rev == "" {
			trees[i] = Tree{} // no merge base: compare against nothing
			continue
		}
		if trees[i], err = c.tree(ctx, rev); err != nil {
			return append(problems, err.Error())
		}
	}
	ours, theirs, both := Expected(trees[0], trees[1], trees[2], trees[3], conflicts)
	compare(fail, "ours", r.Ours, ours)
	compare(fail, "theirs", r.Theirs, theirs)
	compare(fail, "both", r.Both, both)
	return problems
}

// mustJSON renders a value the way the corpus stores it. The types passed
// here always encode.
func mustJSON(v any) string {
	data, err := json.Marshal(v)
	if err != nil {
		panic(err)
	}
	return string(data)
}

func first(list []string) string {
	if len(list) == 0 {
		return ""
	}
	return list[0]
}

func show(s *string) string {
	if s == nil {
		return "null"
	}
	return *s
}

// compare reports the first difference between two lists by comparing their
// JSON, so that it checks exactly what a reader of the corpus would see,
// including which optional fields are present.
func compare[T any](fail func(string, ...any), field string, got, want []T) {
	if got == nil {
		fail("%s: the list is null, it must be an array", field)
		return
	}
	for i := 0; i < len(got) && i < len(want); i++ {
		g, _ := json.Marshal(got[i])
		w, _ := json.Marshal(want[i])
		if !bytes.Equal(g, w) {
			fail("%s[%d]: record has %s, git gives %s", field, i, g, w)
			return
		}
	}
	if len(got) != len(want) {
		fail("%s: record has %d entries, git gives %d", field, len(got), len(want))
	}
}

// rawCommit is the part of a commit object the corpus copies.
type rawCommit struct {
	tree    string
	parents []string
	date    string
}

// commit reads a commit object and takes the tree, the parents and the
// committer time from its header lines.
func (c *Checker) commit(ctx context.Context, oid string) (rawCommit, error) {
	out, err := c.ws.Output(ctx, "cat-file", "commit", oid)
	if err != nil {
		return rawCommit{}, err
	}
	var rc rawCommit
	header, _, _ := strings.Cut(string(out), "\n\n")
	for _, line := range strings.Split(header, "\n") {
		key, value, _ := strings.Cut(line, " ")
		switch key {
		case "tree":
			rc.tree = value
		case "parent":
			rc.parents = append(rc.parents, value)
		case "committer":
			// "Name <mail> <seconds> <zone>": the time is second from the end.
			f := strings.Fields(value)
			if len(f) < 2 {
				return rawCommit{}, fmt.Errorf("commit %s: bad committer line %q", oid, line)
			}
			seconds, err := strconv.ParseInt(f[len(f)-2], 10, 64)
			if err != nil {
				return rawCommit{}, fmt.Errorf("commit %s: bad committer line %q", oid, line)
			}
			rc.date = time.Unix(seconds, 0).UTC().Format(record.DateLayout)
		}
	}
	return rc, nil
}

// tree lists every file of a commit's tree.
func (c *Checker) tree(ctx context.Context, rev string) (Tree, error) {
	out, err := c.ws.Output(ctx, "ls-tree", "-r", "-z", "--full-tree", rev)
	if err != nil {
		return nil, err
	}
	tree := make(Tree)
	for _, entry := range strings.Split(string(out), "\x00") {
		if entry == "" {
			continue
		}
		// "<mode> <type> <id>\t<path>"
		meta, path, ok := strings.Cut(entry, "\t")
		f := strings.Fields(meta)
		if !ok || len(f) != 3 {
			return nil, fmt.Errorf("unexpected git ls-tree entry %q", entry)
		}
		tree[path] = record.Entry{Mode: f[0], OID: f[2]}
	}
	return tree, nil
}
