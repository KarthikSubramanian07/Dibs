package coupling

import (
	"reflect"
	"testing"

	"github.com/KarthikSubramanian07/Dibs/maitred/core"
)

// The test graph. Edges point from user to used.
//
//	a.c: f -> g -> h      i (no edges)
//	b.c: p -> g           q -> p
//	c.c: z -> h
func testIndex() *core.Index {
	ent := func(path, name string, at int) core.Entity {
		return core.Entity{ID: path + "#fn:" + name, Path: path, Kind: "fn", Name: name, StartByte: at}
	}
	return &core.Index{
		Entities: []core.Entity{
			ent("a.c", "h", 30), ent("a.c", "f", 10), ent("a.c", "g", 20), ent("a.c", "i", 40),
			ent("b.c", "p", 10), ent("b.c", "q", 20),
			ent("c.c", "z", 10),
		},
		Edges: []core.Edge{
			{From: "a.c#fn:f", To: "a.c#fn:g"},
			{From: "a.c#fn:g", To: "a.c#fn:h"},
			{From: "b.c#fn:p", To: "a.c#fn:g"},
			{From: "b.c#fn:q", To: "b.c#fn:p"},
			{From: "c.c#fn:z", To: "a.c#fn:h"},
			{From: "a.c#fn:f", To: "a.c#fn:f"}, // a self reference is not coupling
		},
	}
}

func all(string) bool { return true }

func TestNeighbors(t *testing.T) {
	g := New(testIndex())
	cases := map[string][]string{
		"a.c#fn:g":    {"a.c#fn:f", "a.c#fn:h", "b.c#fn:p"},
		"a.c#fn:f":    {"a.c#fn:g"},
		"a.c#fn:i":    nil,
		"a.c#file:*":  {"b.c#fn:p", "c.c#fn:z"},
		"zzz.c#fn:no": nil,
	}
	for id, want := range cases {
		if got := g.Neighbors(id); !reflect.DeepEqual(got, want) && !(len(got) == 0 && len(want) == 0) {
			t.Errorf("Neighbors(%s) = %v, want %v", id, got, want)
		}
	}
	var none *Graph
	if none.Neighbors("a.c#fn:g") != nil || none.Nearby([]string{"a.c#fn:g"}, 5, all) != nil {
		t.Error("the nil graph should be empty")
	}
}

func TestNearby(t *testing.T) {
	g := New(testIndex())
	cases := []struct {
		name   string
		starts []string
		limit  int
		free   func(string) bool
		want   []string
	}{
		{
			// Distance 1: f, h (same file first), then p. Distance 2: q, z.
			// Then the rest of the file: i.
			name: "distance then same file", starts: []string{"a.c#fn:g"}, limit: 10, free: all,
			want: []string{"a.c#fn:f", "a.c#fn:h", "b.c#fn:p", "b.c#fn:q", "c.c#fn:z", "a.c#fn:i"},
		},
		{
			name: "limit", starts: []string{"a.c#fn:g"}, limit: 2, free: all,
			want: []string{"a.c#fn:f", "a.c#fn:h"},
		},
		{
			// Claimed entities are skipped but still walked through.
			name: "skips what is not free", starts: []string{"a.c#fn:g"}, limit: 3,
			free: func(id string) bool { return id != "a.c#fn:f" && id != "b.c#fn:p" },
			want: []string{"a.c#fn:h", "b.c#fn:q", "c.c#fn:z"},
		},
		{
			name: "isolated entity falls back to its file", starts: []string{"a.c#fn:i"}, limit: 2, free: all,
			want: []string{"a.c#fn:f", "a.c#fn:g"},
		},
		{
			// From a whole file: the entities coupled to anything in it.
			name: "file start", starts: []string{"a.c#file:*"}, limit: 5, free: all,
			want: []string{"b.c#fn:p", "c.c#fn:z", "b.c#fn:q"},
		},
		{
			name: "several starts", starts: []string{"b.c#fn:q", "c.c#fn:z"}, limit: 3, free: all,
			want: []string{"b.c#fn:p", "a.c#fn:h", "a.c#fn:g"},
		},
		{
			name: "unknown start", starts: []string{"new.c#fn:fresh"}, limit: 5, free: all,
			want: nil,
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := g.Nearby(tc.starts, tc.limit, tc.free)
			if !reflect.DeepEqual(got, tc.want) {
				t.Fatalf("Nearby = %v\n     want %v", got, tc.want)
			}
		})
	}
}
