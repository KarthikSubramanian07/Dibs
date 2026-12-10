// Package record defines one line of the merge corpus.
//
// The corpus is JSON Lines: one Record per two-parent merge commit. The
// extractor writes it and "dibs replay" reads it, so the field names and
// their meaning are a contract. experiments/replay/README.md is the prose
// version of this file.
package record

import (
	"bytes"
	"encoding/json"
	"slices"
	"strings"
)

// DateLayout is ISO 8601 in UTC with second precision, for example
// 2005-04-18T19:46:53Z.
const DateLayout = "2006-01-02T15:04:05Z"

// RegularMode is the mode of an ordinary, non-executable file. Mode fields
// are left out of a record when they hold this value, because nearly every
// entry would repeat it.
const RegularMode = "100644"

// Record describes one merge commit with exactly two parents.
type Record struct {
	// Repo is the short name given to the extractor, for example "git".
	Repo string `json:"repo"`
	// Merge, P1 and P2 are the merge commit and its parents in order.
	Merge string `json:"merge"`
	P1    string `json:"p1"`
	P2    string `json:"p2"`
	// Base is the first merge base git prints for P1 and P2. It is null
	// when the parents share no history.
	Base *string `json:"base"`
	// Bases is how many merge bases exist. More than one means a
	// criss-cross history.
	Bases int `json:"bases"`
	// Date is the committer date of the merge in UTC.
	Date string `json:"date"`
	// Subject is the first paragraph of the commit message on one line.
	Subject string `json:"subject"`
	// Mainline is true when the merge is on the first-parent chain of the
	// extracted revision.
	Mainline bool `json:"mainline"`
	// Git is what git itself makes of merging P1 and P2 today.
	Git GitMerge `json:"git"`
	// Ours lists the paths that differ between Base and P1, Theirs between
	// Base and P2. Rename detection is off: a rename is a delete and an add.
	Ours   []Change `json:"ours"`
	Theirs []Change `json:"theirs"`
	// Both lists the paths that are in Ours and in Theirs and that ended up
	// different on the two sides.
	Both []Both `json:"both"`
}

// GitMerge is the outcome of "git merge-tree --write-tree P1 P2" next to
// what the merge commit actually contains.
type GitMerge struct {
	// Clean is true when git merged without conflicts.
	Clean bool `json:"clean"`
	// ConflictFiles are the conflicted paths, sorted by byte value.
	ConflictFiles []string `json:"conflict_files"`
	// AutoTree is the tree git wrote. For a conflicted merge its files
	// contain conflict markers. It is null only if git could not finish.
	AutoTree *string `json:"auto_tree"`
	// MergeTree is the tree of the real merge commit.
	MergeTree string `json:"merge_tree"`
	// MatchesAuto is true when Clean is true and AutoTree equals MergeTree.
	// Clean without MatchesAuto means someone changed the result by hand.
	MatchesAuto bool `json:"matches_auto"`
	// Attributes is present only when reading .gitattributes changes the
	// outcome. See AttrMerge.
	Attributes *AttrMerge `json:"attributes,omitempty"`
	// Error holds git's message when merge-tree gave up on this pair. It
	// is absent otherwise. Such a merge is neither clean nor conflicted.
	Error string `json:"error,omitempty"`
}

// AttrMerge is the same merge with the .gitattributes of the first parent
// applied, which is what "git merge" does in a checkout of that parent.
// The fields mean what they mean in GitMerge.
//
// The plain merge in GitMerge ignores attributes, so it reports every
// textual collision. This one shows what a person merging on their own
// machine saw: a file marked merge=union never conflicts, a file marked
// -merge or binary conflicts whenever both sides changed it.
type AttrMerge struct {
	Clean         bool     `json:"clean"`
	ConflictFiles []string `json:"conflict_files"`
	AutoTree      *string  `json:"auto_tree"`
	MatchesAuto   bool     `json:"matches_auto"`
	Error         string   `json:"error,omitempty"`
}

// Effective returns the verdict with attributes applied: the Attributes
// block when there is one, and the plain verdict when attributes change
// nothing.
func (g *GitMerge) Effective() AttrMerge {
	if g.Attributes != nil {
		return *g.Attributes
	}
	return AttrMerge{Clean: g.Clean, ConflictFiles: g.ConflictFiles, AutoTree: g.AutoTree, MatchesAuto: g.MatchesAuto, Error: g.Error}
}

// NewAttrMerge compares the merge with attributes against the plain one and
// returns the block to store, or nil when the two agree on the verdict, the
// tree and the conflicted paths. Both arguments describe the same pair of
// commits; mergeTree is the tree of the real merge commit.
func NewAttrMerge(plain *GitMerge, clean bool, tree string, conflictFiles []string, failure, mergeTree string) *AttrMerge {
	attr := &AttrMerge{ConflictFiles: conflictFiles, Error: failure}
	if failure == "" {
		attr.Clean = clean
		attr.AutoTree = &tree
		attr.MatchesAuto = clean && tree == mergeTree
	}
	same := attr.Clean == plain.Clean && (attr.Error == "") == (plain.Error == "") &&
		equalID(attr.AutoTree, plain.AutoTree) && slices.Equal(attr.ConflictFiles, plain.ConflictFiles)
	if same {
		return nil
	}
	return attr
}

func equalID(a, b *string) bool {
	if a == nil || b == nil {
		return a == b
	}
	return *a == *b
}

// Change is one path that differs between the merge base and one parent.
type Change struct {
	Path string `json:"path"`
	// Status is A (added), D (deleted), M (content or mode changed) or
	// T (the kind of entry changed, for example file to symbolic link).
	Status string `json:"status"`
	// Base and Side are object ids, null where the path does not exist.
	// They are blob ids except for submodule entries (mode 160000), where
	// they are commit ids of the submodule.
	Base *string `json:"base"`
	Side *string `json:"side"`
	// BaseMode and SideMode are present only when the entry exists and is
	// not a regular file: 100755, 120000 or 160000.
	BaseMode string `json:"base_mode,omitempty"`
	SideMode string `json:"side_mode,omitempty"`
}

// Both is one path that both parents changed, to different results.
type Both struct {
	Path string `json:"path"`
	// Base, Ours, Theirs and Result are the object ids at the merge base,
	// at P1, at P2 and in the real merge commit. Null means no file there.
	Base   *string `json:"base"`
	Ours   *string `json:"ours"`
	Theirs *string `json:"theirs"`
	Result *string `json:"result"`
	// GitConflict is true when the path is in Git.ConflictFiles.
	GitConflict bool `json:"git_conflict"`
	// The mode fields follow the same rule as in Change.
	BaseMode   string `json:"base_mode,omitempty"`
	OursMode   string `json:"ours_mode,omitempty"`
	TheirsMode string `json:"theirs_mode,omitempty"`
	ResultMode string `json:"result_mode,omitempty"`
}

// Entry is a file as a tree holds it: a mode and an object id. The zero
// value means "no file at this path".
type Entry struct {
	Mode string
	OID  string
}

// Exists reports whether the entry stands for a file.
func (e Entry) Exists() bool { return e.OID != "" }

// ID returns the object id for a record field, or nil for a missing file.
func (e Entry) ID() *string {
	if !e.Exists() {
		return nil
	}
	id := e.OID
	return &id
}

// ModeField returns the mode for a record field. It is empty for a missing
// file and for a regular file.
func (e Entry) ModeField() string {
	if !e.Exists() || e.Mode == RegularMode {
		return ""
	}
	return e.Mode
}

// Status names the change from one entry to another with the letter git
// uses in a raw diff when rename detection is off.
func Status(from, to Entry) string {
	switch {
	case !from.Exists():
		return "A"
	case !to.Exists():
		return "D"
	case kind(from.Mode) != kind(to.Mode):
		return "T"
	default:
		return "M"
	}
}

// kind is the object type part of a mode: 100 for files, 120 for symbolic
// links, 160 for submodules.
func kind(mode string) string {
	if len(mode) < 3 {
		return mode
	}
	return mode[:3]
}

// NewChange describes a path that differs between the base and one side.
// The extractor passes the status letter git printed. The verifier passes
// Status(base, side), so a disagreement between the two shows up as a
// mismatch.
func NewChange(path, status string, base, side Entry) Change {
	return Change{
		Path:     CleanPath(path),
		Status:   status,
		Base:     base.ID(),
		Side:     side.ID(),
		BaseMode: base.ModeField(),
		SideMode: side.ModeField(),
	}
}

// NewBoth describes a path that both sides changed.
func NewBoth(path string, base, ours, theirs, result Entry, conflict bool) Both {
	return Both{
		Path:        CleanPath(path),
		Base:        base.ID(),
		Ours:        ours.ID(),
		Theirs:      theirs.ID(),
		Result:      result.ID(),
		GitConflict: conflict,
		BaseMode:    base.ModeField(),
		OursMode:    ours.ModeField(),
		TheirsMode:  theirs.ModeField(),
		ResultMode:  result.ModeField(),
	}
}

// CleanPath makes a path safe for JSON. Git paths are bytes and JSON strings
// are Unicode, so bytes that are not valid UTF-8 become U+FFFD. The object
// ids in the record still identify the content exactly.
func CleanPath(path string) string { return strings.ToValidUTF8(path, "�") }

// Lossy reports whether a cleaned path may differ from the bytes git stores.
func Lossy(cleaned string) bool { return strings.ContainsRune(cleaned, '�') }

// Marshal encodes the record as one line of JSON ending in a newline. The
// characters <, > and & are written as they are, which keeps commit subjects
// readable.
func (r *Record) Marshal() ([]byte, error) {
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(r); err != nil {
		return nil, err
	}
	return buf.Bytes(), nil
}
