package extract

import (
	"fmt"
	"math/rand"
	"reflect"
	"sort"
	"strings"
	"testing"

	"github.com/KarthikSubramanian07/Dibs/experiments/replay/corpus/internal/gitx"
	"github.com/KarthikSubramanian07/Dibs/experiments/replay/corpus/internal/record"
	"github.com/KarthikSubramanian07/Dibs/experiments/replay/corpus/internal/verify"
)

// rawDiff imitates "git diff-tree -r --raw --no-renames" on two trees held
// in memory: one entry per differing path, in path order, with zeros for
// the missing side.
func rawDiff(from, to verify.Tree) []gitx.RawChange {
	seen := make(map[string]bool)
	for p := range from {
		seen[p] = true
	}
	for p := range to {
		seen[p] = true
	}
	var paths []string
	for p := range seen {
		paths = append(paths, p)
	}
	sort.Strings(paths)
	fill := func(e record.Entry) (mode, oid string) {
		if !e.Exists() {
			return "000000", strings.Repeat("0", 40)
		}
		return e.Mode, e.OID
	}
	var out []gitx.RawChange
	for _, p := range paths {
		a, b := from[p], to[p]
		if a == b {
			continue
		}
		c := gitx.RawChange{Path: p, Status: record.Status(a, b)[0]}
		c.SrcMode, c.SrcOID = fill(a)
		c.DstMode, c.DstOID = fill(b)
		out = append(out, c)
	}
	return out
}

// randomTree gives each path of a small universe either no file or one of a
// few versions, so that equal, changed, added and deleted files, mode
// changes and type changes all turn up often.
func randomTree(rng *rand.Rand, universe []string) verify.Tree {
	modes := []string{"100644", "100644", "100644", "100755", "120000", "160000"}
	tree := make(verify.Tree)
	for _, p := range universe {
		if rng.Intn(4) == 0 {
			continue
		}
		tree[p] = record.Entry{Mode: modes[rng.Intn(len(modes))], OID: fmt.Sprintf("%040x", rng.Intn(3)+1)}
	}
	return tree
}

// TestDerivationMatchesModel compares the extractor's bookkeeping, which
// works on three raw diffs, with the verifier's model, which works on four
// whole trees, on thousands of random merges.
func TestDerivationMatchesModel(t *testing.T) {
	universe := []string{"Makefile", "a.c", "a.h", "dir/b.c", "dir/sub/c.c", "doc/notes.txt", "odd\nname", "z"}
	rng := rand.New(rand.NewSource(20261209))
	sawBoth, sawTypeChange := false, false
	for round := 0; round < 5000; round++ {
		base, p1, p2, merged := randomTree(rng, universe), randomTree(rng, universe), randomTree(rng, universe), randomTree(rng, universe)
		if rng.Intn(10) == 0 {
			base = verify.Tree{} // no merge base
		}
		var conflicts []string
		for _, p := range universe {
			if rng.Intn(5) == 0 {
				conflicts = append(conflicts, p)
			}
		}

		s := sides{ours: rawDiff(base, p1), theirs: rawDiff(base, p2), merged: rawDiff(base, merged)}
		gotOurs, gotTheirs, gotBoth := changes(s.ours), changes(s.theirs), bothChanged(s, conflicts)
		wantOurs, wantTheirs, wantBoth := verify.Expected(base, p1, p2, merged, conflicts)
		if !reflect.DeepEqual(gotOurs, wantOurs) || !reflect.DeepEqual(gotTheirs, wantTheirs) || !reflect.DeepEqual(gotBoth, wantBoth) {
			t.Fatalf("round %d:\nbase %v\np1 %v\np2 %v\nmerged %v\n got both %+v\nwant both %+v\n got ours %+v\nwant ours %+v",
				round, base, p1, p2, merged, gotBoth, wantBoth, gotOurs, wantOurs)
		}

		// Properties of the lists that hold for every merge.
		inOurs := make(map[string]record.Change)
		for _, c := range gotOurs {
			inOurs[c.Path] = c
			sawTypeChange = sawTypeChange || c.Status == "T"
		}
		inTheirs := make(map[string]record.Change)
		for _, c := range gotTheirs {
			inTheirs[c.Path] = c
		}
		for i, b := range gotBoth {
			sawBoth = true
			o, okO := inOurs[b.Path]
			th, okT := inTheirs[b.Path]
			if !okO || !okT {
				t.Fatalf("round %d: %q is in both but not in ours and theirs", round, b.Path)
			}
			if !reflect.DeepEqual(b.Ours, o.Side) || !reflect.DeepEqual(b.Theirs, th.Side) || !reflect.DeepEqual(b.Base, o.Base) {
				t.Fatalf("round %d: %q: both %+v disagrees with ours %+v and theirs %+v", round, b.Path, b, o, th)
			}
			if i > 0 && gotBoth[i-1].Path >= b.Path {
				t.Fatalf("round %d: both is not sorted: %q before %q", round, gotBoth[i-1].Path, b.Path)
			}
		}
	}
	if !sawBoth || !sawTypeChange {
		t.Errorf("the generator is too weak: both-changed seen %v, type change seen %v", sawBoth, sawTypeChange)
	}
}

func TestCleanPaths(t *testing.T) {
	got := cleanPaths([]string{"b", "a/\xff", "a"})
	if want := []string{"a", "a/\uFFFD", "b"}; !reflect.DeepEqual(got, want) {
		t.Errorf("cleanPaths = %q, want %q", got, want)
	}
	if got := cleanPaths(nil); got == nil || len(got) != 0 {
		t.Errorf("cleanPaths(nil) = %#v, want an empty, non-nil slice", got)
	}
}
