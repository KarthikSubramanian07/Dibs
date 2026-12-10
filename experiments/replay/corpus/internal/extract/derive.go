package extract

import (
	"sort"

	"github.com/KarthikSubramanian07/Dibs/experiments/replay/corpus/internal/gitx"
	"github.com/KarthikSubramanian07/Dibs/experiments/replay/corpus/internal/record"
)

// sides holds the three raw diffs that describe a merge, all taken from the
// merge base: to the first parent, to the second parent, and to the tree of
// the merge commit itself.
type sides struct {
	ours, theirs, merged []gitx.RawChange
}

// entries splits a raw diff line into the file before and after.
func entries(c gitx.RawChange) (src, dst record.Entry) {
	if c.Status != 'A' {
		src = record.Entry{Mode: c.SrcMode, OID: c.SrcOID}
	}
	if c.Status != 'D' {
		dst = record.Entry{Mode: c.DstMode, OID: c.DstOID}
	}
	return src, dst
}

// changes turns one raw diff into the "ours" or "theirs" list of a record.
func changes(raw []gitx.RawChange) []record.Change {
	out := make([]record.Change, 0, len(raw))
	for _, c := range raw {
		base, side := entries(c)
		out = append(out, record.NewChange(c.Path, string(c.Status), base, side))
	}
	return out
}

// bothChanged finds the paths that both parents changed to different
// results. A path that both sides changed in the same way (the same edit,
// the same new file, both deleting it) is not a collision and is left out.
//
// The file in the real merge commit comes from the third diff: if the path
// is listed there, the merge commit holds what that diff says, and if it is
// not listed, the merge commit still holds the base version.
func bothChanged(s sides, conflicts []string) []record.Both {
	theirs := make(map[string]gitx.RawChange, len(s.theirs))
	for _, c := range s.theirs {
		theirs[c.Path] = c
	}
	merged := make(map[string]gitx.RawChange, len(s.merged))
	for _, c := range s.merged {
		merged[c.Path] = c
	}
	conflicted := make(map[string]bool, len(conflicts))
	for _, p := range conflicts {
		conflicted[p] = true
	}

	out := make([]record.Both, 0)
	for _, o := range s.ours {
		t, ok := theirs[o.Path]
		if !ok {
			continue
		}
		base, ours := entries(o)
		_, their := entries(t)
		if ours == their {
			continue
		}
		result := base
		if m, ok := merged[o.Path]; ok {
			_, result = entries(m)
		}
		out = append(out, record.NewBoth(o.Path, base, ours, their, result, conflicted[o.Path]))
	}
	return out
}

// cleanPaths prepares the conflicted paths for a record: sorted by byte
// value and safe for JSON. The slice is never nil so that it encodes as []
// when there are no conflicts.
func cleanPaths(paths []string) []string {
	out := make([]string, 0, len(paths))
	for _, p := range paths {
		out = append(out, record.CleanPath(p))
	}
	sort.Strings(out)
	return out
}
