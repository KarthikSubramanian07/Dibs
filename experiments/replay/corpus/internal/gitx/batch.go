package gitx

import (
	"bufio"
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"os/exec"
	"strings"
	"sync"
)

// proc is a long-lived git process that answers requests on a pipe. Each
// worker owns its own processes, so none of this is safe for concurrent use.
type proc struct {
	name   string
	cmd    *exec.Cmd
	stdin  io.WriteCloser
	in     *bufio.Writer
	out    *bufio.Reader
	stderr *tail
}

func (w *Workspace) spawn(name string, args ...string) (*proc, error) {
	cmd := exec.Command(w.git, append([]string{"--git-dir=" + w.dir, name}, args...)...)
	cmd.Env = w.env
	stdin, err := cmd.StdinPipe()
	if err != nil {
		return nil, err
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return nil, err
	}
	p := &proc{name: name, cmd: cmd, stdin: stdin, stderr: &tail{limit: 4096}}
	cmd.Stderr = p.stderr
	if err := cmd.Start(); err != nil {
		return nil, fmt.Errorf("start git %s: %w", name, err)
	}
	p.in = bufio.NewWriter(stdin)
	p.out = bufio.NewReaderSize(stdout, 1<<16)
	return p, nil
}

// close ends the process by closing its input, the way these commands
// expect to be told that no more requests are coming.
func (p *proc) close() error {
	_ = p.stdin.Close()
	if err := p.cmd.Wait(); err != nil {
		return fmt.Errorf("git %s: %w: %s", p.name, err, p.stderr.String())
	}
	return nil
}

// abort reaps a process whose answer could not be read and folds what git
// said on stderr into the error.
func (p *proc) abort(cause error) error {
	_ = p.stdin.Close()
	_ = p.cmd.Process.Kill()
	_ = p.cmd.Wait()
	if msg := p.stderr.String(); msg != "" {
		return fmt.Errorf("git %s: %w: %s", p.name, cause, msg)
	}
	return fmt.Errorf("git %s: %w", p.name, cause)
}

// token reads up to the next delimiter and returns the bytes before it.
func (p *proc) token(delim byte) (string, error) {
	b, err := p.out.ReadBytes(delim)
	if err != nil {
		if errors.Is(err, io.EOF) {
			return "", io.ErrUnexpectedEOF
		}
		return "", err
	}
	return string(b[:len(b)-1]), nil
}

// tail keeps the last bytes written to it. Git can print many warnings over
// a long run and only the end is useful in an error message.
type tail struct {
	mu    sync.Mutex
	limit int
	buf   []byte
}

func (t *tail) Write(b []byte) (int, error) {
	t.mu.Lock()
	defer t.mu.Unlock()
	t.buf = append(t.buf, b...)
	if over := len(t.buf) - t.limit; over > 0 {
		t.buf = t.buf[over:]
	}
	return len(b), nil
}

func (t *tail) String() string {
	t.mu.Lock()
	defer t.mu.Unlock()
	return strings.TrimSpace(string(t.buf))
}

// CatFile answers "which tree does this commit point to" through one
// "git cat-file --batch-check" process.
type CatFile struct{ p *proc }

// CatFile starts the process.
func (w *Workspace) CatFile() (*CatFile, error) {
	p, err := w.spawn("cat-file", "--batch-check=%(objectname) %(objecttype)")
	if err != nil {
		return nil, err
	}
	return &CatFile{p: p}, nil
}

// Tree returns the id of the root tree of a commit.
func (c *CatFile) Tree(commit string) (string, error) {
	if !IsHex(commit) {
		return "", fmt.Errorf("not an object id: %q", commit)
	}
	if _, err := c.p.in.WriteString(commit + "^{tree}\n"); err != nil {
		return "", c.p.abort(err)
	}
	if err := c.p.in.Flush(); err != nil {
		return "", c.p.abort(err)
	}
	line, err := c.p.token('\n')
	if err != nil {
		return "", c.p.abort(err)
	}
	oid, kind, ok := strings.Cut(line, " ")
	if !ok || kind != "tree" {
		return "", fmt.Errorf("commit %s has no tree: git cat-file says %q", commit, line)
	}
	return oid, nil
}

// Close stops the process.
func (c *CatFile) Close() error { return c.p.close() }

// RawChange is one entry of a raw tree diff. A mode of 000000 and an all
// zero id mean the path does not exist on that side.
type RawChange struct {
	SrcMode, DstMode string
	SrcOID, DstOID   string
	// Status is A, D, M or T. Renames and copies never appear because
	// rename detection is off.
	Status byte
	// Path holds the bytes git printed. It is not guaranteed to be UTF-8.
	Path string
}

// DiffTree compares pairs of trees through one "git diff-tree --stdin"
// process.
type DiffTree struct{ p *proc }

// diffSentinel is a request line that is not an object id. diff-tree echoes
// such lines and flushes its output, which is the only way to learn that the
// answer to the previous request is complete.
const diffSentinel = "end-of-diff\n"

// DiffTree starts the process.
func (w *Workspace) DiffTree() (*DiffTree, error) {
	p, err := w.spawn("diff-tree", "-r", "-z", "--raw", "--no-abbrev", "--no-renames", "--stdin")
	if err != nil {
		return nil, err
	}
	return &DiffTree{p: p}, nil
}

// Diff lists the paths that differ between two trees, recursively, in path
// order. Both arguments must be tree ids: given commits, diff-tree would
// read the line as "a commit and its parents" instead.
func (d *DiffTree) Diff(from, to string) ([]RawChange, error) {
	if !IsHex(from) || !IsHex(to) {
		return nil, fmt.Errorf("not tree ids: %q %q", from, to)
	}
	if from == to {
		return nil, nil
	}
	if _, err := d.p.in.WriteString(from + " " + to + "\n" + diffSentinel); err != nil {
		return nil, d.p.abort(err)
	}
	if err := d.p.in.Flush(); err != nil {
		return nil, d.p.abort(err)
	}
	header, err := d.p.token('\n')
	if err != nil {
		return nil, d.p.abort(err)
	}
	if header+"\n" == diffSentinel {
		// diff-tree prints nothing at all for an id it cannot read.
		return nil, fmt.Errorf("git diff-tree could not read trees %s and %s", from, to)
	}
	if header != from+" "+to {
		return nil, d.p.abort(fmt.Errorf("unexpected diff header %q", header))
	}
	var changes []RawChange
	for {
		next, err := d.p.out.Peek(1)
		if err != nil {
			return nil, d.p.abort(err)
		}
		if next[0] != ':' {
			line, err := d.p.token('\n')
			if err != nil {
				return nil, d.p.abort(err)
			}
			if line+"\n" != diffSentinel {
				return nil, d.p.abort(fmt.Errorf("unexpected diff output %q", line))
			}
			return changes, nil
		}
		meta, err := d.p.token(0)
		if err != nil {
			return nil, d.p.abort(err)
		}
		path, err := d.p.token(0)
		if err != nil {
			return nil, d.p.abort(err)
		}
		change, err := parseRaw(meta, path)
		if err != nil {
			return nil, d.p.abort(err)
		}
		changes = append(changes, change)
	}
}

// parseRaw decodes ":<mode> <mode> <id> <id> <status>".
func parseRaw(meta, path string) (RawChange, error) {
	f := strings.Fields(strings.TrimPrefix(meta, ":"))
	if len(f) != 5 || len(f[4]) != 1 || !strings.ContainsRune("ADMT", rune(f[4][0])) || path == "" {
		return RawChange{}, fmt.Errorf("unexpected raw diff entry %q for path %q", meta, path)
	}
	return RawChange{SrcMode: f[0], DstMode: f[1], SrcOID: f[2], DstOID: f[3], Status: f[4][0], Path: path}, nil
}

// Close stops the process.
func (d *DiffTree) Close() error { return d.p.close() }

// MergeResult is what "git merge-tree --write-tree" reports for one pair of
// commits.
type MergeResult struct {
	// Clean is true when the merge finished without conflicts.
	Clean bool
	// Tree is the tree git wrote. For a conflicted merge the files in it
	// contain conflict markers.
	Tree string
	// Conflicts lists the conflicted paths, each once, as git printed them.
	Conflicts []string
}

// MergeTree merges pairs of commits through one "git merge-tree --stdin"
// process. A merge that makes git give up kills that process, so the next
// request starts a new one.
type MergeTree struct {
	w *Workspace
	p *proc
}

// mergeTreeArgs are shared by the batch process and by one-shot runs so that
// both describe the same merge. Unrelated histories are allowed because the
// commits being replayed were, by definition, merged.
var mergeTreeArgs = []string{"--write-tree", "-z", "--name-only", "--no-messages", "--allow-unrelated-histories"}

// MergeTree prepares the batch merger. The process starts on first use.
func (w *Workspace) MergeTree() *MergeTree { return &MergeTree{w: w} }

// Merge performs the merge of two commits the way "git merge" would by
// default: the ort strategy, a virtual ancestor when there are several merge
// bases, rename detection on.
func (m *MergeTree) Merge(ours, theirs string) (MergeResult, error) {
	if !IsHex(ours) || !IsHex(theirs) {
		return MergeResult{}, fmt.Errorf("not commit ids: %q %q", ours, theirs)
	}
	if m.p == nil {
		p, err := m.w.spawn("merge-tree", append(mergeTreeArgs, "--stdin")...)
		if err != nil {
			return MergeResult{}, err
		}
		m.p = p
	}
	res, err := m.exchange(ours, theirs)
	if err != nil {
		err = m.p.abort(err)
		m.p = nil
		return MergeResult{}, fmt.Errorf("merge of %s and %s: %w", ours, theirs, err)
	}
	return res, nil
}

func (m *MergeTree) exchange(ours, theirs string) (MergeResult, error) {
	if _, err := m.p.in.WriteString(ours + " " + theirs + "\n"); err != nil {
		return MergeResult{}, err
	}
	if err := m.p.in.Flush(); err != nil {
		return MergeResult{}, err
	}
	status, err := m.p.token(0)
	if err != nil {
		return MergeResult{}, err
	}
	if status != "0" && status != "1" {
		return MergeResult{}, fmt.Errorf("unexpected merge status %q", status)
	}
	tree, err := m.p.token(0)
	if err != nil {
		return MergeResult{}, err
	}
	paths, err := readPaths(m.p.out)
	if err != nil {
		return MergeResult{}, err
	}
	return MergeResult{Clean: status == "1", Tree: tree, Conflicts: paths}, nil
}

// readPaths reads NUL terminated paths up to an empty one. A path is never
// empty, so the empty token is an unambiguous end marker.
func readPaths(r *bufio.Reader) ([]string, error) {
	var paths []string
	for {
		b, err := r.ReadBytes(0)
		if err != nil {
			if errors.Is(err, io.EOF) {
				return nil, io.ErrUnexpectedEOF
			}
			return nil, err
		}
		if len(b) == 1 {
			return paths, nil
		}
		paths = append(paths, string(b[:len(b)-1]))
	}
}

// Close stops the process if one is running.
func (m *MergeTree) Close() error {
	if m.p == nil {
		return nil
	}
	p := m.p
	m.p = nil
	return p.close()
}

// MergeOnce runs one merge in a process of its own.
//
// With an empty attrSource it is the same merge as MergeTree.Merge, and the
// verifier uses it so that its answer does not depend on the batch protocol
// it is checking.
//
// With attrSource set to a commit, git reads .gitattributes from that
// commit's tree while merging. Given the first parent, this is the merge
// that "git merge" performs in a checkout of that parent: a file marked
// merge=union there is joined without conflict, a file marked -merge
// conflicts whenever both sides touched it. The batch process cannot do
// this, because the attribute source is fixed when a git process starts.
func (w *Workspace) MergeOnce(ctx context.Context, ours, theirs, attrSource string) (MergeResult, error) {
	if !IsHex(ours) || !IsHex(theirs) || (attrSource != "" && !IsHex(attrSource)) {
		return MergeResult{}, fmt.Errorf("not commit ids: %q %q %q", ours, theirs, attrSource)
	}
	args := []string{"--git-dir=" + w.dir}
	if attrSource != "" {
		args = append(args, "--attr-source="+attrSource)
	}
	args = append(append(append(args, "merge-tree"), mergeTreeArgs...), ours, theirs)
	cmd := exec.CommandContext(ctx, w.git, args...)
	cmd.Env = w.env
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	out, err := cmd.Output()
	clean := err == nil
	if err != nil {
		var exit *exec.ExitError
		if !errors.As(err, &exit) || exit.ExitCode() != 1 {
			return MergeResult{}, fmt.Errorf("git merge-tree %s %s: %w: %s", ours, theirs, err, strings.TrimSpace(stderr.String()))
		}
	}
	fields := strings.Split(strings.TrimSuffix(string(out), "\x00"), "\x00")
	if len(fields) == 0 || !IsHex(fields[0]) {
		return MergeResult{}, fmt.Errorf("git merge-tree %s %s: unexpected output %q", ours, theirs, out)
	}
	res := MergeResult{Clean: clean, Tree: fields[0]}
	if len(fields) > 1 {
		res.Conflicts = fields[1:]
	}
	return res, nil
}
