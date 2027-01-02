package entity

import "testing"

func TestParse(t *testing.T) {
	good := []struct{ id, path, kind, name string }{
		{"xdiff/xdiffi.c#fn:xdl_recs_cmp", "xdiff/xdiffi.c", "fn", "xdl_recs_cmp"},
		{"xdiff/xdiff.h#type:xpparam_t", "xdiff/xdiff.h", "type", "xpparam_t"},
		{"xdiff/xmacros.h#macro:XDL_MIN", "xdiff/xmacros.h", "macro", "XDL_MIN"},
		{"a.py#method:Parser.parse", "a.py", "method", "Parser.parse"},
		{"a.c#fn:f~2", "a.c", "fn", "f~2"},
		{"README.md#file:*", "README.md", "file", "*"},
		{"notes#1.txt#var:x", "notes#1.txt", "var", "x"},
		{"a.cc#fn:ns::f", "a.cc", "fn", "ns::f"},
		{"p.js#method:A.#p", "p.js", "method", "A.#p"},
		{"p.js#method:A.#p~2", "p.js", "method", "A.#p~2"},
		{"notes#1/p.js#method:A.#p", "notes#1/p.js", "method", "A.#p"},
	}
	for _, tc := range good {
		path, kind, name, err := Parse(tc.id)
		if err != nil {
			t.Errorf("Parse(%q): %v", tc.id, err)
			continue
		}
		if path != tc.path || kind != tc.kind || name != tc.name {
			t.Errorf("Parse(%q) = %q, %q, %q", tc.id, path, kind, name)
		}
		if Path(tc.id) != tc.path {
			t.Errorf("Path(%q) = %q", tc.id, Path(tc.id))
		}
	}
	bad := []string{
		"", "a.c", "#fn:f", "a.c#", "a.c#fn", "a.c#fn:", "a.c#thing:f",
		"a.c#file:x", "/abs/a.c#fn:f", "a.c#fn:f\n",
	}
	for _, id := range bad {
		if _, _, _, err := Parse(id); err == nil {
			t.Errorf("Parse(%q) should fail", id)
		}
	}
}

func TestFileAndConflict(t *testing.T) {
	if File("a/b.c") != "a/b.c#file:*" || !IsFile("a/b.c#file:*") || IsFile("a/b.c#fn:file") {
		t.Fatal("File and IsFile disagree")
	}
	cases := []struct {
		a, b string
		want bool
	}{
		{"a.c#fn:f", "a.c#fn:f", true},
		{"a.c#fn:f", "a.c#fn:g", false},
		{"a.c#fn:f", "b.c#fn:f", false},
		{"a.c#file:*", "a.c#fn:f", true},
		{"p.js#file:*", "p.js#method:A.#p", true},
		{"a.c#file:*", "a.c#file:*", true},
		{"a.c#file:*", "b.c#fn:f", false},
		{"a.c#file:*", "b.c#file:*", false},
		// A path that is a prefix of another is still another file.
		{"a.c#file:*", "a.cc#fn:f", false},
	}
	for _, tc := range cases {
		if got := Conflict(tc.a, tc.b); got != tc.want {
			t.Errorf("Conflict(%q, %q) = %v, want %v", tc.a, tc.b, got, tc.want)
		}
		if got := Conflict(tc.b, tc.a); got != tc.want {
			t.Errorf("Conflict(%q, %q) = %v, want %v", tc.b, tc.a, got, tc.want)
		}
	}
}
