package record

import (
	"encoding/json"
	"strings"
	"testing"
	"unicode/utf8"
)

func TestMarshalShape(t *testing.T) {
	base := strings.Repeat("b", 40)
	r := Record{
		Repo: "demo", Merge: "m", P1: "p1", P2: "p2", Bases: 0, Date: "2005-04-18T19:46:53Z",
		Subject: "Merge <topic> & 'friends'", Mainline: true,
		Git:    GitMerge{Clean: true, ConflictFiles: []string{}, MergeTree: "t"},
		Ours:   []Change{NewChange("a\nb", "M", Entry{"100644", base}, Entry{"100755", base})},
		Theirs: []Change{},
		Both:   []Both{},
	}
	line, err := r.Marshal()
	if err != nil {
		t.Fatal(err)
	}
	want := `{"repo":"demo","merge":"m","p1":"p1","p2":"p2","base":null,"bases":0,"date":"2005-04-18T19:46:53Z",` +
		`"subject":"Merge <topic> & 'friends'","mainline":true,` +
		`"git":{"clean":true,"conflict_files":[],"auto_tree":null,"merge_tree":"t","matches_auto":false},` +
		`"ours":[{"path":"a\nb","status":"M","base":"` + base + `","side":"` + base + `","side_mode":"100755"}],` +
		`"theirs":[],"both":[]}` + "\n"
	if string(line) != want {
		t.Errorf("Marshal:\n got %s\nwant %s", line, want)
	}
	var back Record
	if err := json.Unmarshal(line, &back); err != nil {
		t.Fatal(err)
	}
	if back.Subject != r.Subject || back.Ours[0].Path != "a\nb" || back.Base != nil {
		t.Errorf("round trip changed the record: %+v", back)
	}
}

func TestStatus(t *testing.T) {
	none := Entry{}
	file := Entry{"100644", "a"}
	exe := Entry{"100755", "a"}
	link := Entry{"120000", "a"}
	sub := Entry{"160000", "a"}
	for _, c := range []struct {
		from, to Entry
		want     string
	}{
		{none, file, "A"}, {file, none, "D"}, {file, Entry{"100644", "b"}, "M"}, {file, exe, "M"},
		{file, link, "T"}, {link, file, "T"}, {exe, sub, "T"}, {sub, Entry{"160000", "b"}, "M"},
	} {
		if got := Status(c.from, c.to); got != c.want {
			t.Errorf("Status(%v, %v) = %s, want %s", c.from, c.to, got, c.want)
		}
	}
}

func TestEntryFields(t *testing.T) {
	if e := (Entry{}); e.Exists() || e.ID() != nil || e.ModeField() != "" {
		t.Errorf("a missing file must give null and no mode: %v %q", e.ID(), e.ModeField())
	}
	if e := (Entry{RegularMode, "a"}); *e.ID() != "a" || e.ModeField() != "" {
		t.Errorf("a regular file must give its id and no mode: %q", e.ModeField())
	}
	if e := (Entry{"120000", "a"}); e.ModeField() != "120000" {
		t.Errorf("a symbolic link must keep its mode: %q", e.ModeField())
	}
}

func TestCleanPath(t *testing.T) {
	for raw, want := range map[string]string{
		"plain/path.c": "plain/path.c",
		"café":         "café",
		"latin1-\xe9":  "latin1-�",
		"\xff\xfe":     "�",
	} {
		got := CleanPath(raw)
		if got != want || !utf8.ValidString(got) {
			t.Errorf("CleanPath(%q) = %q, want %q", raw, got, want)
		}
		if Lossy(got) != (got != raw) {
			t.Errorf("Lossy(%q) = %v", got, Lossy(got))
		}
	}
}

func TestAttrMerge(t *testing.T) {
	tree := func(c string) *string { s := strings.Repeat(c, 40); return &s }
	merged := *tree("e")
	plainConflict := GitMerge{ConflictFiles: []string{"notes.txt"}, AutoTree: tree("a"), MergeTree: merged}
	plainClean := GitMerge{Clean: true, ConflictFiles: []string{}, AutoTree: tree("e"), MergeTree: merged, MatchesAuto: true}
	plainFailed := GitMerge{ConflictFiles: []string{}, MergeTree: merged, Error: "git gave up"}

	t.Run("nothing is stored when attributes change nothing", func(t *testing.T) {
		if got := NewAttrMerge(&plainConflict, false, *tree("a"), []string{"notes.txt"}, "", merged); got != nil {
			t.Errorf("same conflicted outcome stored as %+v", got)
		}
		if got := NewAttrMerge(&plainClean, true, merged, []string{}, "", merged); got != nil {
			t.Errorf("same clean outcome stored as %+v", got)
		}
		if got := NewAttrMerge(&plainFailed, false, "", []string{}, "also gave up, in other words", merged); got != nil {
			t.Errorf("two failures stored as %+v", got)
		}
		if eff := plainConflict.Effective(); eff.Clean || eff.MatchesAuto || *eff.AutoTree != *plainConflict.AutoTree ||
			len(eff.ConflictFiles) != 1 || eff.Error != "" {
			t.Errorf("Effective without a block = %+v, want the plain verdict", eff)
		}
		if eff := plainFailed.Effective(); eff.Error != plainFailed.Error || eff.AutoTree != nil {
			t.Errorf("Effective of a failed merge = %+v", eff)
		}
	})

	t.Run("a different verdict, tree or path list is stored", func(t *testing.T) {
		cases := []struct {
			name      string
			plain     *GitMerge
			clean     bool
			tree      string
			conflicts []string
			failure   string
			want      AttrMerge
		}{
			{"union makes it clean and equal to the real merge", &plainConflict, true, merged, []string{}, "",
				AttrMerge{Clean: true, ConflictFiles: []string{}, AutoTree: &merged, MatchesAuto: true}},
			{"union makes it clean but the real merge differs", &plainConflict, true, *tree("c"), []string{}, "",
				AttrMerge{Clean: true, ConflictFiles: []string{}, AutoTree: tree("c")}},
			{"-merge makes it conflict", &plainClean, false, *tree("d"), []string{"data.txt"}, "",
				AttrMerge{ConflictFiles: []string{"data.txt"}, AutoTree: tree("d")}},
			{"same verdict, other conflicted paths", &plainConflict, false, *tree("a"), []string{"other.txt"}, "",
				AttrMerge{ConflictFiles: []string{"other.txt"}, AutoTree: tree("a")}},
			{"same verdict and paths, other tree", &plainConflict, false, *tree("f"), []string{"notes.txt"}, "",
				AttrMerge{ConflictFiles: []string{"notes.txt"}, AutoTree: tree("f")}},
			{"only the attributes merge fails", &plainClean, false, "", []string{}, "git gave up",
				AttrMerge{ConflictFiles: []string{}, Error: "git gave up"}},
			{"only the plain merge fails", &plainFailed, true, merged, []string{}, "",
				AttrMerge{Clean: true, ConflictFiles: []string{}, AutoTree: &merged, MatchesAuto: true}},
		}
		for _, c := range cases {
			got := NewAttrMerge(c.plain, c.clean, c.tree, c.conflicts, c.failure, merged)
			if got == nil {
				t.Errorf("%s: nothing stored", c.name)
				continue
			}
			gotJSON, _ := json.Marshal(got)
			wantJSON, _ := json.Marshal(c.want)
			if string(gotJSON) != string(wantJSON) {
				t.Errorf("%s:\n got %s\nwant %s", c.name, gotJSON, wantJSON)
			}
			with := *c.plain
			with.Attributes = got
			if eff, _ := json.Marshal(with.Effective()); string(eff) != string(wantJSON) {
				t.Errorf("%s: Effective = %s, want the stored block %s", c.name, eff, wantJSON)
			}
		}
	})

	t.Run("the block sits inside git and is left out when absent", func(t *testing.T) {
		r := Record{Git: plainConflict, Ours: []Change{}, Theirs: []Change{}, Both: []Both{}}
		line, err := r.Marshal()
		if err != nil {
			t.Fatal(err)
		}
		if strings.Contains(string(line), "attributes") {
			t.Errorf("a record without the block mentions it: %s", line)
		}
		r.Git.Attributes = NewAttrMerge(&plainConflict, true, merged, []string{}, "", merged)
		line, err = r.Marshal()
		if err != nil {
			t.Fatal(err)
		}
		want := `"matches_auto":false,"attributes":{"clean":true,"conflict_files":[],"auto_tree":"` + merged + `","matches_auto":true}}`
		if !strings.Contains(string(line), want) {
			t.Errorf("record %s\ndoes not contain %s", line, want)
		}
	})
}
