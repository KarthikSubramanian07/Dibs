package core

import (
	"encoding/json"
	"fmt"
	"sort"
)

// This file is the only place that knows the JSON that `dibs --json` prints.
// PROTOCOL section 10 names the commands but not their output, so the shapes
// here are assumptions, kept tolerant and in one place:
//
//	dibs index --rev REV --json
//	  {"rev": "...", "entities": [<entity record>...], "edges": [{"from": id, "to": id}...]}
//	  The real CLI also prints "files": [{"path", "language", "entities": N,
//	  "error_nodes", "structural_errors"}], where N is a count; it is ignored.
//	  A bare array of entity records is also accepted, entities may be
//	  grouped as {"files": [{"path": "...", "entities": [...]}]}, and an edge
//	  may be written as a two-element array [from, to]. If there are no
//	  edges, they are derived from each entity's `refs`.
//
//	dibs footprint --base REV --head REV --json
//	  {"footprint": [{"id": "...", "change": "body"}...]}
//	  The list may also be under "entities" or "changes", or be the whole
//	  document.

// decodeIndex reads the output of `dibs index --json`.
func decodeIndex(doc []byte, rev string) (*Index, error) {
	var wire struct {
		Rev      string     `json:"rev"`
		Entities []Entity   `json:"entities"`
		Edges    []wireEdge `json:"edges"`
		// The real CLI lists files with a count of entities each; an
		// older form grouped the entity records under their file.
		Files []struct {
			Entities json.RawMessage `json:"entities"`
		} `json:"files"`
	}
	if err := json.Unmarshal(doc, &wire); err != nil {
		// Not an object. It may be a bare list of entities.
		if listErr := json.Unmarshal(doc, &wire.Entities); listErr != nil {
			return nil, fmt.Errorf("decode index: %w", err)
		}
	}
	for _, f := range wire.Files {
		var grouped []Entity
		if json.Unmarshal(f.Entities, &grouped) == nil {
			wire.Entities = append(wire.Entities, grouped...)
		}
	}
	idx := &Index{Rev: wire.Rev, Entities: wire.Entities}
	if idx.Rev == "" {
		idx.Rev = rev
	}
	for i, e := range idx.Entities {
		if e.ID == "" {
			return nil, fmt.Errorf("decode index: entity %d has no id", i)
		}
	}
	if wire.Edges == nil {
		idx.Edges = EdgesFromRefs(idx.Entities)
	} else {
		idx.Edges = make([]Edge, len(wire.Edges))
		for i, e := range wire.Edges {
			idx.Edges[i] = Edge(e)
		}
	}
	return idx, nil
}

// wireEdge accepts {"from": a, "to": b} and [a, b].
type wireEdge Edge

func (e *wireEdge) UnmarshalJSON(doc []byte) error {
	var obj struct {
		From string `json:"from"`
		To   string `json:"to"`
	}
	if err := json.Unmarshal(doc, &obj); err == nil {
		e.From, e.To = obj.From, obj.To
	} else {
		var pair []string
		if err := json.Unmarshal(doc, &pair); err != nil || len(pair) != 2 {
			return fmt.Errorf("edge %s: want {\"from\", \"to\"} or [from, to]", doc)
		}
		e.From, e.To = pair[0], pair[1]
	}
	if e.From == "" || e.To == "" {
		return fmt.Errorf("edge %s: missing an end", doc)
	}
	return nil
}

// decodeFootprint reads the output of `dibs footprint --json`.
func decodeFootprint(doc []byte) ([]Change, error) {
	var list []Change
	if err := json.Unmarshal(doc, &list); err != nil {
		var wire struct {
			Footprint *[]Change `json:"footprint"`
			Entities  *[]Change `json:"entities"`
			Changes   *[]Change `json:"changes"`
		}
		if err := json.Unmarshal(doc, &wire); err != nil {
			return nil, fmt.Errorf("decode footprint: %w", err)
		}
		switch {
		case wire.Footprint != nil:
			list = *wire.Footprint
		case wire.Entities != nil:
			list = *wire.Entities
		case wire.Changes != nil:
			list = *wire.Changes
		default:
			return nil, fmt.Errorf("decode footprint: no footprint, entities or changes member")
		}
	}
	for i, c := range list {
		if c.ID == "" {
			return nil, fmt.Errorf("decode footprint: entry %d has no id", i)
		}
		switch c.Change {
		case ChangeBody, ChangeSig, ChangeAdd, ChangeDel:
		default:
			return nil, fmt.Errorf("decode footprint: entry %s has unknown change %q", c.ID, c.Change)
		}
	}
	return list, nil
}

// EdgesFromRefs builds coupling edges from the `refs` names of each entity.
// A name that several entities share resolves to the one in the same file if
// there is one, and to all of them otherwise. Over-linking is harmless: the
// graph only feeds suggestions and heads-up notices.
func EdgesFromRefs(entities []Entity) []Edge {
	byName := map[string][]Entity{}
	for _, e := range entities {
		byName[e.Name] = append(byName[e.Name], e)
	}
	seen := map[Edge]bool{}
	var edges []Edge
	for _, from := range entities {
		for _, ref := range from.Refs {
			targets := byName[ref]
			var local []Entity
			for _, to := range targets {
				if to.Path == from.Path {
					local = append(local, to)
				}
			}
			if len(local) > 0 {
				targets = local
			}
			for _, to := range targets {
				edge := Edge{From: from.ID, To: to.ID}
				if to.ID != from.ID && !seen[edge] {
					seen[edge] = true
					edges = append(edges, edge)
				}
			}
		}
	}
	sort.Slice(edges, func(i, j int) bool {
		if edges[i].From != edges[j].From {
			return edges[i].From < edges[j].From
		}
		return edges[i].To < edges[j].To
	})
	return edges
}
