package house

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"

	"github.com/KarthikSubramanian07/Dibs/simon/core"
	"github.com/KarthikSubramanian07/Dibs/simon/entity"
	"github.com/KarthikSubramanian07/Dibs/simon/gitx"
)

// counterLine is the line the house adds to a function body, or counts up
// when it is already there.
var counterLine = regexp.MustCompile(`^([ \t]*)_revision = (\d+)[ \t]*$`)

// counterComment is the comment the house puts at the end of a variable's
// last line, or counts up when it is already there.
var counterComment = regexp.MustCompile(`([ \t]+)(#|//) _revision (\d+)[ \t]*$`)

// Bump returns src with one change inside entity e, and nowhere else.
//
// In a function or method, the first line of the body becomes or stays
// "_revision = N", with N one higher than before. The line takes the
// indentation of the body, so the file stays valid in Python and in the
// toy language of the tests, and the name is local to the function. It
// needs the entity's first line to end before the entity does.
//
// A variable has no body to put a statement in: a line "_revision = 1"
// next to it would be a new variable of its own, var:_revision, that the
// visitor holds no dibs on, and the gate would turn the landing down as
// unclaimed. So the house counts in a comment at the end of the variable's
// last line instead, "  # _revision N", which the index puts in the
// variable's own body.
func Bump(src []byte, e core.Entity) ([]byte, error) {
	if e.StartByte < 0 || e.EndByte > len(src) || e.StartByte >= e.EndByte {
		return nil, fmt.Errorf("%s: byte range %d..%d is outside the file", e.ID, e.StartByte, e.EndByte)
	}
	if isVariable(e) {
		return bumpVariable(src, e)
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

// isVariable says whether e is a variable, by its kind or, when the kind
// is not filled in, by its id.
func isVariable(e core.Entity) bool {
	return e.Kind == "var" || (e.Kind == "" && strings.Contains(e.ID, "#var:"))
}

// commentMarks maps a file extension to its line comment.
var commentMarks = map[string]string{
	".py": "#", ".pyi": "#", ".rb": "#", ".sh": "#",
	".go": "//", ".c": "//", ".h": "//", ".cc": "//", ".cpp": "//", ".hpp": "//",
	".js": "//", ".jsx": "//", ".ts": "//", ".tsx": "//", ".rs": "//", ".java": "//",
}

func bumpVariable(src []byte, e core.Entity) ([]byte, error) {
	mark, ok := commentMarks[strings.ToLower(path.Ext(e.Path))]
	if !ok && e.Path == "" {
		mark, ok = commentMarks[strings.ToLower(path.Ext(entity.Path(e.ID)))]
	}
	if !ok {
		return nil, fmt.Errorf("%s: the house does not know the comment syntax of this file", e.ID)
	}
	// The last line of the variable, from its start to its newline.
	last := e.EndByte
	for last > e.StartByte && src[last-1] == '\n' {
		last--
	}
	lineStart := bytes.LastIndexByte(src[:last], '\n') + 1
	lineEnd := len(src)
	if i := bytes.IndexByte(src[last:], '\n'); i >= 0 {
		lineEnd = last + i
	}
	line := src[lineStart:lineEnd]
	if loc := counterComment.FindSubmatchIndex(line); loc != nil {
		n, _ := strconv.Atoi(string(line[loc[6]:loc[7]]))
		next := fmt.Sprintf("%s%s _revision %d", line[loc[2]:loc[3]], line[loc[4]:loc[5]], n+1)
		return concat(src[:lineStart+loc[0]], []byte(next), src[lineStart+loc[1]:]), nil
	}
	trimmed := bytes.TrimRight(line, " \t")
	end := lineStart + len(trimmed)
	return concat(src[:end], []byte("  "+mark+" _revision 1"), src[lineEnd:]), nil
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
	file := filepath.Join(b.dir, filepath.FromSlash(e.Path))
	src, err := os.ReadFile(file)
	if err != nil {
		return "", err
	}
	out, err := Bump(src, e)
	if err != nil {
		return "", err
	}
	if err := os.WriteFile(file, out, 0o644); err != nil {
		return "", err
	}
	message := fmt.Sprintf("%s: count up _revision in %s", agent, e.Name)
	if _, err := b.repo.RunIn(ctx, b.dir, commitEnv(agent), "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", "commit", "--quiet", "--all", "-m", message); err != nil {
		return "", err
	}
	return b.repo.RunIn(ctx, b.dir, nil, "rev-parse", "HEAD")
}
