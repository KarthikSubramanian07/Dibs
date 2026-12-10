package core

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
)

func TestDecodeIndex(t *testing.T) {
	entity := `{"id":"a.c#fn:f","path":"a.c","kind":"fn","name":"f","start_line":3,"end_line":9,
		"start_byte":20,"end_byte":90,"sig_hash":"b3:01","body_hash":"b3:02","refs":["g"]}`
	other := `{"id":"a.c#fn:g","path":"a.c","kind":"fn","name":"g","refs":[]}`
	wantEdge := []Edge{{From: "a.c#fn:f", To: "a.c#fn:g"}}

	cases := []struct {
		name, doc string
		wantRev   string
	}{
		{"object with edge objects", `{"rev":"abc","entities":[` + entity + `,` + other + `],"edges":[{"from":"a.c#fn:f","to":"a.c#fn:g"}]}`, "abc"},
		{"edge pairs", `{"entities":[` + entity + `,` + other + `],"edges":[["a.c#fn:f","a.c#fn:g"]]}`, "asked"},
		{"edges derived from refs", `{"entities":[` + entity + `,` + other + `]}`, "asked"},
		{"bare list", `[` + entity + `,` + other + `]`, "asked"},
		{"grouped by file", `{"rev":"abc","files":[{"path":"a.c","entities":[` + entity + `,` + other + `]}],"edges":[{"from":"a.c#fn:f","to":"a.c#fn:g"}]}`, "abc"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			idx, err := decodeIndex([]byte(tc.doc), "asked")
			if err != nil {
				t.Fatal(err)
			}
			if idx.Rev != tc.wantRev {
				t.Errorf("rev = %q, want %q", idx.Rev, tc.wantRev)
			}
			if len(idx.Entities) != 2 {
				t.Fatalf("%d entities, want 2", len(idx.Entities))
			}
			e := idx.Entities[0]
			if e.ID != "a.c#fn:f" || e.StartLine != 3 || e.EndByte != 90 || e.BodyHash != "b3:02" || !reflect.DeepEqual(e.Refs, []string{"g"}) {
				t.Errorf("entity = %+v", e)
			}
			if !reflect.DeepEqual(idx.Edges, wantEdge) {
				t.Errorf("edges = %v, want %v", idx.Edges, wantEdge)
			}
		})
	}

	if idx, err := decodeIndex([]byte(`{"entities":[`+entity+`,`+other+`],"edges":[]}`), "r"); err != nil || len(idx.Edges) != 0 {
		t.Errorf("an explicit empty edge list must stay empty: %v, %v", idx, err)
	}
	for _, bad := range []string{`"text"`, `{"entities":[{"path":"a.c"}]}`, `{"entities":[],"edges":[["only-one"]]}`, `{"entities":[],"edges":[{"from":"a"}]}`} {
		if _, err := decodeIndex([]byte(bad), "r"); err == nil {
			t.Errorf("decodeIndex(%s) should fail", bad)
		}
	}
}

func TestDecodeFootprint(t *testing.T) {
	want := []Change{{ID: "a.c#fn:f", Change: "body"}, {ID: "a.c#fn:g", Change: "add"}}
	list := `[{"id":"a.c#fn:f","change":"body"},{"id":"a.c#fn:g","change":"add"}]`
	for _, doc := range []string{
		list,
		`{"base":"x","head":"y","footprint":` + list + `}`,
		`{"entities":` + list + `}`,
		`{"changes":` + list + `}`,
	} {
		got, err := decodeFootprint([]byte(doc))
		if err != nil || !reflect.DeepEqual(got, want) {
			t.Errorf("decodeFootprint(%s) = %v, %v", doc, got, err)
		}
	}
	if got, err := decodeFootprint([]byte(`{"footprint":[]}`)); err != nil || len(got) != 0 {
		t.Errorf("empty footprint: %v, %v", got, err)
	}
	for _, bad := range []string{`{}`, `{"footprint":[{"change":"body"}]}`, `{"footprint":[{"id":"a.c#fn:f","change":"moved"}]}`, `7`} {
		if _, err := decodeFootprint([]byte(bad)); err == nil {
			t.Errorf("decodeFootprint(%s) should fail", bad)
		}
	}
}

// TestExec runs a stand-in dibs binary that records its arguments, to check
// the command lines and the error path. It does not test the real binary.
func TestExec(t *testing.T) {
	dir := t.TempDir()
	bin := filepath.Join(dir, "dibs")
	script := `#!/bin/sh
echo "$(pwd -P)|$*" >> "` + dir + `/calls"
case "$1" in
  index) echo '{"rev":"r1","entities":[{"id":"a.c#fn:f","path":"a.c","kind":"fn","name":"f"}],"edges":[]}' ;;
  footprint) if [ "$3" = "bad" ]; then echo "no such revision: bad" >&2; exit 2; fi
             echo '{"footprint":[{"id":"a.c#fn:f","change":"sig"}]}' ;;
esac
`
	if err := os.WriteFile(bin, []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
	repo := t.TempDir()
	c := &Exec{Bin: bin, Repo: repo}
	ctx := context.Background()

	idx, err := c.Index(ctx, "r1")
	if err != nil || len(idx.Entities) != 1 || idx.Rev != "r1" {
		t.Fatalf("Index = %+v, %v", idx, err)
	}
	fp, err := c.Footprint(ctx, "b1", "h1")
	if err != nil || !reflect.DeepEqual(fp, []Change{{ID: "a.c#fn:f", Change: "sig"}}) {
		t.Fatalf("Footprint = %v, %v", fp, err)
	}
	if _, err := c.Footprint(ctx, "bad", "h1"); err == nil || !strings.Contains(err.Error(), "no such revision") {
		t.Fatalf("a failing command should report its stderr, got %v", err)
	}

	calls, _ := os.ReadFile(filepath.Join(dir, "calls"))
	resolved, _ := filepath.EvalSymlinks(repo)
	want := resolved + "|index --rev r1 --json\n" +
		resolved + "|footprint --base b1 --head h1 --json\n" +
		resolved + "|footprint --base bad --head h1 --json\n"
	if string(calls) != want {
		t.Fatalf("command lines\n got %q\nwant %q", calls, want)
	}
}

func TestFindBin(t *testing.T) {
	dir := t.TempDir()
	bin := filepath.Join(dir, "dibs")
	if err := os.WriteFile(bin, []byte("#!/bin/sh\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("DIBS_BIN", bin)
	if got, err := FindBin(); err != nil || got != bin {
		t.Fatalf("FindBin with DIBS_BIN = %q, %v", got, err)
	}
	t.Setenv("DIBS_BIN", filepath.Join(dir, "missing"))
	if _, err := FindBin(); err == nil {
		t.Fatal("FindBin should fail when DIBS_BIN points nowhere")
	}
	t.Setenv("DIBS_BIN", "")
	t.Setenv("PATH", dir)
	if got, err := FindBin(); err != nil || got != bin {
		t.Fatalf("FindBin on PATH = %q, %v", got, err)
	}
	t.Setenv("PATH", t.TempDir())
	if _, err := FindBin(); err == nil {
		t.Fatal("FindBin should fail when there is no dibs")
	}
}

const toyBase = `# header
func alpha(x) {
  return beta(x)
}

func beta(x) {
  return x
}
`

func TestFakeIndex(t *testing.T) {
	trees := Trees{"r": {
		"a.toy":    toyBase,
		"b.toy":    "func gamma() {\n  alpha(1)\n}\nfunc gamma() {\n}\n",
		"notes.md": "alpha beta\n",
	}}
	idx, err := NewFake(trees).Index(context.Background(), "r")
	if err != nil {
		t.Fatal(err)
	}
	var ids []string
	for _, e := range idx.Entities {
		ids = append(ids, e.ID)
	}
	wantIDs := []string{"a.toy#fn:alpha", "a.toy#fn:beta", "b.toy#fn:gamma", "b.toy#fn:gamma~2"}
	if !reflect.DeepEqual(ids, wantIDs) {
		t.Fatalf("ids = %v, want %v", ids, wantIDs)
	}
	alpha := idx.Entities[0]
	if alpha.StartLine != 2 || alpha.EndLine != 4 {
		t.Errorf("alpha lines %d..%d, want 2..4", alpha.StartLine, alpha.EndLine)
	}
	if got := toyBase[alpha.StartByte:alpha.EndByte]; got != "func alpha(x) {\n  return beta(x)\n}\n" {
		t.Errorf("alpha bytes cover %q", got)
	}
	if !reflect.DeepEqual(alpha.Refs, []string{"beta"}) {
		t.Errorf("alpha refs = %v", alpha.Refs)
	}
	if !strings.HasPrefix(alpha.BodyHash, "b3:") || len(alpha.BodyHash) != 67 || alpha.BodyHash == alpha.SigHash {
		t.Errorf("alpha hashes: body %s sig %s", alpha.BodyHash, alpha.SigHash)
	}
	wantEdges := []Edge{
		{From: "a.toy#fn:alpha", To: "a.toy#fn:beta"},
		{From: "b.toy#fn:gamma", To: "a.toy#fn:alpha"},
	}
	if !reflect.DeepEqual(idx.Edges, wantEdges) {
		t.Errorf("edges = %v, want %v", idx.Edges, wantEdges)
	}
	if _, err := NewFake(trees).Index(context.Background(), "missing"); err == nil {
		t.Error("an unknown revision should fail")
	}
}

func TestFakeFootprint(t *testing.T) {
	trees := Trees{
		"base": {"a.toy": toyBase, "notes.md": "one\n", "old.toy": "# only a comment\nfunc gone() {\n}\n"},
		"body": {"a.toy": strings.Replace(toyBase, "return x", "return x + 1", 1), "notes.md": "one\n", "old.toy": "# only a comment\nfunc gone() {\n}\n"},
		"mixed": {
			"a.toy":    "# header changed\nfunc alpha(x, y) {\n  return beta(x)\n}\n\nfunc delta() {\n}\n",
			"notes.md": "two\n",
			"new.toy":  "func fresh() {\n}\n",
			"data.bin": "",
		},
	}
	f := NewFake(trees)
	ctx := context.Background()

	got, err := f.Footprint(ctx, "base", "base")
	if err != nil || len(got) != 0 {
		t.Fatalf("identical trees: %v, %v", got, err)
	}
	got, err = f.Footprint(ctx, "base", "body")
	if err != nil || !reflect.DeepEqual(got, []Change{{ID: "a.toy#fn:beta", Change: "body"}}) {
		t.Fatalf("body edit: %v, %v", got, err)
	}
	got, err = f.Footprint(ctx, "base", "mixed")
	if err != nil {
		t.Fatal(err)
	}
	want := []Change{
		{ID: "a.toy#file:*", Change: "body"}, // the header comment is outside every entity
		{ID: "a.toy#fn:alpha", Change: "sig"},
		{ID: "a.toy#fn:beta", Change: "del"},
		{ID: "a.toy#fn:delta", Change: "add"},
		{ID: "data.bin#file:*", Change: "add"}, // no grammar: one whole-file entry
		{ID: "new.toy#fn:fresh", Change: "add"},
		{ID: "notes.md#file:*", Change: "body"},
		{ID: "old.toy#file:*", Change: "del"},
		{ID: "old.toy#fn:gone", Change: "del"},
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("mixed footprint\n got %v\nwant %v", got, want)
	}
}

func TestGitSource(t *testing.T) {
	repo := t.TempDir()
	git := func(args ...string) string {
		t.Helper()
		cmd := exec.Command("git", args...)
		cmd.Dir = repo
		cmd.Env = append(os.Environ(), "GIT_CONFIG_GLOBAL=/dev/null", "GIT_CONFIG_SYSTEM=/dev/null",
			"GIT_AUTHOR_NAME=t", "GIT_AUTHOR_EMAIL=t@example.invalid", "GIT_COMMITTER_NAME=t", "GIT_COMMITTER_EMAIL=t@example.invalid")
		out, err := cmd.CombinedOutput()
		if err != nil {
			t.Fatalf("git %v: %v\n%s", args, err, out)
		}
		return strings.TrimSpace(string(out))
	}
	write := func(path, content string) {
		t.Helper()
		full := filepath.Join(repo, path)
		if err := os.MkdirAll(filepath.Dir(full), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(full, []byte(content), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	git("init", "-q", "-b", "main")
	write("a.toy", toyBase)
	write("dir/with space.txt", "no newline at end")
	write("empty.txt", "")
	git("add", "-A")
	git("commit", "-q", "-m", "first")
	first := git("rev-parse", "HEAD")
	write("a.toy", strings.Replace(toyBase, "return x", "return 2 * x", 1))
	git("commit", "-q", "-am", "second")
	second := git("rev-parse", "HEAD")

	src := GitSource{Repo: repo}
	files, err := src.Files(context.Background(), first)
	if err != nil {
		t.Fatal(err)
	}
	if len(files) != 3 || string(files["a.toy"]) != toyBase || string(files["dir/with space.txt"]) != "no newline at end" || len(files["empty.txt"]) != 0 {
		t.Fatalf("files at first commit = %q", files)
	}

	f := NewFake(src)
	got, err := f.Footprint(context.Background(), first, second)
	if err != nil || !reflect.DeepEqual(got, []Change{{ID: "a.toy#fn:beta", Change: "body"}}) {
		t.Fatalf("footprint between commits: %v, %v", got, err)
	}
	if _, err := src.Files(context.Background(), "0000000000000000000000000000000000000001"); err == nil {
		t.Fatal("an unknown commit should fail")
	}
}

// The shape `dibs index --json` really prints: files carry a count of
// entities, not the records.
func TestDecodeIndexOfTheRealCLI(t *testing.T) {
	doc := `{"rev":null,"files":[{"path":"m.py","language":"python","entities":2,"error_nodes":0,"structural_errors":0}],
	"entities":[{"id":"m.py#file:*","path":"m.py","kind":"file","name":"*","start_line":1,"end_line":7,"start_byte":0,"end_byte":74,"sig_hash":"b3:aa","body_hash":"b3:aa","refs":[]},
	{"id":"m.py#fn:a","path":"m.py","kind":"fn","name":"a","start_line":1,"end_line":3,"start_byte":0,"end_byte":45,"sig_hash":"b3:bb","body_hash":"b3:cc","refs":["b"]}],
	"edges":[{"from":"m.py#fn:a","to":"m.py#fn:b"}]}`
	idx, err := decodeIndex([]byte(doc), "abc")
	if err != nil {
		t.Fatal(err)
	}
	if idx.Rev != "abc" || len(idx.Entities) != 2 || len(idx.Edges) != 1 || idx.Entities[1].EndByte != 45 {
		t.Fatalf("%+v", idx)
	}
}
