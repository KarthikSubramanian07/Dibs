package verify

import (
	"encoding/json"
	"os"
	"path/filepath"
	"reflect"
	"sort"
	"strings"
	"testing"
	"testing/quick"

	"github.com/KarthikSubramanian07/Dibs/experiments/replay/corpus/internal/record"
)

func file(id string) record.Entry { return record.Entry{Mode: "100644", OID: strings.Repeat(id, 40)} }

func TestExpected(t *testing.T) {
	exe := record.Entry{Mode: "100755", OID: strings.Repeat("a", 40)}
	base := Tree{"same": file("a"), "ours-only": file("a"), "theirs-only": file("a"), "both": file("a"),
		"both-equal": file("a"), "both-gone": file("a"), "del-mod": file("a"), "mode": file("a")}
	p1 := Tree{"same": file("a"), "ours-only": file("b"), "theirs-only": file("a"), "both": file("b"),
		"both-equal": file("d"), "del-mod": file("b"), "mode": exe, "added": file("b")}
	p2 := Tree{"same": file("a"), "ours-only": file("a"), "theirs-only": file("c"), "both": file("c"),
		"both-equal": file("d"), "mode": file("c"), "added": file("c")}
	merged := Tree{"same": file("a"), "ours-only": file("b"), "theirs-only": file("c"), "both": file("e"),
		"both-equal": file("d"), "mode": record.Entry{Mode: "100755", OID: strings.Repeat("c", 40)}, "added": file("b")}

	ours, theirs, both := Expected(base, p1, p2, merged, []string{"both", "del-mod"})

	names := func(list []record.Change) string {
		var out []string
		for _, c := range list {
			out = append(out, c.Status+" "+c.Path)
		}
		return strings.Join(out, ", ")
	}
	if got, want := names(ours), "A added, M both, M both-equal, D both-gone, M del-mod, M mode, M ours-only"; got != want {
		t.Errorf("ours: got %s, want %s", got, want)
	}
	if got, want := names(theirs), "A added, M both, M both-equal, D both-gone, D del-mod, M mode, M theirs-only"; got != want {
		t.Errorf("theirs: got %s, want %s", got, want)
	}

	id := func(s string) *string { v := strings.Repeat(s, 40); return &v }
	want := []record.Both{
		{Path: "added", Ours: id("b"), Theirs: id("c"), Result: id("b")},
		{Path: "both", Base: id("a"), Ours: id("b"), Theirs: id("c"), Result: id("e"), GitConflict: true},
		{Path: "del-mod", Base: id("a"), Ours: id("b"), GitConflict: true},
		{Path: "mode", Base: id("a"), Ours: id("a"), Theirs: id("c"), Result: id("c"), OursMode: "100755", ResultMode: "100755"},
	}
	if !reflect.DeepEqual(both, want) {
		t.Errorf("both:\n got %+v\nwant %+v", both, want)
	}
}

func TestExpectedWithoutChanges(t *testing.T) {
	tree := Tree{"a": file("a")}
	ours, theirs, both := Expected(tree, tree, tree, tree, nil)
	if ours == nil || theirs == nil || both == nil || len(ours)+len(theirs)+len(both) != 0 {
		t.Errorf("identical trees: want three empty, non-nil lists, got %#v %#v %#v", ours, theirs, both)
	}
}

// TestSpreadProperty: the positions are distinct, increasing, inside the
// range, as many as asked for (or all), and reach both ends.
func TestSpreadProperty(t *testing.T) {
	property := func(sizeRaw, nRaw uint16) bool {
		size, n := int(sizeRaw)%5000, int(nRaw)%60
		got := spread(size, n)
		wantLen := n
		if size < n {
			wantLen = size
		}
		if len(got) != wantLen {
			return false
		}
		if len(got) == 0 {
			return true
		}
		if !sort.IntsAreSorted(got) || got[0] != 0 || got[len(got)-1] >= size {
			return false
		}
		for i := 1; i < len(got); i++ {
			if got[i] == got[i-1] {
				return false
			}
		}
		return len(got) == 1 || got[len(got)-1] == size-1
	}
	if err := quick.Check(property, &quick.Config{MaxCount: 2000}); err != nil {
		t.Error(err)
	}
}

func TestPickCoversEveryClass(t *testing.T) {
	headers := make([]Header, 1000)
	for i := range headers {
		headers[i].Git.Clean = true
		headers[i].Git.MatchesAuto = true
		headers[i].Bases = 1
		headers[i].Mainline = true
	}
	headers[100].Git.Clean, headers[100].Git.MatchesAuto = false, false // conflicted
	headers[200].Git.MatchesAuto = false                                // hand-edited
	headers[300].Bases = 2
	headers[400].Bases = 0
	headers[500].Mainline = false
	headers[600].Git.Clean, headers[600].Git.MatchesAuto, headers[600].Git.Error = false, false, "git gave up"
	headers[700].Git.Attributes = json.RawMessage(`{"clean":false}`) // attributes change the outcome

	got := Pick(headers, 3)
	want := []int{0, 100, 200, 300, 400, 499, 500, 600, 700, 999}
	if !reflect.DeepEqual(got, want) {
		t.Errorf("Pick = %v, want %v", got, want)
	}
	if again := Pick(headers, 3); !reflect.DeepEqual(again, got) {
		t.Errorf("Pick is not repeatable: %v then %v", got, again)
	}
	if got := Pick(nil, 3); len(got) != 0 {
		t.Errorf("Pick on an empty corpus = %v", got)
	}
}

func TestCheckListing(t *testing.T) {
	h := func(oids ...string) []Header {
		out := make([]Header, len(oids))
		for i, o := range oids {
			out[i].Merge = o
		}
		return out
	}
	expected := []string{"a", "b", "c"}
	for _, ok := range [][]Header{h("a", "b", "c"), h("a", "b"), h()} {
		if msg := checkListing(ok, expected); msg != "" {
			t.Errorf("listing %v rejected: %s", ok, msg)
		}
	}
	for _, bad := range [][]Header{h("a", "c"), h("b", "a", "c"), h("a", "b", "c", "d")} {
		if msg := checkListing(bad, expected); msg == "" {
			t.Errorf("listing %v accepted", bad)
		}
	}
}

func TestEachLine(t *testing.T) {
	path := filepath.Join(t.TempDir(), "lines")
	long := strings.Repeat("x", 3<<20)
	if err := os.WriteFile(path, []byte("one\n"+long+"\nthree\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	var sizes []int
	if err := eachLine(path, func(index int, line []byte) error {
		if index != len(sizes) {
			t.Errorf("index %d out of order", index)
		}
		sizes = append(sizes, len(line))
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	if want := []int{4, len(long) + 1, 6}; !reflect.DeepEqual(sizes, want) {
		t.Errorf("line sizes %v, want %v", sizes, want)
	}

	if err := os.WriteFile(path, []byte("one\ntw"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := eachLine(path, func(int, []byte) error { return nil }); err == nil || !strings.Contains(err.Error(), "incomplete") {
		t.Errorf("a file that ends without a newline: %v", err)
	}
}
