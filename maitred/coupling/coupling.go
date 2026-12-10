// Package coupling holds the coupling graph of the entity index: an edge
// between A and B means one of them uses the other. maitred uses it for two
// things. When a claim is denied it suggests free entities near the
// contested one, and when a claim is granted it warns the holders of the
// entities next to it.
package coupling

import (
	"sort"

	"github.com/KarthikSubramanian07/Dibs/maitred/core"
	"github.com/KarthikSubramanian07/Dibs/maitred/entity"
)

// Graph is an undirected view of the index edges. A Graph is immutable, so
// it can be shared between goroutines. The nil Graph is empty.
type Graph struct {
	adj   map[string][]string // neighbours of each entity, sorted
	files map[string][]string // entities of each file, in source order
}

// New builds the graph of an index. Edges that mention an entity the index
// does not list are kept, because a claim may be on an entity that does not
// exist on the trunk yet.
func New(idx *core.Index) *Graph {
	g := &Graph{adj: map[string][]string{}, files: map[string][]string{}}
	if idx == nil {
		return g
	}
	entities := append([]core.Entity(nil), idx.Entities...)
	sort.SliceStable(entities, func(i, j int) bool {
		if entities[i].Path != entities[j].Path {
			return entities[i].Path < entities[j].Path
		}
		return entities[i].StartByte < entities[j].StartByte
	})
	for _, e := range entities {
		if !entity.IsFile(e.ID) {
			g.files[e.Path] = append(g.files[e.Path], e.ID)
		}
	}
	sets := map[string]map[string]bool{}
	link := func(a, b string) {
		if sets[a] == nil {
			sets[a] = map[string]bool{}
		}
		sets[a][b] = true
	}
	for _, e := range idx.Edges {
		if e.From != e.To {
			link(e.From, e.To)
			link(e.To, e.From)
		}
	}
	for id, set := range sets {
		g.adj[id] = sortedSet(set)
	}
	return g
}

// Neighbors returns the entities one edge away from id, sorted. For a
// whole-file entity it returns the neighbours of everything in the file that
// lie outside the file.
func (g *Graph) Neighbors(id string) []string {
	if g == nil {
		return nil
	}
	if !entity.IsFile(id) {
		return g.adj[id]
	}
	path := entity.Path(id)
	set := map[string]bool{}
	for _, member := range g.files[path] {
		for _, n := range g.adj[member] {
			if entity.Path(n) != path {
				set[n] = true
			}
		}
	}
	return sortedSet(set)
}

// Nearby returns up to limit entities for which free reports true, closest
// first: by breadth-first distance from the start entities, and within one
// distance the ones that share a file with a start entity come first. If the
// graph runs out, the rest of the start files is offered in source order,
// since code in the same file is the next best place to work.
func (g *Graph) Nearby(starts []string, limit int, free func(id string) bool) []string {
	if g == nil || limit <= 0 {
		return nil
	}
	visited := map[string]bool{}
	home := map[string]bool{}
	var frontier, paths []string
	for _, s := range starts {
		path := entity.Path(s)
		if !home[path] {
			home[path] = true
			paths = append(paths, path)
		}
		visited[s] = true
		if entity.IsFile(s) {
			// A file stands for all its entities.
			for _, member := range g.files[path] {
				if !visited[member] {
					visited[member] = true
					frontier = append(frontier, member)
				}
			}
		} else {
			frontier = append(frontier, s)
		}
	}

	var out []string
	take := func(id string) bool {
		if free(id) {
			out = append(out, id)
		}
		return len(out) == limit
	}
	for len(frontier) > 0 {
		set := map[string]bool{}
		for _, id := range frontier {
			for _, n := range g.adj[id] {
				if !visited[n] {
					set[n] = true
				}
			}
		}
		level := sortedSet(set)
		sort.SliceStable(level, func(i, j int) bool {
			return home[entity.Path(level[i])] && !home[entity.Path(level[j])]
		})
		for _, id := range level {
			visited[id] = true
			if take(id) {
				return out
			}
		}
		frontier = level
	}
	for _, path := range paths {
		for _, id := range g.files[path] {
			if !visited[id] {
				visited[id] = true
				if take(id) {
					return out
				}
			}
		}
	}
	return out
}

func sortedSet(set map[string]bool) []string {
	out := make([]string, 0, len(set))
	for id := range set {
		out = append(out, id)
	}
	sort.Strings(out)
	return out
}
