package house

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"time"

	"github.com/KarthikSubramanian07/Dibs/simon/events"
	"github.com/KarthikSubramanian07/Dibs/simon/internal/audit"
	"github.com/KarthikSubramanian07/Dibs/simon/stats"
)

// runID is what a directory under --runs must be named to be served.
var runID = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$`)

// Trace is the verdict of check-trace on a recorded run, computed when the
// house starts.
type Trace struct {
	OK bool `json:"ok"`
	// Violation is the first one, when the log breaks a property.
	Violation string `json:"violation,omitempty"`
	// ClaimsChecked and CheckChecked are false when the run gave up
	// claims or the check (an ablation or the plain Git arm), so those
	// properties were not asserted.
	ClaimsChecked bool `json:"claims_checked"`
	CheckChecked  bool `json:"check_checked"`
}

// Run is one recorded run.
type Run struct {
	ID string `json:"id"`
	// Meta is meta.json as written by the harness, or null.
	Meta   json.RawMessage `json:"meta"`
	Events int             `json:"events"`
	Bytes  int64           `json:"bytes"`
	// Arm is from run.start: "dibs" or "plain".
	Arm   string `json:"arm"`
	Trace Trace  `json:"trace"`
	// Stats is the same summary as GET /v1/stats, for the whole run.
	Stats stats.Summary `json:"-"`
	path  string
}

// LoadRuns reads every directory of dir that has an events.jsonl, checks
// its trace and summarizes it. Directories with other names or without
// events are skipped. A run whose trace breaks a property is still served,
// with the violation, so the page can say so.
func LoadRuns(dir string) ([]*Run, error) {
	if dir == "" {
		return nil, nil
	}
	entries, err := os.ReadDir(dir)
	if err != nil {
		return nil, err
	}
	var out []*Run
	for _, e := range entries {
		if !e.IsDir() || !runID.MatchString(e.Name()) {
			continue
		}
		path := filepath.Join(dir, e.Name(), "events.jsonl")
		info, err := os.Stat(path)
		if err != nil || !info.Mode().IsRegular() {
			continue
		}
		evs, err := readEvents(path)
		if err != nil {
			return nil, fmt.Errorf("run %s: %w", e.Name(), err)
		}
		r := &Run{ID: e.Name(), Events: len(evs), Bytes: info.Size(), path: path, Meta: json.RawMessage("null")}
		if meta, err := os.ReadFile(filepath.Join(dir, e.Name(), "meta.json")); err == nil && json.Valid(meta) {
			r.Meta = meta
		}
		if len(evs) > 0 {
			if d, ok := evs[0].Data.(map[string]any); ok {
				r.Arm, _ = d["arm"].(string)
			}
		}
		rep := audit.Check(evs, audit.Options{Slack: time.Second})
		r.Trace = Trace{OK: len(rep.Violations) == 0, ClaimsChecked: rep.ClaimsChecked, CheckChecked: rep.CheckChecked}
		if !r.Trace.OK {
			r.Trace.Violation = rep.Violations[0].String()
		}
		fold := stats.New()
		for _, ev := range evs {
			fold.Add(ev)
		}
		r.Stats = fold.Summary(time.Time{})
		out = append(out, r)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].ID < out[j].ID })
	return out, nil
}

func readEvents(path string) ([]events.Event, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	var out []events.Event
	for n, line := range splitLines(data) {
		var ev events.Event
		if err := json.Unmarshal(line, &ev); err != nil {
			return nil, fmt.Errorf("line %d: %w", n+1, err)
		}
		out = append(out, ev)
	}
	return out, nil
}

// splitLines returns the non-empty complete lines. A last line without a
// newline is a write that was cut short.
func splitLines(data []byte) [][]byte {
	var out [][]byte
	start := 0
	for i, b := range data {
		if b != '\n' {
			continue
		}
		line := data[start:i]
		start = i + 1
		if len(line) > 0 && line[len(line)-1] == '\r' {
			line = line[:len(line)-1]
		}
		if len(line) > 0 {
			out = append(out, line)
		}
	}
	return out
}
