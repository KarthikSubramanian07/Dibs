// Package gitx runs Git commands for maitred with a controlled environment.
package gitx

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"strings"
)

// Repo is a Git repository on disk.
type Repo struct {
	Dir string
}

// Error is a failed Git command.
type Error struct {
	Args     []string
	ExitCode int
	Stderr   string
}

func (e *Error) Error() string {
	return fmt.Sprintf("git %s: exit %d: %s", strings.Join(e.Args, " "), e.ExitCode, strings.TrimSpace(e.Stderr))
}

// redirecting lists the variables that would point Git at another
// repository than the directory a command runs in. maitred may be started
// from a Git hook or an agent shell that has them set.
var redirecting = map[string]bool{
	"GIT_DIR": true, "GIT_WORK_TREE": true, "GIT_INDEX_FILE": true, "GIT_COMMON_DIR": true,
	"GIT_OBJECT_DIRECTORY": true, "GIT_ALTERNATE_OBJECT_DIRECTORIES": true,
	"GIT_NAMESPACE": true, "GIT_PREFIX": true,
}

// Env returns the environment for a child process that works in a Git
// repository: the current one without the redirecting variables, plus extra.
func Env(extra ...string) []string {
	var env []string
	for _, kv := range os.Environ() {
		name, _, _ := strings.Cut(kv, "=")
		if !redirecting[name] {
			env = append(env, kv)
		}
	}
	env = append(env, "GIT_TERMINAL_PROMPT=0", "LC_ALL=C")
	return append(env, extra...)
}

// Run runs git in the repository and returns its trimmed standard output.
func (r Repo) Run(ctx context.Context, args ...string) (string, error) {
	return r.RunIn(ctx, r.Dir, nil, args...)
}

// RunIn runs git in dir, which may be a linked worktree, with extra
// environment variables.
func (r Repo) RunIn(ctx context.Context, dir string, env []string, args ...string) (string, error) {
	cmd := exec.CommandContext(ctx, "git", args...)
	cmd.Dir = dir
	cmd.Env = Env(env...)
	var stdout, stderr bytes.Buffer
	cmd.Stdout, cmd.Stderr = &stdout, &stderr
	if err := cmd.Run(); err != nil {
		var exit *exec.ExitError
		if errors.As(err, &exit) {
			return strings.TrimSpace(stdout.String()), &Error{Args: args, ExitCode: exit.ExitCode(), Stderr: stderr.String()}
		}
		return "", fmt.Errorf("git %s: %w", strings.Join(args, " "), err)
	}
	return strings.TrimSpace(stdout.String()), nil
}

// Resolve turns a revision into a full commit id. It reports false if the
// revision does not name a commit.
func (r Repo) Resolve(ctx context.Context, rev string) (string, bool, error) {
	// A revision that starts with a dash would be read as an option.
	if rev == "" || strings.HasPrefix(rev, "-") {
		return "", false, nil
	}
	out, err := r.Run(ctx, "rev-parse", "--verify", "--quiet", "--end-of-options", rev+"^{commit}")
	var gitErr *Error
	if errors.As(err, &gitErr) {
		return "", false, nil
	}
	if err != nil {
		return "", false, err
	}
	return out, true, nil
}
