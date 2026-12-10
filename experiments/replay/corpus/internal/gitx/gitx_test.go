package gitx

import (
	"context"
	"os"
	"path/filepath"
	"reflect"
	"sort"
	"strings"
	"testing"

	"github.com/KarthikSubramanian07/Dibs/experiments/replay/corpus/internal/testrepo"
)

// fixture is the synthetic repository with a workspace on top of it.
type fixture struct {
	repo *testrepo.Repo
	ws   *Workspace
}

func newFixture(t *testing.T) *fixture {
	t.Helper()
	repo := testrepo.Build(t)
	ws, err := Open(context.Background(), repo.Dir, filepath.Join(t.TempDir(), "work.git"))
	if err != nil {
		t.Fatal(err)
	}
	return &fixture{repo: repo, ws: ws}
}

// parents returns the two parents of the merge with the given subject.
func (f *fixture) parents(t *testing.T, subject string) (p1, p2 string) {
	t.Helper()
	for _, line := range strings.Split(f.repo.Git("log", "--all", "--format=%P%x09%s"), "\n") {
		if ps, s, _ := strings.Cut(line, "\t"); s == subject {
			fields := strings.Fields(ps)
			return fields[0], fields[1]
		}
	}
	t.Fatalf("no commit with subject %q", subject)
	return "", ""
}

func TestGit(t *testing.T) {
	f := newFixture(t)
	ctx := context.Background()
	head := f.repo.Git("rev-parse", "HEAD")
	headTree := f.repo.Git("rev-parse", "HEAD^{tree}")

	t.Run("workspace borrows objects and resolves revisions in the source", func(t *testing.T) {
		got, err := f.ws.ResolveCommit(ctx, "HEAD")
		if err != nil || got != head {
			t.Fatalf("ResolveCommit(HEAD) = %q, %v; want %s", got, err, head)
		}
		if _, err := f.ws.ResolveCommit(ctx, "no-such-branch"); err == nil {
			t.Error("ResolveCommit accepted a revision that does not exist")
		}
		if out, err := f.ws.Output(ctx, "cat-file", "-t", head); err != nil || strings.TrimSpace(string(out)) != "commit" {
			t.Errorf("the workspace cannot read a source commit: %q, %v", out, err)
		}
		if out, err := f.ws.Output(ctx, "for-each-ref"); err != nil || len(out) != 0 {
			t.Errorf("the workspace should have no refs of its own: %q, %v", out, err)
		}
		if want := f.repo.Git("hash-object", "-t", "tree", os.DevNull); f.ws.EmptyTree() != want {
			t.Errorf("EmptyTree() = %s, want %s", f.ws.EmptyTree(), want)
		}
		if !strings.HasPrefix(f.ws.Version(), "git version ") {
			t.Errorf("Version() = %q", f.ws.Version())
		}
		if err := f.ws.WriteCommitGraph(ctx, head); err != nil {
			t.Errorf("WriteCommitGraph: %v", err)
		}
	})

	t.Run("a failing command reports its exit status and message", func(t *testing.T) {
		_, err := f.ws.Output(ctx, "cat-file", "-t", strings.Repeat("0", 40))
		exit, ok := err.(*ExitError)
		if !ok || exit.Code == 0 || !strings.Contains(exit.Error(), "cat-file") {
			t.Errorf("got %T %v, want an *ExitError naming the command", err, err)
		}
	})

	t.Run("merge bases", func(t *testing.T) {
		for subject, want := range map[string]int{testrepo.Clean: 1, testrepo.Cross3: 2, testrepo.Unrelated: 0} {
			p1, p2 := f.parents(t, subject)
			got, err := f.ws.MergeBases(ctx, p1, p2)
			if err != nil || len(got) != want {
				t.Errorf("%s: MergeBases = %v, %v; want %d", subject, got, err, want)
			}
			manual, _ := f.repo.TryGit("merge-base", "--all", p1, p2)
			if strings.Join(got, " ") != strings.Join(strings.Fields(manual), " ") {
				t.Errorf("%s: MergeBases = %v, git prints %q", subject, got, manual)
			}
		}
	})

	t.Run("cat-file answers many requests and survives a bad one", func(t *testing.T) {
		cat, err := f.ws.CatFile()
		if err != nil {
			t.Fatal(err)
		}
		for i := 0; i < 3; i++ {
			if got, err := cat.Tree(head); err != nil || got != headTree {
				t.Fatalf("Tree(HEAD) = %q, %v; want %s", got, err, headTree)
			}
			if _, err := cat.Tree(strings.Repeat("0", 40)); err == nil {
				t.Fatal("Tree accepted an id that does not exist")
			}
			blob := f.repo.Git("rev-parse", "HEAD:a.c")
			if _, err := cat.Tree(blob); err == nil {
				t.Fatal("Tree accepted a blob")
			}
		}
		if _, err := cat.Tree("HEAD\nHEAD"); err == nil {
			t.Error("Tree accepted text that is not an object id")
		}
		if err := cat.Close(); err != nil {
			t.Errorf("Close: %v", err)
		}
	})

	t.Run("diff-tree lists changes in path order", func(t *testing.T) {
		diff, err := f.ws.DiffTree()
		if err != nil {
			t.Fatal(err)
		}
		defer diff.Close()

		all, err := diff.Diff(f.ws.EmptyTree(), headTree)
		if err != nil {
			t.Fatal(err)
		}
		var got []string
		for _, c := range all {
			if c.Status != 'A' || c.SrcMode != "000000" || strings.Trim(c.SrcOID, "0") != "" {
				t.Errorf("%q: diff against the empty tree is not an addition: %+v", c.Path, c)
			}
			if id := f.repo.Git("rev-parse", "HEAD:"+c.Path); id != c.DstOID {
				t.Errorf("%q: id %s, git rev-parse says %s", c.Path, c.DstOID, id)
			}
			got = append(got, c.Path)
		}
		want := strings.Split(strings.TrimSuffix(f.repo.Git("ls-tree", "-r", "-z", "--name-only", "HEAD"), "\x00"), "\x00")
		if !reflect.DeepEqual(got, want) {
			t.Errorf("paths:\n got %q\nwant %q", got, want)
		}
		if !sort.StringsAreSorted(got) {
			t.Errorf("paths are not sorted by byte value: %q", got)
		}

		if same, err := diff.Diff(headTree, headTree); err != nil || len(same) != 0 {
			t.Errorf("diff of a tree with itself = %v, %v", same, err)
		}
		if _, err := diff.Diff(headTree, strings.Repeat("0", 40)); err == nil {
			t.Error("Diff accepted a tree that does not exist")
		}
		if _, err := diff.Diff("HEAD", headTree); err == nil {
			t.Error("Diff accepted text that is not an object id")
		}

		// The process must still answer correctly after the failures above.
		p1, p2 := f.parents(t, testrepo.Modes)
		before, after := f.repo.Git("rev-parse", p1+"^{tree}"), f.repo.Git("rev-parse", p2+"^{tree}")
		changes, err := diff.Diff(before, after)
		if err != nil {
			t.Fatal(err)
		}
		var lines []string
		for _, c := range changes {
			lines = append(lines, ":"+c.SrcMode+" "+c.DstMode+" "+c.SrcOID+" "+c.DstOID+" "+string(c.Status)+"\x00"+c.Path+"\x00")
		}
		manual := f.repo.Git("diff-tree", "-r", "-z", "--no-renames", "--no-abbrev", before, after)
		if strings.Join(lines, "") != manual {
			t.Errorf("batch diff differs from a one-shot git diff-tree:\n got %q\nwant %q", strings.Join(lines, ""), manual)
		}
	})

	t.Run("merge-tree batch agrees with one-shot runs", func(t *testing.T) {
		batch := f.ws.MergeTree()
		defer batch.Close()
		conflicted := 0
		for _, line := range strings.Split(f.repo.Git("rev-list", "--all", "--parents", "--min-parents=2", "--max-parents=2"), "\n") {
			fields := strings.Fields(line)
			got, err := batch.Merge(fields[1], fields[2])
			if err != nil {
				t.Fatalf("merge of %s: %v", fields[0], err)
			}
			once, err := f.ws.MergeOnce(ctx, fields[1], fields[2], "")
			if err != nil {
				t.Fatalf("one-shot merge of %s: %v", fields[0], err)
			}
			if !reflect.DeepEqual(got, once) {
				t.Errorf("merge of %s: batch %+v, one-shot %+v", fields[0], got, once)
			}
			if !got.Clean {
				conflicted++
				if len(got.Conflicts) == 0 {
					t.Errorf("merge of %s: conflicted without conflicted paths", fields[0])
				}
			} else if len(got.Conflicts) != 0 {
				t.Errorf("merge of %s: clean with conflicted paths %q", fields[0], got.Conflicts)
			}
		}
		if conflicted != 10 {
			t.Errorf("%d conflicted merges, the synthetic history has 10 when attributes are ignored", conflicted)
		}
	})

	t.Run("merge-tree recovers after git gives up", func(t *testing.T) {
		batch := f.ws.MergeTree()
		defer batch.Close()
		p1, p2 := f.parents(t, testrepo.Conflict)
		first, err := batch.Merge(p1, p2)
		if err != nil {
			t.Fatal(err)
		}
		missing := strings.Repeat("0", 40)
		if _, err := batch.Merge(p1, missing); err == nil || !strings.Contains(err.Error(), missing) {
			t.Fatalf("merge with a missing commit: %v; want an error naming it", err)
		}
		if _, err := f.ws.MergeOnce(ctx, p1, missing, ""); err == nil {
			t.Error("one-shot merge with a missing commit succeeded")
		}
		again, err := batch.Merge(p1, p2)
		if err != nil || !reflect.DeepEqual(first, again) {
			t.Errorf("after a failure: %+v, %v; want %+v", again, err, first)
		}
		if _, err := batch.Merge("HEAD", p2); err == nil {
			t.Error("Merge accepted text that is not an object id")
		}
	})

	t.Run("attributes come from the commit named as their source", func(t *testing.T) {
		union1, union2 := f.parents(t, testrepo.UnionAttr)
		plain, err := f.ws.MergeOnce(ctx, union1, union2, "")
		if err != nil || plain.Clean || !reflect.DeepEqual(plain.Conflicts, []string{"notes.txt"}) {
			t.Fatalf("union file without attributes: %+v, %v; want a conflict in notes.txt", plain, err)
		}
		withAttr, err := f.ws.MergeOnce(ctx, union1, union2, union1)
		if err != nil || !withAttr.Clean || len(withAttr.Conflicts) != 0 || withAttr.Tree == plain.Tree {
			t.Fatalf("union file with attributes: %+v, %v; want a clean merge with its own tree", withAttr, err)
		}
		text := f.repo.Git("--git-dir="+f.ws.Dir(), "cat-file", "blob", withAttr.Tree+":notes.txt")
		if !strings.Contains(text, "line 5 from main") || !strings.Contains(text, "line 5 from the topic") || strings.Contains(text, "<<<<<<<") {
			t.Errorf("a union merge keeps both lines and no markers, got:\n%s", text)
		}

		no1, no2 := f.parents(t, testrepo.NoMergeAttr)
		if res, err := f.ws.MergeOnce(ctx, no1, no2, ""); err != nil || !res.Clean {
			t.Errorf("-merge file without attributes: %+v, %v; want a clean merge", res, err)
		}
		if res, err := f.ws.MergeOnce(ctx, no1, no2, no1); err != nil || res.Clean || !reflect.DeepEqual(res.Conflicts, []string{"data.txt"}) {
			t.Errorf("-merge file with attributes: %+v, %v; want a conflict in data.txt", res, err)
		}

		// The topic of this merge marks late.txt as a union file and the
		// first parent does not, so the source decides the outcome.
		late1, late2 := f.parents(t, testrepo.LateAttr)
		if res, err := f.ws.MergeOnce(ctx, late1, late2, late1); err != nil || res.Clean {
			t.Errorf("attributes of the first parent: %+v, %v; want a conflict", res, err)
		}
		if res, err := f.ws.MergeOnce(ctx, late1, late2, late2); err != nil || !res.Clean {
			t.Errorf("attributes of the second parent: %+v, %v; want a clean merge", res, err)
		}
		if _, err := f.ws.MergeOnce(ctx, late1, late2, "HEAD"); err == nil {
			t.Error("MergeOnce accepted an attribute source that is not an object id")
		}
	})

	t.Run("merge results land in the workspace only", func(t *testing.T) {
		p1, p2 := f.parents(t, testrepo.Conflict)
		res, err := f.ws.MergeOnce(ctx, p1, p2, "")
		if err != nil {
			t.Fatal(err)
		}
		if out, err := f.ws.Output(ctx, "cat-file", "-t", res.Tree); err != nil || strings.TrimSpace(string(out)) != "tree" {
			t.Errorf("the workspace cannot read the tree it wrote: %q, %v", out, err)
		}
		if out, err := f.repo.TryGit("cat-file", "-t", res.Tree); err == nil {
			t.Errorf("the conflicted tree was written into the source repository: %s", out)
		}
	})
}

func TestCleanEnv(t *testing.T) {
	env := cleanEnv([]string{"PATH=/bin", "GIT_DIR=/elsewhere", "GIT_CONFIG_GLOBAL=/home/config", "GITHUB_TOKEN=x", "HOME=/home"})
	joined := "\n" + strings.Join(env, "\n") + "\n"
	for _, gone := range []string{"GIT_DIR=", "/home/config"} {
		if strings.Contains(joined, gone) {
			t.Errorf("%q survived: %q", gone, env)
		}
	}
	for _, kept := range []string{"\nPATH=/bin\n", "\nGITHUB_TOKEN=x\n", "\nHOME=/home\n", "\nGIT_CONFIG_GLOBAL=" + os.DevNull + "\n",
		"\nGIT_NO_REPLACE_OBJECTS=1\n", "\nGIT_CONFIG_KEY_0=core.attributesFile\n"} {
		if !strings.Contains(joined, kept) {
			t.Errorf("%q is missing: %q", strings.TrimSpace(kept), env)
		}
	}
}

func TestOpenRejectsPlainDirectory(t *testing.T) {
	if _, err := Open(context.Background(), t.TempDir(), filepath.Join(t.TempDir(), "work.git")); err == nil ||
		!strings.Contains(err.Error(), "not a git repository") {
		t.Errorf("Open on a plain directory: %v", err)
	}
}

func TestParseRaw(t *testing.T) {
	zero := strings.Repeat("0", 40)
	id := strings.Repeat("a", 40)
	good := []struct {
		meta string
		want RawChange
	}{
		{":100644 100755 " + id + " " + id + " M", RawChange{"100644", "100755", id, id, 'M', "p"}},
		{":000000 100644 " + zero + " " + id + " A", RawChange{"000000", "100644", zero, id, 'A', "p"}},
		{":120000 000000 " + id + " " + zero + " D", RawChange{"120000", "000000", id, zero, 'D', "p"}},
		{":100644 120000 " + id + " " + id + " T", RawChange{"100644", "120000", id, id, 'T', "p"}},
	}
	for _, c := range good {
		if got, err := parseRaw(c.meta, "p"); err != nil || got != c.want {
			t.Errorf("parseRaw(%q) = %+v, %v", c.meta, got, err)
		}
	}
	for _, bad := range []string{"", ":100644 100644 " + id + " " + id, ":100644 100644 " + id + " " + id + " R100",
		":100644 100644 " + id + " " + id + " M extra", ":100644 100644 " + id + " " + id + " X"} {
		if _, err := parseRaw(bad, "p"); err == nil {
			t.Errorf("parseRaw accepted %q", bad)
		}
	}
	if _, err := parseRaw(good[0].meta, ""); err == nil {
		t.Error("parseRaw accepted an empty path")
	}
}

func TestIsHex(t *testing.T) {
	for s, want := range map[string]bool{
		strings.Repeat("a", 40): true, strings.Repeat("0", 64): true, "abcd": true,
		"": false, "abc": false, strings.Repeat("a", 65): false, "ABCD": false, "HEAD": false,
		"abcd\n": false, "abcd ef01": false, "abcd^{tree}": false,
	} {
		if got := IsHex(s); got != want {
			t.Errorf("IsHex(%q) = %v, want %v", s, got, want)
		}
	}
}

func TestTailKeepsTheEnd(t *testing.T) {
	buf := &tail{limit: 8}
	for _, chunk := range []string{"first ", "second ", "third\n"} {
		if n, err := buf.Write([]byte(chunk)); n != len(chunk) || err != nil {
			t.Fatalf("Write = %d, %v", n, err)
		}
	}
	if got := buf.String(); got != "d third" {
		t.Errorf("tail = %q, want the last 8 bytes without surrounding space", got)
	}
}
