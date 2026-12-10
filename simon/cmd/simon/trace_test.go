package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/KarthikSubramanian07/Dibs/simon/internal/testrig"
)

// trace writes event lines to a file. Each line is the type, the agent, the
// entities and the data; seq and ts are filled in.
func trace(t *testing.T, lines ...string) string {
	t.Helper()
	var buf bytes.Buffer
	for i, line := range lines {
		fmt.Fprintf(&buf, `{"seq":%d,"ts":"2026-12-10T08:00:%02d.000Z",%s}`+"\n", i+1, i, line)
	}
	path := filepath.Join(t.TempDir(), "events.jsonl")
	if err := os.WriteFile(path, buf.Bytes(), 0o644); err != nil {
		t.Fatal(err)
	}
	return path
}

const (
	startLine   = `"type":"run.start","data":{"arm":"dibs","trunk":"t0","lease_ms":120000}`
	joinAnn     = `"type":"agent.join","agent":"ann","data":{}`
	joinBob     = `"type":"agent.join","agent":"bob","data":{}`
	annGetsA    = `"type":"claim.granted","agent":"ann","entities":["a.go#fn:a"],"data":{}`
	bobGetsA    = `"type":"claim.granted","agent":"bob","entities":["a.go#fn:a"],"data":{}`
	annLandsA   = `"type":"land.landed","agent":"ann","entities":["a.go#fn:a"],"data":{"trunk_before":"t0","trunk_after":"t1","receipt":1}`
	bobLandsA   = `"type":"land.landed","agent":"bob","entities":["a.go#fn:a"],"data":{"trunk_before":"t0","trunk_after":"t1","receipt":1}`
	receiptPass = `"type":"receipt.issued","agent":"ann","data":{"seq":1,"agent":"ann","trunk_before":"t0","trunk_after":"t1","check":{"cmd":"make","passed":true},"entities":[{"id":"a.go#fn:a"}]}`
	receiptBob  = `"type":"receipt.issued","agent":"bob","data":{"seq":1,"agent":"bob","trunk_before":"t0","trunk_after":"t1","check":{"cmd":"make","passed":true},"entities":[{"id":"a.go#fn:a"}]}`
	receiptSkip = `"type":"receipt.issued","agent":"ann","data":{"seq":1,"agent":"ann","trunk_before":"t0","trunk_after":"t1","check":{"cmd":"","passed":false},"entities":[{"id":"a.go#fn:a"}]}`
)

func checkTraceOut(args ...string) (string, error) {
	var out bytes.Buffer
	err := dispatch(context.Background(), append([]string{"check-trace"}, args...), &out, &out)
	return out.String(), err
}

func TestCheckTraceCatchesEachProperty(t *testing.T) {
	for name, c := range map[string]struct {
		lines []string
		args  []string
		want  string // "" means clean
	}{
		"clean":                      {[]string{startLine, joinAnn, annGetsA, annLandsA, receiptPass}, nil, ""},
		"two holders":                {[]string{startLine, joinAnn, joinBob, annGetsA, bobGetsA}, nil, "exclusive (event 5)"},
		"landed without claims":      {[]string{startLine, joinAnn, joinBob, annGetsA, bobLandsA, receiptBob}, nil, "claimed (event 5)"},
		"unclaimed but no-claims":    {[]string{startLine, joinAnn, joinBob, annGetsA, bobLandsA, receiptBob}, []string{"--no-claims"}, ""},
		"recorded no-claims run":     {[]string{strings.Replace(startLine, `"lease_ms"`, `"claims_required":false,"lease_ms"`, 1), joinBob, bobLandsA, receiptBob}, nil, ""},
		"advance without the check":  {[]string{startLine, joinAnn, annGetsA, annLandsA, receiptSkip}, nil, "green (event 5)"},
		"recorded no-gate run":       {[]string{strings.Replace(startLine, `"lease_ms"`, `"check_required":false,"lease_ms"`, 1), joinAnn, annGetsA, annLandsA, receiptSkip}, nil, ""},
		"plain arm edits freely":     {[]string{`"type":"run.start","data":{"arm":"plain","trunk":"t0"}`, joinAnn, `"type":"edit","agent":"ann","entities":["a.go#fn:a"],"data":{}`}, nil, ""},
		"dibs arm edit without dibs": {[]string{startLine, joinAnn, `"type":"edit","agent":"ann","entities":["a.go#fn:a"],"data":{}`}, nil, "claimed (event 3)"},
		"no receipt at the end":      {[]string{startLine, joinAnn, annGetsA, annLandsA}, []string{"--complete", "--all"}, "green"},
		"trunk moved outside":        {[]string{startLine, joinAnn, annGetsA, strings.Replace(annLandsA, `"trunk_before":"t0"`, `"trunk_before":"tX"`, 1), receiptPass}, nil, "green (event 4)"},
	} {
		t.Run(name, func(t *testing.T) {
			out, err := checkTraceOut(append(c.args, trace(t, c.lines...))...)
			if c.want == "" {
				if err != nil || !strings.HasPrefix(out, "ok: ") {
					t.Fatalf("clean log rejected: %v\n%s", err, out)
				}
				return
			}
			if !errors.Is(err, errViolation) || !strings.Contains(out, "violation: "+c.want) {
				t.Fatalf("got %v\n%s\nwant a violation %q", err, out, c.want)
			}
		})
	}
}

// A log written by the real coordinator passes, and --stats prints the
// summary.
func TestCheckTraceOnARealLog(t *testing.T) {
	r := testrig.New(t, nil, nil)
	for _, name := range []string{"ann", "bob"} {
		if _, err := r.Coord.Join(name, "m"); err != nil {
			t.Fatal(err)
		}
	}
	if res, err := r.Coord.Claim(context.Background(), "ann", []string{testrig.Alpha}, "x", false, 0); err != nil || res.Entities == nil {
		t.Fatalf("claim: %+v %v", res, err)
	}
	if _, err := r.Coord.Claim(context.Background(), "bob", []string{testrig.Alpha}, "y", false, 0); err != nil {
		t.Fatal(err)
	}
	wt := r.Repo.Worktree("ann")
	wt.Edit("lib.toy", "return 1", "return 100")
	if _, err := r.Coord.Land(context.Background(), "ann", wt.Commit("Change alpha"), false); err != nil {
		t.Fatal(err)
	}
	recs, err := r.Log.Since(0, math.MaxInt)
	if err != nil {
		t.Fatal(err)
	}
	var buf bytes.Buffer
	for _, rec := range recs {
		buf.Write(rec.JSON)
		buf.WriteByte('\n')
	}
	path := filepath.Join(t.TempDir(), "events.jsonl")
	if err := os.WriteFile(path, buf.Bytes(), 0o644); err != nil {
		t.Fatal(err)
	}
	out, err := checkTraceOut("--stats", path)
	if err != nil || !strings.HasPrefix(out, "ok: ") || !strings.Contains(out, "1 landed") {
		t.Fatalf("%v\n%s", err, out)
	}
	var sum map[string]any
	if err := json.Unmarshal([]byte(out[strings.Index(out, "{"):]), &sum); err != nil || sum["landed"] != float64(1) {
		t.Fatalf("stats: %v %v", sum, err)
	}
	if _, err := checkTraceOut(filepath.Join(t.TempDir(), "missing.jsonl")); err == nil {
		t.Fatal("a missing file passed")
	}
}
