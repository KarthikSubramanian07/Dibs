package gitx

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/KarthikSubramanian07/Dibs/simon/internal/testrepo"
)

var ctx = context.Background()

func TestRunAndErrors(t *testing.T) {
	repo := testrepo.New(t, nil)
	git := Repo{Dir: repo.Dir}

	out, err := git.Run(ctx, "rev-parse", "refs/heads/main")
	if err != nil || out != repo.Trunk() {
		t.Fatalf("rev-parse: %q, %v", out, err)
	}

	_, err = git.Run(ctx, "rev-parse", "--verify", "refs/heads/nope")
	var gitErr *Error
	if !errors.As(err, &gitErr) || gitErr.ExitCode == 0 || !strings.Contains(gitErr.Error(), "rev-parse --verify refs/heads/nope") {
		t.Fatalf("a failing command: %v", err)
	}
	if strings.HasSuffix(gitErr.Error(), "\n") {
		t.Fatalf("the error keeps the trailing newline of stderr: %q", gitErr.Error())
	}

	cancelled, cancel := context.WithCancel(ctx)
	cancel()
	if _, err := git.Run(cancelled, "status"); err == nil {
		t.Fatal("a command ran with a cancelled context")
	}
}

func TestRunInAWorktreeWithExtraEnvironment(t *testing.T) {
	repo := testrepo.New(t, nil)
	wt := repo.Worktree("ann")
	git := Repo{Dir: repo.Dir}

	branch, err := git.RunIn(ctx, wt.Dir, nil, "rev-parse", "--abbrev-ref", "HEAD")
	if err != nil || branch != "ann" {
		t.Fatalf("branch of the worktree: %q, %v", branch, err)
	}
	name, err := git.RunIn(ctx, wt.Dir, []string{"GIT_AUTHOR_NAME=someone", "GIT_AUTHOR_EMAIL=someone@localhost"}, "var", "GIT_AUTHOR_IDENT")
	if err != nil || !strings.HasPrefix(name, "someone ") {
		t.Fatalf("author from the extra environment: %q, %v", name, err)
	}
}

func TestResolve(t *testing.T) {
	repo := testrepo.New(t, nil)
	git := Repo{Dir: repo.Dir}
	trunk := repo.Trunk()

	for rev, want := range map[string]string{
		"main": trunk, "refs/heads/main": trunk, trunk: trunk, trunk[:12]: trunk,
		"": "", "nope": "", "0123456789abcdef0123456789abcdef01234567": "",
		// These would be options if they reached the command line as
		// they are.
		"--all": "", "-h": "", "--output=/tmp/x": "",
		// A tree is an object but not a commit.
		trunk + "^{tree}": "",
	} {
		got, ok, err := git.Resolve(ctx, rev)
		if err != nil || got != want || ok != (want != "") {
			t.Errorf("Resolve(%q) = %q, %v, %v, want %q", rev, got, ok, err, want)
		}
	}
}

// A Git hook or an agent shell sets variables that point Git at one
// repository no matter where a command runs. simon must not follow them.
func TestEnvironmentDoesNotRedirectGit(t *testing.T) {
	repo := testrepo.New(t, nil)
	elsewhere := filepath.Join(t.TempDir(), "elsewhere")
	if err := os.MkdirAll(elsewhere, 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("GIT_DIR", elsewhere)
	t.Setenv("GIT_WORK_TREE", elsewhere)
	t.Setenv("GIT_INDEX_FILE", filepath.Join(elsewhere, "index"))
	t.Setenv("KEPT_VARIABLE", "kept")

	out, err := Repo{Dir: repo.Dir}.Run(ctx, "rev-parse", "refs/heads/main")
	if err != nil || len(out) != 40 {
		t.Fatalf("git followed the redirecting variables: %q, %v", out, err)
	}

	env := Env("EXTRA=1")
	has := func(prefix string) bool {
		for _, kv := range env {
			if strings.HasPrefix(kv, prefix) {
				return true
			}
		}
		return false
	}
	if has("GIT_DIR=") || has("GIT_WORK_TREE=") || has("GIT_INDEX_FILE=") {
		t.Fatalf("redirecting variables are passed on: %v", env)
	}
	if !has("KEPT_VARIABLE=kept") || !has("EXTRA=1") || !has("GIT_TERMINAL_PROMPT=0") {
		t.Fatal("the rest of the environment is not passed on")
	}
}
