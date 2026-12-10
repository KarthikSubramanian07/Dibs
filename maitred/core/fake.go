package core

import (
	"bufio"
	"bytes"
	"context"
	"encoding/hex"
	"fmt"
	"io"
	"os"
	"os/exec"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"

	"lukechampine.com/blake3"
)

// Fake is a Core for tests. It follows the rules of PROTOCOL sections 2 and
// 3 for one toy language, in files that end in ".toy":
//
//	func NAME(...) {      an entity of kind fn starts at such a line
//	    ...
//	}                     and ends at the next line that is exactly "}"
//
// Text outside every entity belongs to the whole-file entity. Any other file
// has no grammar and is one whole-file entity. This is not a stand-in for the
// real parser. It is the smallest language that has entities, gaps,
// signatures and references, which is all the coordinator can observe.
type Fake struct {
	source Source

	mu    sync.Mutex
	cache map[string]map[string][]byte
}

// Source gives the Fake the files of a revision.
type Source interface {
	Files(ctx context.Context, rev string) (map[string][]byte, error)
}

// NewFake returns a Fake that reads trees from source.
func NewFake(source Source) *Fake {
	return &Fake{source: source, cache: map[string]map[string][]byte{}}
}

// Trees is a Source held in memory: revision name to path to content.
type Trees map[string]map[string]string

// Files implements Source.
func (t Trees) Files(_ context.Context, rev string) (map[string][]byte, error) {
	tree, ok := t[rev]
	if !ok {
		return nil, fmt.Errorf("unknown revision %q", rev)
	}
	out := make(map[string][]byte, len(tree))
	for path, content := range tree {
		out[path] = []byte(content)
	}
	return out, nil
}

// GitSource reads trees from a Git repository.
type GitSource struct {
	Repo string
}

// Files implements Source with two Git processes per revision: one to list
// the tree and one to read every blob.
func (g GitSource) Files(ctx context.Context, rev string) (map[string][]byte, error) {
	list, err := g.git(ctx, nil, "ls-tree", "-r", "-z", rev)
	if err != nil {
		return nil, err
	}
	var paths, blobs []string
	for _, entry := range strings.Split(string(list), "\x00") {
		// <mode> SP <type> SP <object> TAB <path>
		meta, path, ok := strings.Cut(entry, "\t")
		fields := strings.Fields(meta)
		if !ok || len(fields) != 3 || fields[1] != "blob" {
			continue
		}
		paths = append(paths, path)
		blobs = append(blobs, fields[2])
	}
	files := make(map[string][]byte, len(paths))
	if len(paths) == 0 {
		return files, nil
	}
	out, err := g.git(ctx, []byte(strings.Join(blobs, "\n")+"\n"), "cat-file", "--batch")
	if err != nil {
		return nil, err
	}
	r := bufio.NewReader(bytes.NewReader(out))
	for _, path := range paths {
		// <object> SP <type> SP <size> LF <contents> LF
		header, err := r.ReadString('\n')
		if err != nil {
			return nil, fmt.Errorf("git cat-file: short output at %s", path)
		}
		fields := strings.Fields(header)
		if len(fields) != 3 {
			return nil, fmt.Errorf("git cat-file: unexpected header %q", header)
		}
		size, err := strconv.Atoi(fields[2])
		if err != nil {
			return nil, fmt.Errorf("git cat-file: unexpected header %q", header)
		}
		content := make([]byte, size+1)
		if _, err := io.ReadFull(r, content); err != nil {
			return nil, fmt.Errorf("git cat-file: short output at %s", path)
		}
		files[path] = content[:size]
	}
	return files, nil
}

func (g GitSource) git(ctx context.Context, stdin []byte, args ...string) ([]byte, error) {
	cmd := exec.CommandContext(ctx, "git", args...)
	cmd.Dir = g.Repo
	cmd.Env = append(os.Environ(), "LC_ALL=C")
	cmd.Stdin = bytes.NewReader(stdin)
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	out, err := cmd.Output()
	if err != nil {
		return nil, fmt.Errorf("git %s: %w: %s", args[0], err, lastLines(stderr.String(), 3))
	}
	return out, nil
}

// files returns the tree of a revision. Revisions that look like full commit
// ids are cached, because a commit never changes.
func (f *Fake) files(ctx context.Context, rev string) (map[string][]byte, error) {
	immutable := len(rev) == 40 && strings.Trim(rev, "0123456789abcdef") == ""
	if immutable {
		f.mu.Lock()
		tree, ok := f.cache[rev]
		f.mu.Unlock()
		if ok {
			return tree, nil
		}
	}
	tree, err := f.source.Files(ctx, rev)
	if err != nil {
		return nil, err
	}
	if immutable {
		f.mu.Lock()
		f.cache[rev] = tree
		f.mu.Unlock()
	}
	return tree, nil
}

// Index implements Core.
func (f *Fake) Index(ctx context.Context, rev string) (*Index, error) {
	tree, err := f.files(ctx, rev)
	if err != nil {
		return nil, err
	}
	idx := &Index{Rev: rev}
	for _, path := range sortedKeys(tree) {
		parsed := parseToy(path, tree[path])
		idx.Entities = append(idx.Entities, parsed.entities...)
	}

	// Refs are the identifiers in an entity that name another entity.
	names := map[string]bool{}
	for _, e := range idx.Entities {
		names[e.Name] = true
	}
	for i := range idx.Entities {
		e := &idx.Entities[i]
		text := tree[e.Path][e.StartByte:e.EndByte]
		found := map[string]bool{}
		for _, word := range identifier.FindAll(text, -1) {
			if w := string(word); names[w] && w != e.Name {
				found[w] = true
			}
		}
		e.Refs = sortedKeys(found)
	}
	idx.Edges = EdgesFromRefs(idx.Entities)
	return idx, nil
}

// Footprint implements Core.
func (f *Fake) Footprint(ctx context.Context, base, head string) ([]Change, error) {
	before, err := f.files(ctx, base)
	if err != nil {
		return nil, err
	}
	after, err := f.files(ctx, head)
	if err != nil {
		return nil, err
	}
	paths := map[string]bool{}
	for p := range before {
		paths[p] = true
	}
	for p := range after {
		paths[p] = true
	}

	var out []Change
	for _, path := range sortedKeys(paths) {
		old, hadOld := before[path]
		cur, hasCur := after[path]
		if hadOld && hasCur && bytes.Equal(old, cur) {
			continue
		}
		a, b := parseToy(path, old), parseToy(path, cur)
		fileID := path + "#file:*"

		// The whole-file entity: gap text, or the whole text of a file
		// without a grammar.
		// A new or removed file counts when it has no grammar or has text
		// outside its entities.
		switch {
		case !hadOld && (!b.grammar || strings.TrimSpace(b.gaps) != ""):
			out = append(out, Change{fileID, ChangeAdd})
		case !hasCur && (!a.grammar || strings.TrimSpace(a.gaps) != ""):
			out = append(out, Change{fileID, ChangeDel})
		case hadOld && hasCur && a.gaps != b.gaps:
			out = append(out, Change{fileID, ChangeBody})
		}

		olds := map[string]Entity{}
		for _, e := range a.entities {
			olds[e.ID] = e
		}
		for _, e := range b.entities {
			prev, existed := olds[e.ID]
			delete(olds, e.ID)
			switch {
			case !existed:
				out = append(out, Change{e.ID, ChangeAdd})
			case prev.SigHash != e.SigHash:
				out = append(out, Change{e.ID, ChangeSig})
			case prev.BodyHash != e.BodyHash:
				out = append(out, Change{e.ID, ChangeBody})
			}
		}
		for _, id := range sortedKeys(olds) {
			out = append(out, Change{id, ChangeDel})
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].ID < out[j].ID })
	return out, nil
}

var (
	toyHeader  = regexp.MustCompile(`^func ([A-Za-z_][A-Za-z0-9_]*)\(`)
	identifier = regexp.MustCompile(`[A-Za-z_][A-Za-z0-9_]*`)
)

type toyFile struct {
	grammar  bool
	entities []Entity
	gaps     string // everything outside the entities
}

// parseToy splits a file into entities and gap text.
func parseToy(path string, content []byte) toyFile {
	if !strings.HasSuffix(path, ".toy") {
		return toyFile{gaps: string(content)}
	}
	var (
		out     = toyFile{grammar: true}
		gaps    strings.Builder
		counts  = map[string]int{}
		open    *Entity
		offset  int
		lineNum int
	)
	for _, line := range bytes.SplitAfter(content, []byte("\n")) {
		if len(line) == 0 {
			continue
		}
		lineNum++
		start := offset
		offset += len(line)
		text := strings.TrimRight(string(line), "\r\n")

		if open == nil {
			m := toyHeader.FindStringSubmatch(text)
			if m == nil {
				gaps.Write(line)
				continue
			}
			name := m[1]
			counts[name]++
			id := path + "#fn:" + name
			// The second and later entities with one id get ~2, ~3.
			if n := counts[name]; n > 1 {
				id += "~" + strconv.Itoa(n)
			}
			open = &Entity{
				ID: id, Path: path, Kind: "fn", Name: name,
				StartLine: lineNum, StartByte: start,
				SigHash: hash([]byte(text)),
			}
			continue
		}
		if text == "}" {
			open.EndLine, open.EndByte = lineNum, offset
			open.BodyHash = hash(content[open.StartByte:open.EndByte])
			out.entities = append(out.entities, *open)
			open = nil
		}
	}
	if open != nil {
		// An entity without its closing brace runs to the end of the file.
		open.EndLine, open.EndByte = lineNum, len(content)
		open.BodyHash = hash(content[open.StartByte:open.EndByte])
		out.entities = append(out.entities, *open)
	}
	out.gaps = gaps.String()
	return out
}

func hash(data []byte) string {
	sum := blake3.Sum256(data)
	return "b3:" + hex.EncodeToString(sum[:])
}

func sortedKeys[V any](m map[string]V) []string {
	keys := make([]string, 0, len(m))
	for k := range m {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	return keys
}
