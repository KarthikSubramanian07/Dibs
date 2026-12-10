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
