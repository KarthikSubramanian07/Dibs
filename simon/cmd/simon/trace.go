package main

import (
	"bufio"
	"bytes"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"time"

	"github.com/KarthikSubramanian07/Dibs/simon/events"
	"github.com/KarthikSubramanian07/Dibs/simon/internal/audit"
	"github.com/KarthikSubramanian07/Dibs/simon/stats"
)

// errViolation is returned by check-trace when the log breaks a property.
// The violation itself has been printed.
var errViolation = errors.New("the event log breaks a safety property")

// checkTrace is `simon check-trace`: it replays a recorded event log and
// asserts that no two agents held the same entity at once (Exclusive), that
// every landed change was covered by the lander's claims (Claimed, unless
// the run or the flag says claims were not required), and that every trunk
// advance has a receipt whose check passed (Green, unless the check was
// switched off). It stops at the first violation and fails.
func checkTrace(args []string, out io.Writer) error {
	fs := flag.NewFlagSet("simon check-trace", flag.ContinueOnError)
	fs.SetOutput(out)
	noClaims := fs.Bool("no-claims", false, "do not require that landed changes were claimed")
	noCheck := fs.Bool("no-gate", false, "do not require that landed changes passed the check")
	complete := fs.Bool("complete", false, "the log is a whole run that ended after every lease ran out: also require that nothing is still held or queued")
	slack := fs.Duration("slack", time.Second, "how far an event's time may lag the decision it records")
	all := fs.Bool("all", false, "print every violation, not just the first")
	withStats := fs.Bool("stats", false, "print the run statistics (blocked time, queue wait, check time) as JSON when the log is clean")
	fs.Usage = func() {
		fmt.Fprintf(out, "usage: simon check-trace [flags] EVENTS.jsonl\n\n")
		fs.PrintDefaults()
	}
	if err := fs.Parse(args); err != nil {
		return err
	}
	if fs.NArg() != 1 {
		fs.Usage()
		return errors.New("name one events.jsonl file")
	}
	evs, err := readEvents(fs.Arg(0))
	if err != nil {
		return err
	}
	if len(evs) == 0 {
		return fmt.Errorf("%s has no events", fs.Arg(0))
	}
	report := audit.Check(evs, audit.Options{Complete: *complete, Slack: *slack, NoClaims: *noClaims, NoCheck: *noCheck})
	if n := len(report.Violations); n > 0 {
		shown := report.Violations[:1]
		if *all {
			shown = report.Violations
		}
		for _, v := range shown {
			fmt.Fprintf(out, "violation: %s\n", v)
		}
		if !*all && n > 1 {
			fmt.Fprintf(out, "(%d more, run with --all to see them)\n", n-1)
		}
		return errViolation
	}

	checked := "exclusive"
	if report.ClaimsChecked {
		checked += ", claimed"
	} else {
		checked += ", claimed (skipped: claims were not required)"
	}
	if report.CheckChecked {
		checked += ", green"
	} else {
		checked += ", green (only trunk continuity: the check was switched off)"
	}
	if *complete {
		checked += ", live"
	}
	fmt.Fprintf(out, "ok: %d events, %d runs, %d landed, %d rejected; checked %s\n",
		len(evs), report.Runs, report.Types[events.LandLanded], report.Types[events.LandRejected], checked)
	if *withStats {
		fold := stats.New()
		for _, ev := range evs {
			fold.Add(ev)
		}
		enc := json.NewEncoder(out)
		enc.SetIndent("", "  ")
		return enc.Encode(fold.Summary(time.Time{}))
	}
	return nil
}

// readEvents decodes an events.jsonl file. A last line without a newline is
// a write that was cut short and is ignored, as the server does.
func readEvents(path string) ([]events.Event, error) {
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	var out []events.Event
	br := bufio.NewReader(f)
	for n := 1; ; n++ {
		line, err := br.ReadBytes('\n')
		if err == io.EOF {
			return out, nil
		}
		if err != nil {
			return nil, err
		}
		line = bytes.TrimSpace(line)
		if len(line) == 0 {
			continue
		}
		var ev events.Event
		if err := json.Unmarshal(line, &ev); err != nil {
			return nil, fmt.Errorf("%s line %d: %w", path, n, err)
		}
		out = append(out, ev)
	}
}
