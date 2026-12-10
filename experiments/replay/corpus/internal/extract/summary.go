package extract

import (
	"encoding/json"
	"os"
	"path/filepath"

	"github.com/KarthikSubramanian07/Dibs/experiments/replay/corpus/internal/record"
)

// Counts are the totals reported next to a corpus. Every count except
// MergesTotal and OctopusSkipped is over the records in the corpus file.
type Counts struct {
	// MergesTotal is every merge commit reachable from the extracted
	// revision, with any number of parents.
	MergesTotal int `json:"merges_total"`
	// OctopusSkipped is how many of those have three or more parents. They
	// are not in the corpus.
	OctopusSkipped int `json:"octopus_skipped"`
	// Records is the number of lines in the corpus file.
	Records int `json:"records"`
	// Mainline is how many records are on the first-parent chain.
	Mainline int `json:"mainline"`
	// NoBase is how many merges join histories with no common ancestor.
	NoBase int `json:"no_base"`
	// MultiBase is how many merges have more than one merge base.
	MultiBase int `json:"multi_base"`
	// GitClean and GitConflicted split the records by what git merge-tree
	// says today. MergeTreeFailed counts pairs git could not merge at all.
	GitClean        int `json:"git_clean"`
	GitConflicted   int `json:"git_conflicted"`
	MergeTreeFailed int `json:"merge_tree_failed"`
	// CleanHandEdited is how many clean merges have a merge commit whose
	// tree differs from the tree git produces.
	CleanHandEdited int `json:"clean_hand_edited"`
	// WithBothChanged is how many merges have at least one path that both
	// parents changed to different results.
	WithBothChanged int `json:"with_both_changed"`
	// LossyPaths is how many path strings in the corpus contain U+FFFD,
	// which is what bytes that are not valid UTF-8 are replaced with.
	LossyPaths int `json:"lossy_paths"`
	// WithAttributes repeats the verdict counts for the merge that applies
	// the .gitattributes of the first parent.
	WithAttributes AttrCounts `json:"with_attributes"`
}

// AttrCounts are the verdict counts when attributes are applied, as
// "git merge" in a checkout does. The plain counts above ignore attributes.
type AttrCounts struct {
	// Differ is how many records carry a git.attributes block, that is,
	// how many merges come out differently once attributes are applied.
	Differ int `json:"differ"`
	// The remaining counts mirror the plain ones.
	GitClean        int `json:"git_clean"`
	GitConflicted   int `json:"git_conflicted"`
	MergeTreeFailed int `json:"merge_tree_failed"`
	CleanHandEdited int `json:"clean_hand_edited"`
}

// add counts one record.
func (c *Counts) add(r *record.Record) {
	c.Records++
	if r.Mainline {
		c.Mainline++
	}
	if r.Bases == 0 {
		c.NoBase++
	}
	if r.Bases > 1 {
		c.MultiBase++
	}
	switch {
	case r.Git.Error != "":
		c.MergeTreeFailed++
	case r.Git.Clean:
		c.GitClean++
		if !r.Git.MatchesAuto {
			c.CleanHandEdited++
		}
	default:
		c.GitConflicted++
	}
	if r.Git.Attributes != nil {
		c.WithAttributes.Differ++
	}
	switch effective := r.Git.Effective(); {
	case effective.Error != "":
		c.WithAttributes.MergeTreeFailed++
	case effective.Clean:
		c.WithAttributes.GitClean++
		if !effective.MatchesAuto {
			c.WithAttributes.CleanHandEdited++
		}
	default:
		c.WithAttributes.GitConflicted++
	}
	if len(r.Both) > 0 {
		c.WithBothChanged++
	}
	for _, p := range r.Git.ConflictFiles {
		c.countPath(p)
	}
	for _, ch := range r.Ours {
		c.countPath(ch.Path)
	}
	for _, ch := range r.Theirs {
		c.countPath(ch.Path)
	}
}

func (c *Counts) countPath(p string) {
	if record.Lossy(p) {
		c.LossyPaths++
	}
}

// Summary is the provenance file written next to a corpus.
type Summary struct {
	// Repo is the short name stored in every record.
	Repo string `json:"repo"`
	// Source is the git directory the corpus was extracted from.
	Source string `json:"source"`
	// Rev is the revision asked for and Head the commit it resolved to.
	Rev  string `json:"rev"`
	Head string `json:"head"`
	// Limit is the value of --limit, or 0 for a full extraction. A limited
	// corpus holds only the oldest merges.
	Limit  int    `json:"limit"`
	Counts Counts `json:"counts"`
	// ExtractedAt is when the run that finished the corpus ended, in UTC.
	ExtractedAt string `json:"extracted_at"`
	// Command is the command line of that run.
	Command string `json:"command"`
	// Extractor is the commit of the Dibs repository the extractor was
	// built from, with "+modified" if its sources had uncommitted changes.
	Extractor string `json:"extractor"`
	// GitVersion matters because merge results can change between git
	// releases.
	GitVersion string `json:"git_version"`
	Workers    int    `json:"workers"`
	// WallSeconds is the duration of the run that finished the corpus.
	// ResumedRecords is how many records an earlier, interrupted run had
	// already written. When it is not 0, WallSeconds covers only the rest.
	WallSeconds    float64 `json:"wall_seconds"`
	ResumedRecords int     `json:"resumed_records"`
	// CorpusBytes and CorpusSHA256 identify the corpus file exactly.
	CorpusBytes  int64  `json:"corpus_bytes"`
	CorpusSHA256 string `json:"corpus_sha256"`
}

// write stores the summary atomically, so a reader never sees half a file.
func (s *Summary) write(path string) error {
	data, err := json.MarshalIndent(s, "", "  ")
	if err != nil {
		return err
	}
	tmp := filepath.Join(filepath.Dir(path), "."+filepath.Base(path)+".tmp")
	if err := os.WriteFile(tmp, append(data, '\n'), 0o644); err != nil {
		return err
	}
	return os.Rename(tmp, path)
}
