// Package testrepo builds small real Git repositories for tests: a trunk
// with a few files in the toy language of core.Fake, and one linked
// worktree per agent, the way agents work under Dibs.
package testrepo

import (
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
)

// Check is a check command for tests. It passes unless a toy file contains
// the word BROKEN, and it prints a short log either way.
const Check = `echo checking; if grep -rn BROKEN --include='*.toy' .; then echo found broken code; exit 1; fi; echo ok`

// CheckLog is what Check prints when it passes.
const CheckLog = "checking\nok\n"

// Repo is a repository with a `main` branch.
type Repo struct {
	Dir string
	t   testing.TB
	// ticks makes every commit one second later than the one before, so
	// that commit ids are the same on every run.
	ticks atomic.Int64
}

// Lib is the content of lib.toy in a new repository. The entities are far
// enough apart that Git's line merge can combine edits to different ones.
const Lib = `# lib
func alpha() {
  return 1
}

# between alpha and beta

func beta() {
  return alpha()
}

# between beta and gamma

func gamma() {
  return beta()
}
`

// New creates a repository with one commit on main. files maps paths to
// contents. With no files, the repository holds lib.toy with the content Lib.
func New(t testing.TB, files map[string]string) *Repo {
	t.Helper()
	// Keep the user's and the system's Git configuration out of tests.
	t.Setenv("GIT_CONFIG_GLOBAL", "/dev/null")
	t.Setenv("GIT_CONFIG_SYSTEM", "/dev/null")

	dir := filepath.Join(t.TempDir(), "repo")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	// Git reports paths with symbolic links resolved.
	dir, err := filepath.EvalSymlinks(dir)
	if err != nil {
		t.Fatal(err)
	}
	r := &Repo{Dir: dir, t: t}
	r.Git("init", "--quiet", "--initial-branch=main")
	if files == nil {
		files = map[string]string{"lib.toy": Lib}
	}
	for path, content := range files {
		write(t, dir, path, content)
	}
	r.Git("add", "--all")
	r.Git("commit", "--quiet", "--message", "Start")
	// Leave main free: the trunk moves by update-ref, and a checkout of
	// main here would go stale.
	r.Git("checkout", "--quiet", "--detach")
	return r
}

// Git runs git in the repository and returns its trimmed output.
func (r *Repo) Git(args ...string) string {
	r.t.Helper()
	return r.gitIn(r.Dir, args...)
}

func (r *Repo) gitIn(dir string, args ...string) string {
	r.t.Helper()
	out, err := r.tryGitIn(dir, args...)
	if err != nil {
		r.t.Fatalf("git %s: %v\n%s", strings.Join(args, " "), err, out)
	}
	return out
}

func (r *Repo) tryGitIn(dir string, args ...string) (string, error) {
	stamp := fmt.Sprintf("@%d +0000", 1_800_000_000+r.ticks.Add(1))
	cmd := exec.Command("git", args...)
	cmd.Dir = dir
	cmd.Env = append(os.Environ(),
		"GIT_AUTHOR_NAME=tester", "GIT_AUTHOR_EMAIL=tester@localhost", "GIT_AUTHOR_DATE="+stamp,
		"GIT_COMMITTER_NAME=tester", "GIT_COMMITTER_EMAIL=tester@localhost", "GIT_COMMITTER_DATE="+stamp,
	)
	out, err := cmd.CombinedOutput()
	return strings.TrimSpace(string(out)), err
}

// Trunk returns the commit main points at.
func (r *Repo) Trunk() string {
	r.t.Helper()
	return r.Git("rev-parse", "refs/heads/main")
}

// Show returns the content of a file at a revision.
func (r *Repo) Show(rev, path string) string {
	r.t.Helper()
	out, err := exec.Command("git", "-C", r.Dir, "show", rev+":"+path).Output()
	if err != nil {
		r.t.Fatalf("git show %s:%s: %v", rev, path, err)
	}
	return string(out)
}

// Worktree is one agent's checkout on its own branch.
type Worktree struct {
	Dir    string
	Branch string
	repo   *Repo
}

// Worktree adds a linked worktree on a new branch that starts at main.
func (r *Repo) Worktree(name string) *Worktree {
	r.t.Helper()
	dir := filepath.Join(filepath.Dir(r.Dir), "wt-"+name)
	r.Git("worktree", "add", "--quiet", "-b", name, dir, "main")
	return &Worktree{Dir: dir, Branch: name, repo: r}
}

// Write replaces a file in the worktree.
func (w *Worktree) Write(path, content string) {
	w.repo.t.Helper()
	write(w.repo.t, w.Dir, path, content)
}

// Read returns a file of the worktree.
func (w *Worktree) Read(path string) string {
	w.repo.t.Helper()
	data, err := os.ReadFile(filepath.Join(w.Dir, path))
	if err != nil {
		w.repo.t.Fatal(err)
	}
	return string(data)
}

// Edit rewrites a file of the worktree by replacing old with new once.
func (w *Worktree) Edit(path, old, new string) {
	w.repo.t.Helper()
	content := w.Read(path)
	if !strings.Contains(content, old) {
		w.repo.t.Fatalf("%s does not contain %q", path, old)
	}
	w.Write(path, strings.Replace(content, old, new, 1))
}

// Commit commits everything in the worktree and returns the commit id.
func (w *Worktree) Commit(message string) string {
	w.repo.t.Helper()
	w.repo.gitIn(w.Dir, "add", "--all")
	w.repo.gitIn(w.Dir, "commit", "--quiet", "--allow-empty", "--message", message)
	return w.repo.gitIn(w.Dir, "rev-parse", "HEAD")
}

// Reset throws away the branch's own work and puts it on the trunk, which
// is what an agent does after a stale rejection before it redoes its edit.
func (w *Worktree) Reset() {
	w.repo.t.Helper()
	w.repo.gitIn(w.Dir, "reset", "--quiet", "--hard", "refs/heads/main")
}

// Sync merges the trunk into the branch, like `dibs sync`. It reports
// whether the merge was clean and aborts it if not.
func (w *Worktree) Sync() bool {
	w.repo.t.Helper()
	if _, err := w.repo.tryGitIn(w.Dir, "merge", "--quiet", "--no-edit", "refs/heads/main"); err != nil {
		w.repo.gitIn(w.Dir, "merge", "--abort")
		return false
	}
	return true
}

func write(t testing.TB, dir, path, content string) {
	t.Helper()
	full := filepath.Join(dir, path)
	if err := os.MkdirAll(filepath.Dir(full), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(full, []byte(content), 0o644); err != nil {
		t.Fatal(err)
	}
}
