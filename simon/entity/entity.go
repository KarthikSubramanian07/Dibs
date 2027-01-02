// Package entity parses and compares entity ids, the unit of ownership in
// Dibs (PROTOCOL section 2). An id has the form
//
//	<repo-relative path>#<kind>:<name>
//
// and every file also has the whole-file entity <path>#file:*.
package entity

import (
	"fmt"
	"strings"
)

// FileKind is the kind of the whole-file entity.
const FileKind = "file"

// fileSuffix ends the id of a whole-file entity.
const fileSuffix = "#" + FileKind + ":*"

var kinds = map[string]bool{
	"fn": true, "type": true, "macro": true, "var": true,
	"class": true, "method": true, "decl": true, FileKind: true,
}

// split returns the offset of the '#' between the path and the kind, or -1.
// It is the first '#' that a known kind and a ':' follow, because both sides
// may contain '#': a path (notes#1.txt), and the name of a private method in
// JavaScript (method:A.#run). Rust (split_entity_id in dibs-core) and
// TypeScript (parseEntityId) split the same way.
func split(id string) int {
	for from := 0; ; {
		i := strings.IndexByte(id[from:], '#')
		if i < 0 {
			return -1
		}
		hash := from + i
		if kind, _, ok := strings.Cut(id[hash+1:], ":"); ok && kinds[kind] {
			return hash
		}
		from = hash + 1
	}
}

// Parse splits an id into path, kind and name.
func Parse(id string) (path, kind, name string, err error) {
	hash := split(id)
	if hash <= 0 {
		return "", "", "", fmt.Errorf("entity id %q: want <path>#<kind>:<name> with a known kind", id)
	}
	path = id[:hash]
	kind, name, _ = strings.Cut(id[hash+1:], ":")
	if name == "" {
		return "", "", "", fmt.Errorf("entity id %q: want <path>#<kind>:<name>", id)
	}
	if kind == FileKind && name != "*" {
		return "", "", "", fmt.Errorf("entity id %q: the whole-file entity is written %s", id, fileSuffix)
	}
	if strings.HasPrefix(path, "/") || strings.ContainsAny(id, "\x00\n\r") {
		return "", "", "", fmt.Errorf("entity id %q: path must be relative and on one line", id)
	}
	return path, kind, name, nil
}

// Path returns the path part of an id, or the whole string if it is not one.
func Path(id string) string {
	if hash := split(id); hash >= 0 {
		return id[:hash]
	}
	return id
}

// IsFile reports whether id is a whole-file entity.
func IsFile(id string) bool {
	return strings.HasSuffix(id, fileSuffix)
}

// File returns the whole-file entity of a path.
func File(path string) string {
	return path + fileSuffix
}

// Conflict reports whether dibs on a and dibs on b exclude each other for
// two different agents: they are the same entity, or they are in the same
// file and one of them is the whole file.
func Conflict(a, b string) bool {
	if a == b {
		return true
	}
	if !IsFile(a) && !IsFile(b) {
		return false
	}
	return Path(a) == Path(b)
}
