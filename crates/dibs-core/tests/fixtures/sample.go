// Package p.
package p

import "fmt"

const A = 1
const (
	B = 2
	C = 3
)
var V int

// T is a type.
type T struct{ x int }
type (
	U int
	W string
)
type I interface{ M() }

// F does.
func F(a int) int { return a }

func (t *T) Method(x int) error { return nil }
func (T) Value() {}
func G[K comparable](k K) {}
