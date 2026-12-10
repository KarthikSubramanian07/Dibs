// Package testrepo builds a small synthetic repository whose history
// contains every kind of merge the extractor has to describe. It exists for
// tests only. Nothing in it comes from a real project.
package testrepo

import (
	"bytes"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"testing"
)

// Repo is a repository with a working tree in a temporary directory.
type Repo struct {
	Dir   string
	t     testing.TB
	clock int64
}

// Subjects of the merges that Build creates. Tests look records up by these.
const (
	Clean         = "Merge clean-topic"
	Conflict      = "Merge conflict-topic"
	HandEdited    = "Merge edited-topic"
	Octopus       = "Merge oct-a and oct-b"
	Cross1        = "Merge right into main"
	Cross2        = "Merge main into right"
	Cross3        = "Merge right into main again"
	AddAdd        = "Merge add-topic"
	DeleteModify  = "Merge del-topic"
	ModifyDelete  = "Merge keep-topic"
	Unrelated     = "Merge import"
	BackMerge     = "Merge main into long-topic"
	LongTopic     = "Merge long-topic"
	Modes         = "Merge mode-topic"
	OddPath       = "Merge odd-topic"
	FastForward   = "Merge ff-topic"
	Gitlink       = "Merge sub-topic"
	RenameModify  = "Merge rename-topic"
	Identical     = "Merge same-topic"
	Binary        = "Merge binary-topic"
	MultiFile     = "Merge multi-topic"
	UnionAttr     = "Merge union-topic"
	NoMergeAttr   = "Merge nomerge-topic"
	LateAttr      = "Merge late-topic"
	OddPathName   = "odd\nname \"q\".txt"
	SpacePathName = "dir with space/ü.txt"
)

// gitBinary finds the real git program once. Building the history takes a
// few hundred commands, and the /usr/bin/git shim on macOS makes each one
// several times slower.
var gitBinary = sync.OnceValue(func() string {
	out, err := exec.Command("git", "--exec-path").Output()
	if err != nil {
		return "git"
	}
	real := filepath.Join(strings.TrimSpace(string(out)), "git")
	if _, err := os.Stat(real); err != nil {
		return "git"
	}
	return real
})

// New creates an empty repository on a branch called main.
func New(t testing.TB) *Repo {
	t.Helper()
	r := &Repo{Dir: t.TempDir(), t: t, clock: 1_700_000_000}
	r.Git("init", "--quiet", "--initial-branch=main", ".")
	return r
}

// TryGit runs git in the working tree and returns its combined output.
// Every command advances a fake clock by one minute so that commit dates,
// and therefore commit ids, are the same on every run.
func (r *Repo) TryGit(args ...string) (string, error) {
	r.clock += 60
	date := fmt.Sprintf("@%d +0000", r.clock)
	cmd := exec.Command(gitBinary(), args...)
	cmd.Dir = r.Dir
	cmd.Env = append(os.Environ(),
		"GIT_CONFIG_GLOBAL="+os.DevNull,
		"GIT_CONFIG_NOSYSTEM=1",
		"GIT_AUTHOR_NAME=Synthetic Author",
		"GIT_AUTHOR_EMAIL=author@example.invalid",
		"GIT_COMMITTER_NAME=Synthetic Committer",
		"GIT_COMMITTER_EMAIL=committer@example.invalid",
		"GIT_AUTHOR_DATE="+date,
		"GIT_COMMITTER_DATE="+date,
		"LC_ALL=C",
	)
	var out bytes.Buffer
	cmd.Stdout = &out
	cmd.Stderr = &out
	err := cmd.Run()
	return strings.TrimSpace(out.String()), err
}

// Git runs git and fails the test if the command fails.
func (r *Repo) Git(args ...string) string {
	r.t.Helper()
	out, err := r.TryGit(args...)
	if err != nil {
		r.t.Fatalf("git %s: %v\n%s", strings.Join(args, " "), err, out)
	}
	return out
}

// Write creates or replaces a file in the working tree.
func (r *Repo) Write(path, content string) {
	r.t.Helper()
	full := filepath.Join(r.Dir, path)
	if err := os.MkdirAll(filepath.Dir(full), 0o755); err != nil {
		r.t.Fatal(err)
	}
	if err := os.WriteFile(full, []byte(content), 0o644); err != nil {
		r.t.Fatal(err)
	}
}

// Lines returns n numbered lines. Files built from it are long enough that
// edits to the first and the last line merge without touching each other.
func Lines(tag string, n int) string {
	var b strings.Builder
	for i := 1; i <= n; i++ {
		fmt.Fprintf(&b, "%s line %d\n", tag, i)
	}
	return b.String()
}

// SetLine replaces line n (counting from 1) of a file.
func (r *Repo) SetLine(path string, n int, text string) {
	r.t.Helper()
	full := filepath.Join(r.Dir, path)
	data, err := os.ReadFile(full)
	if err != nil {
		r.t.Fatal(err)
	}
	lines := strings.Split(strings.TrimSuffix(string(data), "\n"), "\n")
	if n < 1 || n > len(lines) {
		r.t.Fatalf("%s has no line %d", path, n)
	}
	lines[n-1] = text
	if err := os.WriteFile(full, []byte(strings.Join(lines, "\n")+"\n"), 0o644); err != nil {
		r.t.Fatal(err)
	}
}

// resolve settles a conflicted file: it puts back the text every file starts
// with and changes one line. A conflicted file holds marker lines, so
// editing it by line number would hit the wrong line.
func (r *Repo) resolve(path string, n int, text string) {
	r.t.Helper()
	r.Write(path, Lines(path, 12))
	r.SetLine(path, n, text)
}

// Commit stages everything and commits it.
func (r *Repo) Commit(message string) string {
	r.t.Helper()
	r.Git("add", "-A")
	r.Git("commit", "--quiet", "--allow-empty", "-m", message)
	return r.Git("rev-parse", "HEAD")
}

// Branch creates a branch at the current commit and switches to it.
func (r *Repo) Branch(name string) { r.t.Helper(); r.Git("checkout", "--quiet", "-b", name) }

// Checkout switches to an existing branch.
func (r *Repo) Checkout(name string) { r.t.Helper(); r.Git("checkout", "--quiet", name) }

// StartMerge begins a merge and stops before committing. It reports whether
// git merged without conflicts.
func (r *Repo) StartMerge(branches ...string) bool {
	r.t.Helper()
	out, err := r.TryGit(append([]string{"merge", "--no-ff", "--no-commit"}, branches...)...)
	if err == nil {
		return true
	}
	if !strings.Contains(out, "CONFLICT") && !strings.Contains(out, "Automatic merge failed") {
		r.t.Fatalf("git merge %v: %v\n%s", branches, err, out)
	}
	return false
}

// mustMerge begins a merge and fails the test unless git's verdict is the
// one the scenario was written for.
func (r *Repo) mustMerge(wantClean bool, branch string) {
	r.t.Helper()
	if got := r.StartMerge(branch); got != wantClean {
		r.t.Fatalf("merge of %s: clean=%v, scenario expects clean=%v", branch, got, wantClean)
	}
}

// topic runs fn on a new branch and returns to main.
func (r *Repo) topic(name string, fn func()) {
	r.t.Helper()
	r.Branch(name)
	fn()
	r.Checkout("main")
}

// Build creates the full synthetic history and returns the repository. The
// default branch is main and HEAD is its tip.
func Build(t testing.TB) *Repo {
	t.Helper()
	r := New(t)

	for _, name := range []string{"a.c", "b.c", "c.c", "d.c", "e.c", "k.c", "z.c", "mode.txt", "same.c",
		"old.c", "gone.c", "m1.c", "m2.c", "m3.c", "long.c", "kind.txt", OddPathName, SpacePathName} {
		r.Write(name, Lines(name, 12))
	}
	r.Write("run.sh", "#!/bin/sh\n"+Lines("run", 12))
	if err := os.Chmod(filepath.Join(r.Dir, "run.sh"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink("a.c", filepath.Join(r.Dir, "link")); err != nil {
		t.Fatal(err)
	}
	r.Write("blob.bin", "\x00\x01\x02 base \x00\xff")
	r.Commit("Start")

	// Both sides edit a.c in different places. Git merges it.
	r.topic("clean-topic", func() {
		r.SetLine("a.c", 1, "a.c first line from the topic")
		r.Write("t1.c", Lines("t1", 3))
		r.Commit("Topic edits the top of a.c")
	})
	r.SetLine("a.c", 12, "a.c last line from main")
	r.SetLine("b.c", 1, "b.c from main")
	r.Commit("Main edits the bottom of a.c")
	r.mustMerge(true, "clean-topic")
	r.Commit(Clean)

	// Both sides edit the same line. A person picks a third text.
	r.topic("conflict-topic", func() {
		r.SetLine("c.c", 5, "c.c line 5 from the topic")
		r.Commit("Topic edits c.c line 5")
	})
	r.SetLine("c.c", 5, "c.c line 5 from main")
	r.Commit("Main edits c.c line 5")
	r.mustMerge(false, "conflict-topic")
	r.resolve("c.c", 5, "c.c line 5 resolved by hand")
	r.Commit(Conflict)

	// Git merges cleanly, then a person changes an unrelated file before
	// committing the merge.
	r.topic("edited-topic", func() {
		r.SetLine("d.c", 1, "d.c first line from the topic")
		r.Commit("Topic edits the top of d.c")
	})
	r.SetLine("d.c", 12, "d.c last line from main")
	r.Commit("Main edits the bottom of d.c")
	r.mustMerge(true, "edited-topic")
	r.SetLine("b.c", 6, "b.c slipped into the merge commit")
	r.Commit(HandEdited)

	// Three parents.
	r.topic("oct-a", func() { r.Write("oa.c", Lines("oa", 3)); r.Commit("Add oa.c") })
	r.topic("oct-b", func() { r.Write("ob.c", Lines("ob", 3)); r.Commit("Add ob.c") })
	r.Write("om.c", Lines("om", 3))
	r.Commit("Add om.c")
	if !r.StartMerge("oct-a", "oct-b") {
		t.Fatal("octopus merge conflicted")
	}
	r.Commit(Octopus)

	// Criss-cross: each branch merges the other, so the final merge has two
	// merge bases.
	r.Branch("right")
	r.Checkout("main")
	r.Write("x.c", Lines("x", 12))
	left := r.Commit("Main adds x.c")
	r.Checkout("right")
	r.Write("y.c", Lines("y", 12))
	r.Commit("Right adds y.c")
	r.Checkout("main")
	r.mustMerge(true, "right")
	r.Commit(Cross1)
	r.Checkout("right")
	r.mustMerge(true, left)
	r.Commit(Cross2)
	r.SetLine("z.c", 12, "z.c last line from right")
	r.Commit("Right edits the bottom of z.c")
	r.Checkout("main")
	r.SetLine("z.c", 1, "z.c first line from main")
	r.Commit("Main edits the top of z.c")
	r.mustMerge(true, "right")
	r.Commit(Cross3)

	// Both sides add new.c with different text, and same.h with equal text.
	r.topic("add-topic", func() {
		r.Write("new.c", "added by the topic\n")
		r.Write("same.h", "added by both\n")
		r.Commit("Topic adds new.c")
	})
	r.Write("new.c", "added by main\n")
	r.Write("same.h", "added by both\n")
	r.Commit("Main adds new.c")
	r.mustMerge(false, "add-topic")
	r.Write("new.c", "added by both, joined by hand\n")
	r.Commit(AddAdd)

	// Theirs deletes a file that ours modified. The deletion wins.
	r.topic("del-topic", func() { r.Git("rm", "--quiet", "e.c"); r.Commit("Topic deletes e.c") })
	r.SetLine("e.c", 3, "e.c line 3 from main")
	r.Commit("Main edits e.c")
	r.mustMerge(false, "del-topic")
	r.Git("rm", "--quiet", "e.c")
	r.Commit(DeleteModify)

	// Ours deletes a file that theirs modified. The modification wins.
	r.topic("keep-topic", func() { r.SetLine("k.c", 3, "k.c line 3 from the topic"); r.Commit("Topic edits k.c") })
	r.Git("rm", "--quiet", "k.c")
	r.Commit("Main deletes k.c")
	r.mustMerge(false, "keep-topic")
	r.Git("add", "k.c")
	r.Commit(ModifyDelete)

	// A branch with no common ancestor.
	r.Git("checkout", "--quiet", "--orphan", "import")
	r.Git("rm", "--quiet", "-rf", ".")
	r.Write("imported/lib.c", Lines("lib", 5))
	r.Commit("Import a library")
	r.Checkout("main")
	if out, err := r.TryGit("merge", "--no-ff", "--no-commit", "--allow-unrelated-histories", "import"); err != nil {
		t.Fatalf("unrelated merge: %v\n%s", err, out)
	}
	r.Commit(Unrelated)

	// A topic that merges main into itself. That merge is not on the first
	// parent chain of main.
	r.Branch("long-topic")
	r.SetLine("long.c", 1, "long.c first line from the topic")
	r.Commit("Topic edits long.c")
	r.Checkout("main")
	r.SetLine("long.c", 12, "long.c last line from main")
	r.Commit("Main edits long.c")
	r.Checkout("long-topic")
	r.mustMerge(true, "main")
	r.Commit(BackMerge)
	r.SetLine("long.c", 6, "long.c middle line from the topic")
	r.Commit("Topic edits long.c again")
	r.Checkout("main")
	r.Write("after.c", Lines("after", 3))
	r.Commit("Main adds after.c")
	r.mustMerge(true, "long-topic")
	r.Commit(LongTopic)

	// Modes: an executable bit set by one side while the other edits the
	// text, an executable file edited by both, a symbolic link retargeted,
	// a file turned into a symbolic link, and a path with a space and a
	// non-ASCII letter.
	r.topic("mode-topic", func() {
		if err := os.Chmod(filepath.Join(r.Dir, "mode.txt"), 0o755); err != nil {
			t.Fatal(err)
		}
		r.SetLine("run.sh", 2, "run line 1 from the topic")
		r.SetLine(SpacePathName, 2, "edited by the topic")
		if err := os.Remove(filepath.Join(r.Dir, "link")); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink("b.c", filepath.Join(r.Dir, "link")); err != nil {
			t.Fatal(err)
		}
		if err := os.Remove(filepath.Join(r.Dir, "kind.txt")); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink("a.c", filepath.Join(r.Dir, "kind.txt")); err != nil {
			t.Fatal(err)
		}
		r.Commit("Topic changes modes")
	})
	r.SetLine("mode.txt", 12, "mode.txt last line from main")
	r.SetLine("run.sh", 13, "run line 12 from main")
	r.Commit("Main edits mode.txt and run.sh")
	r.mustMerge(true, "mode-topic")
	r.Commit(Modes)

	// A conflicted path that contains a newline and quotes.
	r.topic("odd-topic", func() { r.SetLine(OddPathName, 4, "from the topic"); r.Commit("Topic edits the odd path") })
	r.SetLine(OddPathName, 4, "from main")
	r.Commit("Main edits the odd path")
	r.mustMerge(false, "odd-topic")
	r.resolve(OddPathName, 4, "from both")
	r.Commit(OddPath)

	// A merge that could have been a fast-forward.
	r.topic("ff-topic", func() { r.Write("ff.c", Lines("ff", 3)); r.Commit("Topic adds ff.c") })
	r.mustMerge(true, "ff-topic")
	r.Commit(FastForward)

	// A submodule pointer changed by both sides. The ids are made up: git
	// records them without needing the commits.
	gitlink := func(id string) {
		r.Git("update-index", "--add", "--cacheinfo", "160000,"+strings.Repeat(id, 40)+",sub")
	}
	if err := os.Mkdir(filepath.Join(r.Dir, "sub"), 0o755); err != nil {
		t.Fatal(err)
	}
	gitlink("1")
	r.Git("commit", "--quiet", "-m", "Add a submodule pointer")
	r.Branch("sub-topic")
	gitlink("2")
	r.Git("commit", "--quiet", "-m", "Topic moves the submodule")
	r.Checkout("main")
	gitlink("3")
	r.Git("commit", "--quiet", "-m", "Main moves the submodule")
	r.mustMerge(false, "sub-topic")
	gitlink("3")
	r.Git("commit", "--quiet", "-m", Gitlink)

	// One side renames a file, the other edits it. Git follows the rename,
	// so the merge is clean even though the old path changed on both sides.
	r.topic("rename-topic", func() { r.Git("mv", "old.c", "renamed.c"); r.Commit("Topic renames old.c") })
	r.SetLine("old.c", 6, "old.c line 6 from main")
	r.Commit("Main edits old.c")
	r.mustMerge(true, "rename-topic")
	r.Commit(RenameModify)

	// Both sides make the same edit and both delete the same file.
	r.topic("same-topic", func() {
		r.SetLine("same.c", 2, "same.c line 2, identical on both sides")
		r.Git("rm", "--quiet", "gone.c")
		r.Commit("Topic edits same.c")
	})
	r.SetLine("same.c", 2, "same.c line 2, identical on both sides")
	r.Git("rm", "--quiet", "gone.c")
	r.SetLine("b.c", 12, "b.c last line from main")
	r.Commit("Main edits same.c")
	r.mustMerge(true, "same-topic")
	r.Commit(Identical)

	// A binary file changed by both sides.
	r.topic("binary-topic", func() { r.Write("blob.bin", "\x00\x01\x02 topic \x00\xff"); r.Commit("Topic changes blob.bin") })
	r.Write("blob.bin", "\x00\x01\x02 main \x00\xff")
	r.Commit("Main changes blob.bin")
	r.mustMerge(false, "binary-topic")
	r.Write("blob.bin", "\x00\x01\x02 chosen \x00\xff")
	r.Commit(Binary)

	// Three files changed by both sides, only two of them in conflict.
	r.topic("multi-topic", func() {
		r.SetLine("m1.c", 5, "m1.c line 5 from the topic")
		r.SetLine("m2.c", 1, "m2.c first line from the topic")
		r.SetLine("m3.c", 5, "m3.c line 5 from the topic")
		r.Commit("Topic edits three files")
	})
	r.SetLine("m1.c", 5, "m1.c line 5 from main")
	r.SetLine("m2.c", 12, "m2.c last line from main")
	r.SetLine("m3.c", 5, "m3.c line 5 from main")
	r.Commit("Main edits three files")
	r.mustMerge(false, "multi-topic")
	r.resolve("m1.c", 5, "m1.c line 5 settled")
	r.resolve("m3.c", 5, "m3.c line 5 settled")
	r.Commit(MultiFile)

	// Attributes. On main, before the topics start, notes.txt is marked
	// merge=union and data.txt is marked -merge. "git merge" in a checkout
	// of main applies both. A merge that ignores attributes does not.
	r.Write(".gitattributes", "notes.txt merge=union\ndata.txt -merge\n")
	for _, name := range []string{"notes.txt", "data.txt", "late.txt"} {
		r.Write(name, Lines(name, 12))
	}
	r.Commit("Mark notes.txt and data.txt")

	// Both sides edit the same line of the union file. With attributes git
	// keeps both lines and reports no conflict.
	r.topic("union-topic", func() {
		r.SetLine("notes.txt", 5, "notes.txt line 5 from the topic")
		r.Commit("Topic edits notes.txt")
	})
	r.SetLine("notes.txt", 5, "notes.txt line 5 from main")
	r.Commit("Main edits notes.txt")
	r.mustMerge(true, "union-topic")
	r.Commit(UnionAttr)

	// Both sides edit different ends of the -merge file. A text merge
	// would join them. With attributes git refuses, and a person does by
	// hand exactly what the text merge would have done.
	r.topic("nomerge-topic", func() {
		r.SetLine("data.txt", 1, "data.txt first line from the topic")
		r.Commit("Topic edits data.txt")
	})
	r.SetLine("data.txt", 12, "data.txt last line from main")
	r.Commit("Main edits data.txt")
	r.mustMerge(false, "nomerge-topic")
	r.resolve("data.txt", 1, "data.txt first line from the topic")
	r.SetLine("data.txt", 12, "data.txt last line from main")
	r.Commit(NoMergeAttr)

	// The topic marks late.txt merge=union, main does not. Attributes come
	// from the checkout, which is main, so the mark has no effect yet.
	r.topic("late-topic", func() {
		r.Write(".gitattributes", "notes.txt merge=union\ndata.txt -merge\nlate.txt merge=union\n")
		r.SetLine("late.txt", 5, "late.txt line 5 from the topic")
		r.Commit("Topic marks and edits late.txt")
	})
	r.SetLine("late.txt", 5, "late.txt line 5 from main")
	r.Commit("Main edits late.txt")
	r.mustMerge(false, "late-topic")
	r.resolve("late.txt", 5, "late.txt line 5 settled")
	r.Commit(LateAttr)

	r.Write("end.c", Lines("end", 3))
	r.Commit("Finish")
	return r
}
