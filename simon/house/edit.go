package house

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"sync"

	"github.com/KarthikSubramanian07/Dibs/simon/core"
	"github.com/KarthikSubramanian07/Dibs/simon/gitx"
)

// counterLine is the line the house adds to a function body, or counts up
// when it is already there.
var counterLine = regexp.MustCompile(`^([ \t]*)_revision = (\d+)[ \t]*$`)

// Bump returns src with one change inside entity e: the first line of the
// body becomes or stays "_revision = N", with N one higher than before.
// The line takes the indentation of the body, so the file stays valid in
// Python and in the toy language of the tests. It needs the entity's first
// line to end before the entity does.
func Bump(src []byte, e core.Entity) ([]byte, error) {
	if e.StartByte < 0 || e.EndByte > len(src) || e.StartByte >= e.EndByte {
		return nil, fmt.Errorf("%s: byte range %d..%d is outside the file", e.ID, e.StartByte, e.EndByte)
	}
	nl := bytes.IndexByte(src[e.StartByte:e.EndByte], '\n')
	if nl < 0 {
		return nil, fmt.Errorf("%s is one line long, there is no body to change", e.ID)
	}
	bodyStart := e.StartByte + nl + 1
	lineEnd := bytes.IndexByte(src[bodyStart:], '\n')
	if lineEnd < 0 {
		lineEnd = len(src) - bodyStart
	}
	line := src[bodyStart : bodyStart+lineEnd]
	if m := counterLine.FindSubmatch(line); m != nil {
		n, _ := strconv.Atoi(string(m[2]))
		next := fmt.Sprintf("%s_revision = %d", m[1], n+1)
		return concat(src[:bodyStart], []byte(next), src[bodyStart+lineEnd:]), nil
	}
	indent := line[:len(line)-len(bytes.TrimLeft(line, " \t"))]
	if len(bytes.TrimSpace(line)) == 0 {
		indent = []byte("    ")
	}
	added := append(append([]byte{}, indent...), "_revision = 1\n"...)
	return concat(src[:bodyStart], added, src[bodyStart:]), nil
}

func concat(parts ...[]byte) []byte {
	var out []byte
	for _, p := range parts {
		out = append(out, p...)
	}
	return out
}

// Bench makes the house's commits in one scratch worktree of the sandbox.
// One change at a time: the bots and the visitors take turns.
type Bench struct {
	mu   sync.Mutex
	repo gitx.Repo
	dir  string
}

// NewBench returns a bench that works in dir, a path that must not exist
// yet.
func NewBench(repo gitx.Repo, dir string) *Bench {
	return &Bench{repo: repo, dir: dir}
}

// Change commits Bump of the entity on top of trunk, as the agent, and
// returns the commit. It never moves a branch.
func (b *Bench) Change(ctx context.Context, agent string, e core.Entity, trunk string) (string, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	if _, err := os.Stat(filepath.Join(b.dir, ".git")); errors.Is(err, os.ErrNotExist) {
		if _, err := b.repo.Run(ctx, "worktree", "add", "--quiet", "--detach", "--force", b.dir, trunk); err != nil {
			return "", err
		}
	} else {
		for _, args := range [][]string{{"reset", "--quiet", "--hard"}, {"clean", "--quiet", "-fd"}, {"checkout", "--quiet", "--detach", trunk}} {
			if _, err := b.repo.RunIn(ctx, b.dir, nil, args...); err != nil {
				return "", err
			}
		}
	}
	path := filepath.Join(b.dir, filepath.FromSlash(e.Path))
	src, err := os.ReadFile(path)
	if err != nil {
		return "", err
	}
	out, err := Bump(src, e)
	if err != nil {
		return "", err
	}
	if err := os.WriteFile(path, out, 0o644); err != nil {
		return "", err
	}
	message := fmt.Sprintf("%s: count up _revision in %s", agent, e.Name)
	if _, err := b.repo.RunIn(ctx, b.dir, commitEnv(agent), "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", "commit", "--quiet", "--all", "-m", message); err != nil {
		return "", err
	}
	return b.repo.RunIn(ctx, b.dir, nil, "rev-parse", "HEAD")
}
