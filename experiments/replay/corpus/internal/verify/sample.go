package verify

import (
	"encoding/json"
	"sort"
)

// Header is the part of a record that decides which class of merge it is.
// Decoding only this keeps the first pass over a large corpus cheap.
type Header struct {
	Merge    string `json:"merge"`
	Bases    int    `json:"bases"`
	Mainline bool   `json:"mainline"`
	Git      struct {
		Clean       bool   `json:"clean"`
		MatchesAuto bool   `json:"matches_auto"`
		Error       string `json:"error"`
		// Attributes is kept undecoded: only its presence matters here.
		Attributes json.RawMessage `json:"attributes"`
	} `json:"git"`
}

// classes are the kinds of merge a sample must cover. Conflicted and
// hand-edited merges are rare, so sampling the whole corpus evenly would
// mostly miss the records where a mistake is most likely.
var classes = []func(Header) bool{
	func(Header) bool { return true },
	func(h Header) bool { return h.Git.Error == "" && !h.Git.Clean },
	func(h Header) bool { return h.Git.Clean && !h.Git.MatchesAuto },
	func(h Header) bool { return h.Bases > 1 },
	func(h Header) bool { return h.Bases == 0 },
	func(h Header) bool { return !h.Mainline },
	func(h Header) bool { return h.Git.Error != "" },
	func(h Header) bool { return len(h.Git.Attributes) > 0 },
}

// Pick chooses up to n records from each class, spread evenly over the
// history from the oldest to the newest member of the class. It returns
// record indexes in increasing order without duplicates. The choice depends
// only on the corpus, so two runs check the same records.
func Pick(headers []Header, n int) []int {
	chosen := make(map[int]bool)
	for _, in := range classes {
		var members []int
		for i, h := range headers {
			if in(h) {
				members = append(members, i)
			}
		}
		for _, k := range spread(len(members), n) {
			chosen[members[k]] = true
		}
	}
	out := make([]int, 0, len(chosen))
	for i := range chosen {
		out = append(out, i)
	}
	sort.Ints(out)
	return out
}

// spread returns up to n positions in [0, size), evenly spaced and always
// including the first and the last.
func spread(size, n int) []int {
	if n <= 0 || size <= 0 {
		return nil
	}
	if n >= size {
		out := make([]int, size)
		for i := range out {
			out[i] = i
		}
		return out
	}
	if n == 1 {
		return []int{0}
	}
	out := make([]int, n)
	for k := range out {
		out[k] = k * (size - 1) / (n - 1)
	}
	return out
}
