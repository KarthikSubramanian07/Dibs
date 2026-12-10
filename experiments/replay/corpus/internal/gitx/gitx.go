// Package gitx drives git plumbing through subprocesses.
//
// Every command runs inside a Workspace: a private bare repository that
// borrows the objects of the source repository through an alternates file.
// This gives two properties the extractor depends on. Objects that
// "git merge-tree" writes land in the workspace, never in the source
// repository. And no configuration of the user or of the source repository
// can change how git merges, so two people who run the extractor with the
// same git version get the same corpus.
package gitx

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
)

// Workspace is a private bare repository layered on a source repository.
type Workspace struct {
	git     string
	dir     string
	env     []string
	source  string
	version string
	empty   string
}

// ExitError reports a git command that ran and exited with a non-zero status.
// Callers inspect Code where git uses the status as an answer, for example
// "merge-base" exiting 1 when two commits share no history.
type ExitError struct {
	Args   []string
	Code   int
	Stderr string
}

func (e *ExitError) Error() string {
	msg := strings.TrimSpace(e.Stderr)
	if msg == "" {
		msg = "no message on stderr"
	}
	return fmt.Sprintf("git %s: exit status %d: %s", strings.Join(e.Args, " "), e.Code, msg)
}

// Open creates (or reuses) the workspace at dir on top of the repository at
// source. The source may be bare or have a working tree.
func Open(ctx context.Context, source, dir string) (*Workspace, error) {
	git, err := findGit(ctx)
	if err != nil {
		return nil, err
	}
	w := &Workspace{git: git, env: cleanEnv(os.Environ())}

	version, err := w.raw(ctx, "", "version")
	if err != nil {
		return nil, err
	}
	w.version = strings.TrimSpace(string(version))

	absSource, err := filepath.Abs(source)
	if err != nil {
		return nil, err
	}
	gitDir, err := w.raw(ctx, absSource, "rev-parse", "--absolute-git-dir")
	if err != nil {
		return nil, fmt.Errorf("%s is not a git repository: %w", source, err)
	}
	w.source = strings.TrimRight(string(gitDir), "\n")

	objects, err := w.raw(ctx, absSource, "rev-parse", "--git-path", "objects")
	if err != nil {
		return nil, err
	}
	objectDir := strings.TrimRight(string(objects), "\n")
	if !filepath.IsAbs(objectDir) {
		objectDir = filepath.Join(absSource, objectDir)
	}
	format, err := w.raw(ctx, absSource, "rev-parse", "--show-object-format")
	if err != nil {
		return nil, err
	}

	w.dir, err = filepath.Abs(dir)
	if err != nil {
		return nil, err
	}
	if _, err := w.raw(ctx, "", "init", "--quiet", "--bare",
		"--object-format="+strings.TrimSpace(string(format)), w.dir); err != nil {
		return nil, err
	}
	alternates := filepath.Join(w.dir, "objects", "info", "alternates")
	if err := os.MkdirAll(filepath.Dir(alternates), 0o755); err != nil {
		return nil, err
	}
	if err := os.WriteFile(alternates, []byte(objectDir+"\n"), 0o644); err != nil {
		return nil, err
	}

	// Writing the empty tree makes "diff against nothing" an ordinary tree
	// diff, which is how merges without a common ancestor are described.
	empty, err := w.Output(ctx, "hash-object", "-w", "-t", "tree", os.DevNull)
	if err != nil {
		return nil, err
	}
	w.empty = strings.TrimSpace(string(empty))
	return w, nil
}

// findGit returns the real git binary. On macOS /usr/bin/git is a shim that
// adds several milliseconds to every start, which matters when a run starts
// tens of thousands of short commands.
func findGit(ctx context.Context) (string, error) {
	path, err := exec.LookPath("git")
	if err != nil {
		return "", fmt.Errorf("git not found in PATH: %w", err)
	}
	out, err := exec.CommandContext(ctx, path, "--exec-path").Output()
	if err != nil {
		return path, nil
	}
	real := filepath.Join(strings.TrimSpace(string(out)), "git")
	if info, err := os.Stat(real); err == nil && !info.IsDir() {
		return real, nil
	}
	return path, nil
}

// cleanEnv removes every GIT_ variable inherited from the caller and pins
// the settings that could otherwise change results between machines.
func cleanEnv(parent []string) []string {
	env := make([]string, 0, len(parent)+12)
	for _, kv := range parent {
		if !strings.HasPrefix(kv, "GIT_") {
			env = append(env, kv)
		}
	}
	return append(env,
		"GIT_CONFIG_GLOBAL="+os.DevNull,
		"GIT_CONFIG_SYSTEM="+os.DevNull,
		"GIT_CONFIG_NOSYSTEM=1",
		"GIT_ATTR_NOSYSTEM=1",
		// The per-user attributes file is found through a default path, not
		// through the global config, so it has to be switched off by name.
		"GIT_CONFIG_COUNT=1",
		"GIT_CONFIG_KEY_0=core.attributesFile",
		"GIT_CONFIG_VALUE_0="+os.DevNull,
		"GIT_NO_REPLACE_OBJECTS=1",
		"GIT_NO_LAZY_FETCH=1",
		"GIT_TERMINAL_PROMPT=0",
		"LC_ALL=C",
		"TZ=UTC",
	)
}

// raw runs git without selecting the workspace. cwd may be empty.
func (w *Workspace) raw(ctx context.Context, cwd string, args ...string) ([]byte, error) {
	cmd := exec.CommandContext(ctx, w.git, args...)
	cmd.Env = w.env
	cmd.Dir = cwd
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	out, err := cmd.Output()
	if err != nil {
		var exit *exec.ExitError
		if errors.As(err, &exit) {
			return out, &ExitError{Args: args, Code: exit.ExitCode(), Stderr: stderr.String()}
		}
		return out, fmt.Errorf("git %s: %w", strings.Join(args, " "), err)
	}
	return out, nil
}

// Output runs one git command in the workspace and returns its standard
// output. A non-zero exit status is returned as *ExitError together with
// whatever the command printed.
func (w *Workspace) Output(ctx context.Context, args ...string) ([]byte, error) {
	return w.raw(ctx, "", append([]string{"--git-dir=" + w.dir}, args...)...)
}

// Dir is the workspace's git directory.
func (w *Workspace) Dir() string { return w.dir }

// Source is the absolute git directory of the source repository.
func (w *Workspace) Source() string { return w.source }

// Version is the output of "git version".
func (w *Workspace) Version() string { return w.version }

// EmptyTree is the id of the tree with no entries.
func (w *Workspace) EmptyTree() string { return w.empty }

// ResolveCommit turns a revision of the source repository into a commit id.
// This is the only command that reads the source repository's refs.
func (w *Workspace) ResolveCommit(ctx context.Context, rev string) (string, error) {
	out, err := w.raw(ctx, "", "--git-dir="+w.source, "rev-parse", "--verify", "--quiet",
		"--end-of-options", rev+"^{commit}")
	if err != nil {
		return "", fmt.Errorf("cannot resolve %q to a commit: %w", rev, err)
	}
	return strings.TrimSpace(string(out)), nil
}

// WriteCommitGraph writes a commit-graph for everything reachable from tip
// into the workspace. Without it each "merge-base" has to inflate commits
// from the pack, which is about ten times slower on a large history.
func (w *Workspace) WriteCommitGraph(ctx context.Context, tip string) error {
	cmd := exec.CommandContext(ctx, w.git, "--git-dir="+w.dir, "commit-graph", "write", "--stdin-commits")
	cmd.Env = w.env
	cmd.Stdin = strings.NewReader(tip + "\n")
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	if err := cmd.Run(); err != nil {
		return fmt.Errorf("git commit-graph write: %w: %s", err, strings.TrimSpace(stderr.String()))
	}
	return nil
}

// MergeBases returns every best common ancestor of a and b, in the order
// "git merge-base --all" prints them. The result is empty when the two
// commits share no history.
func (w *Workspace) MergeBases(ctx context.Context, a, b string) ([]string, error) {
	out, err := w.Output(ctx, "merge-base", "--all", a, b)
	if err != nil {
		var exit *ExitError
		if errors.As(err, &exit) && exit.Code == 1 && len(out) == 0 {
			return nil, nil
		}
		return nil, err
	}
	return strings.Fields(string(out)), nil
}

// IsHex reports whether s looks like a full or abbreviated object id. Batch
// requests are built from ids, so anything else must never reach a pipe.
func IsHex(s string) bool {
	if len(s) < 4 || len(s) > 64 {
		return false
	}
	for i := 0; i < len(s); i++ {
		c := s[i]
		if (c < '0' || c > '9') && (c < 'a' || c > 'f') {
			return false
		}
	}
	return true
}
