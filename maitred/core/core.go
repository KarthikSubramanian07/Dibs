// Package core is maitred's view of the Rust `dibs` binary: the entity index
// and footprints of PROTOCOL sections 2, 3 and 10.
//
// maitred never parses source code itself. It asks a Core. Exec runs the
// real binary and Fake understands a toy language, so the coordinator can be
// tested end to end without the Rust toolchain.
package core

import "context"

// Entity is one record of the index.
type Entity struct {
	ID        string   `json:"id"`
	Path      string   `json:"path"`
	Kind      string   `json:"kind"`
	Name      string   `json:"name"`
	StartLine int      `json:"start_line"`
	EndLine   int      `json:"end_line"`
	StartByte int      `json:"start_byte"`
	EndByte   int      `json:"end_byte"`
	SigHash   string   `json:"sig_hash"`
	BodyHash  string   `json:"body_hash"`
	Refs      []string `json:"refs"`
}

// Edge is one edge of the coupling graph: From uses To.
type Edge struct {
	From string `json:"from"`
	To   string `json:"to"`
}

// Index is the entity index of one revision.
type Index struct {
	Rev      string
	Entities []Entity
	Edges    []Edge
}

// Change is one footprint entry.
type Change struct {
	ID     string `json:"id"`
	Change string `json:"change"`
}

// Kinds of change in a footprint.
const (
	ChangeBody = "body"
	ChangeSig  = "sig"
	ChangeAdd  = "add"
	ChangeDel  = "del"
)

// Core answers questions about the code in one repository.
type Core interface {
	// Index returns the entities and coupling edges of the tree at rev.
	Index(ctx context.Context, rev string) (*Index, error)
	// Footprint returns the entities that differ between two commits.
	Footprint(ctx context.Context, base, head string) ([]Change, error)
}
