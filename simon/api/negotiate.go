package api

import (
	"math"
	"strconv"
	"strings"
)

// Content negotiation for the pages of the web app. Every page is built
// twice, as HTML for browsers and as Markdown for agents (the build writes
// map/index.html and map.md, and so on), and the same address answers with
// whichever the request's Accept header prefers. The rules follow
// https://acceptmarkdown.com/guides/accept-parsing:
//
//  1. Each type the server can produce is scored by the most specific
//     Accept entry that matches it (text/markdown beats text/* beats */*),
//     and its score is that entry's q.
//  2. The highest score wins. A tie goes to the more specific match, then
//     to the entry listed first, then to the server's own order, so
//     "text/markdown, text/html, */*" gets Markdown and "*/*" gets HTML.
//  3. q=0 means "not this", never a weak yes.
//  4. A missing or empty header is no constraint. A header that only
//     rejects types allows everything it does not name. When every type
//     is ruled out the answer is "", which the caller turns into a 406.
//
// web/scripts/negotiate.ts is the same algorithm for the Node servers, and
// both are tested against the same vectors.

// Media types a page is available in, in the server's order of preference.
// text/plain is the Markdown again under a type plain HTTP clients ask for.
const (
	typeHTML     = "text/html"
	typeMarkdown = "text/markdown"
	typePlain    = "text/plain"
)

var pageOffers = []string{typeHTML, typeMarkdown, typePlain}

type mediaRange struct {
	typ, sub string
	q        float64
}

// parseAccept splits an Accept header into its media ranges, in header
// order. Entries that are not a media range, or whose q is not a number
// from 0 to 1, are skipped.
func parseAccept(header string) []mediaRange {
	var out []mediaRange
	for _, entry := range strings.Split(header, ",") {
		fields := strings.Split(entry, ";")
		typ, sub, ok := strings.Cut(strings.ToLower(strings.TrimSpace(fields[0])), "/")
		typ, sub = strings.TrimSpace(typ), strings.TrimSpace(sub)
		if !ok || typ == "" || sub == "" || (typ == "*" && sub != "*") {
			continue
		}
		q, valid := 1.0, true
		for _, param := range fields[1:] {
			key, value, _ := strings.Cut(param, "=")
			if !strings.EqualFold(strings.TrimSpace(key), "q") {
				continue
			}
			f, err := strconv.ParseFloat(strings.TrimSpace(value), 64)
			if err != nil || math.IsNaN(f) || f < 0 || f > 1 {
				valid = false
			}
			q = f
			break
		}
		if valid {
			out = append(out, mediaRange{typ: typ, sub: sub, q: q})
		}
	}
	return out
}

// bestMatch is the index of the most specific range that matches offer and
// how specific it is (2 exact, 1 type/*, 0 */*), or -1, -1 when none does.
// Between equally specific ranges the first listed counts.
func bestMatch(ranges []mediaRange, offer string) (index, specificity int) {
	typ, sub, _ := strings.Cut(offer, "/")
	index, specificity = -1, -1
	for i, r := range ranges {
		s := -1
		switch {
		case r.typ == typ && r.sub == sub:
			s = 2
		case r.typ == typ && r.sub == "*":
			s = 1
		case r.typ == "*" && r.sub == "*":
			s = 0
		}
		if s > specificity {
			index, specificity = i, s
		}
	}
	return index, specificity
}

// negotiate picks the offer to serve for the values of an Accept header,
// or "" when the header rules out every offer. offers are in the server's
// order of preference.
func negotiate(accept []string, offers []string) string {
	if len(offers) == 0 {
		return ""
	}
	ranges := parseAccept(strings.Join(accept, ","))
	if len(ranges) == 0 {
		return offers[0]
	}
	positive := false
	for _, r := range ranges {
		if r.q > 0 {
			positive = true
			break
		}
	}
	if !positive {
		// Only refusals: anything not refused is fine.
		for _, offer := range offers {
			if i, _ := bestMatch(ranges, offer); i < 0 {
				return offer
			}
		}
		return ""
	}
	best, bestQ, bestSpec, bestIndex := "", 0.0, -1, 0
	for _, offer := range offers {
		i, spec := bestMatch(ranges, offer)
		if i < 0 || ranges[i].q <= 0 {
			continue
		}
		q := ranges[i].q
		if best == "" || q > bestQ || (q == bestQ && (spec > bestSpec || (spec == bestSpec && i < bestIndex))) {
			best, bestQ, bestSpec, bestIndex = offer, q, spec, i
		}
	}
	return best
}
