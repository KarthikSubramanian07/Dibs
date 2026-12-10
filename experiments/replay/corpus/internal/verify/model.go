// Package verify checks corpus records against git, using different
// commands from the ones the extractor uses.
//
// The extractor reads tree diffs and merge results from long-lived batch
// processes. The verifier lists whole trees with "git ls-tree", compares
// them in Go, and runs every merge in a process of its own. A mistake in
// the batch protocols, in the diff bookkeeping or in the ordering of the
// output therefore shows up as a disagreement between the two.
package verify

import (
	"sort"

	"github.com/KarthikSubramanian07/Dibs/experiments/replay/corpus/internal/record"
)

// Tree maps every file path in a tree to its mode and object id.
type Tree map[string]record.Entry

// Expected computes the ours, theirs and both lists of a record straight
// from the four trees involved, by the definitions in the corpus format:
//
//   - a path is in ours (theirs) when it differs between the merge base and
//     the first (second) parent;
//   - a path is in both when it is in ours and in theirs and the two parents
//     do not hold the same file at that path.
//
// Paths come out sorted by byte value, which is the order git lists them in.
func Expected(base, p1, p2, merged Tree, conflicts []string) (ours, theirs []record.Change, both []record.Both) {
	conflicted := make(map[string]bool, len(conflicts))
	for _, p := range conflicts {
		conflicted[p] = true
	}
	ours = diff(base, p1)
	theirs = diff(base, p2)
	both = make([]record.Both, 0)
	for _, path := range paths(base, p1, p2) {
		b, o, t := base[path], p1[path], p2[path]
		if b != o && b != t && o != t {
			both = append(both, record.NewBoth(path, b, o, t, merged[path], conflicted[path]))
		}
	}
	return ours, theirs, both
}

func diff(from, to Tree) []record.Change {
	out := make([]record.Change, 0)
	for _, path := range paths(from, to) {
		if a, b := from[path], to[path]; a != b {
			out = append(out, record.NewChange(path, record.Status(a, b), a, b))
		}
	}
	return out
}

// paths returns the union of the paths of some trees, sorted by byte value.
func paths(trees ...Tree) []string {
	seen := make(map[string]bool)
	for _, t := range trees {
		for p := range t {
			seen[p] = true
		}
	}
	out := make([]string, 0, len(seen))
	for p := range seen {
		out = append(out, p)
	}
	sort.Strings(out)
	return out
}
