// Command corpus turns the merge history of a git repository into a merge
// corpus for "dibs replay", and checks such a corpus against git.
//
//	corpus extract --repo DIR --out DIR [--name NAME] [--rev REV] [--workers N]
//	corpus verify  --repo DIR --corpus FILE [--rev REV] [--sample N | --all]
//
// See experiments/replay/README.md for the method and the file format.
package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"os/signal"
	"path/filepath"
	"runtime/debug"
	"strings"
	"syscall"

	"github.com/KarthikSubramanian07/Dibs/experiments/replay/corpus/internal/extract"
	"github.com/KarthikSubramanian07/Dibs/experiments/replay/corpus/internal/verify"
)

const usage = `usage:
  corpus extract --repo DIR --out DIR [--name NAME] [--rev REV] [--workers N]
                 [--limit N] [--force] [--keep-work]
  corpus verify  --repo DIR --corpus FILE [--rev REV] [--sample N | --all]
                 [--workers N]

Run "corpus extract -h" or "corpus verify -h" for the flags.
`

func main() {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	os.Exit(run(ctx, os.Args, os.Stdout, os.Stderr))
}

// run is main without the process exit, so that tests can call it. The
// status is 0 for success, 1 for a failed run or a failed verification,
// 2 for a usage error and 130 for an interrupted extraction.
func run(ctx context.Context, args []string, stdout, stderr io.Writer) int {
	if len(args) < 2 {
		fmt.Fprint(stderr, usage)
		return 2
	}
	var err error
	switch args[1] {
	case "extract":
		err = runExtract(ctx, args, stdout, stderr)
	case "verify":
		err = runVerify(ctx, args, stdout, stderr)
	case "-h", "--help", "help":
		fmt.Fprint(stdout, usage)
		return 0
	default:
		fmt.Fprintf(stderr, "corpus: unknown command %q\n%s", args[1], usage)
		return 2
	}
	switch {
	case err == nil:
		return 0
	case errors.Is(err, flag.ErrHelp):
		return 0
	case errors.Is(err, errUsage):
		return 2
	case errors.Is(err, extract.ErrInterrupted):
		fmt.Fprintf(stderr, "corpus: %v\n", err)
		return 130
	case errors.Is(err, errMismatch):
		return 1
	default:
		fmt.Fprintf(stderr, "corpus: %v\n", err)
		return 1
	}
}

// revision is the commit of this repository the binary was built from. The
// Makefile sets it at link time and adds "+modified" when the extractor's
// sources had uncommitted changes.
var revision string

// extractorRevision returns revision, or what the Go toolchain recorded
// when the binary was built without the Makefile, or "unknown" (for example
// under "go test" and "go run").
func extractorRevision() string {
	if revision != "" {
		return revision
	}
	info, ok := debug.ReadBuildInfo()
	if !ok {
		return "unknown"
	}
	commit, modified := "", false
	for _, s := range info.Settings {
		switch s.Key {
		case "vcs.revision":
			commit = s.Value
		case "vcs.modified":
			modified = s.Value == "true"
		}
	}
	switch {
	case commit == "":
		return "unknown"
	case modified:
		return commit + "+modified"
	default:
		return commit
	}
}

var (
	errUsage    = errors.New("usage error")
	errMismatch = errors.New("the corpus does not match the repository")
)

func runExtract(ctx context.Context, args []string, stdout, stderr io.Writer) error {
	fs := flag.NewFlagSet("corpus extract", flag.ContinueOnError)
	fs.SetOutput(stderr)
	opt := extract.Options{Command: quote(args), Extractor: extractorRevision(), Progress: stderr}
	fs.StringVar(&opt.Repo, "repo", "", "git repository to read (bare or with a working tree)")
	fs.StringVar(&opt.Out, "out", "", "directory for merges.jsonl and summary.json")
	fs.StringVar(&opt.Name, "name", "", "short repository name stored in every record (default: from --repo)")
	fs.StringVar(&opt.Rev, "rev", "HEAD", "revision whose history is walked")
	fs.IntVar(&opt.Workers, "workers", 4, "merges processed at once")
	fs.IntVar(&opt.Limit, "limit", 0, "stop after this many two-parent merges, oldest first (0 = all)")
	fs.BoolVar(&opt.Force, "force", false, "discard an existing corpus in --out and extract again")
	fs.BoolVar(&opt.KeepWork, "keep-work", false, "keep the workspace so the trees named by auto_tree stay readable")
	if err := fs.Parse(args[2:]); err != nil {
		if errors.Is(err, flag.ErrHelp) {
			return err
		}
		return errUsage
	}
	if opt.Repo == "" || opt.Out == "" || fs.NArg() > 0 {
		fmt.Fprintln(stderr, "corpus extract: --repo and --out are required and take no further arguments")
		return errUsage
	}
	if opt.Name == "" {
		abs, err := filepath.Abs(opt.Repo)
		if err != nil {
			return err
		}
		opt.Name = strings.TrimSuffix(filepath.Base(abs), ".git")
	}
	summary, err := extract.Run(ctx, opt)
	if err != nil {
		return err
	}
	c := summary.Counts
	fmt.Fprintf(stdout, "%s at %s\n", summary.Repo, summary.Head)
	fmt.Fprintf(stdout, "  merge commits          %d\n", c.MergesTotal)
	fmt.Fprintf(stdout, "  octopus, skipped       %d\n", c.OctopusSkipped)
	fmt.Fprintf(stdout, "  records written        %d\n", c.Records)
	fmt.Fprintf(stdout, "  on the mainline        %d\n", c.Mainline)
	fmt.Fprintf(stdout, "  no merge base          %d\n", c.NoBase)
	fmt.Fprintf(stdout, "  several merge bases    %d\n", c.MultiBase)
	fmt.Fprintf(stdout, "  git merges cleanly     %d\n", c.GitClean)
	fmt.Fprintf(stdout, "  git reports conflicts  %d\n", c.GitConflicted)
	fmt.Fprintf(stdout, "  git cannot merge       %d\n", c.MergeTreeFailed)
	fmt.Fprintf(stdout, "  clean but hand-edited  %d\n", c.CleanHandEdited)
	fmt.Fprintf(stdout, "  with both-changed path %d\n", c.WithBothChanged)
	fmt.Fprintf(stdout, "  wall time              %.1f s\n", summary.WallSeconds)
	return nil
}

func runVerify(ctx context.Context, args []string, stdout, stderr io.Writer) error {
	fs := flag.NewFlagSet("corpus verify", flag.ContinueOnError)
	fs.SetOutput(stderr)
	var opt verify.Options
	fs.StringVar(&opt.Repo, "repo", "", "git repository the corpus was extracted from")
	fs.StringVar(&opt.Corpus, "corpus", "", "path of merges.jsonl")
	fs.StringVar(&opt.Rev, "rev", "HEAD", "revision that was extracted")
	fs.IntVar(&opt.Sample, "sample", 20, "records to check from each class of merges")
	fs.BoolVar(&opt.All, "all", false, "check every record")
	fs.IntVar(&opt.Workers, "workers", 4, "records checked at once")
	if err := fs.Parse(args[2:]); err != nil {
		if errors.Is(err, flag.ErrHelp) {
			return err
		}
		return errUsage
	}
	if opt.Repo == "" || opt.Corpus == "" || fs.NArg() > 0 {
		fmt.Fprintln(stderr, "corpus verify: --repo and --corpus are required and take no further arguments")
		return errUsage
	}
	report, err := verify.Run(ctx, opt)
	if err != nil {
		return err
	}
	fmt.Fprintf(stdout, "records in corpus: %d, two-parent merges in history: %d\n", report.Records, report.Expected)
	if report.Listing != "" {
		fmt.Fprintf(stdout, "listing: %s\n", report.Listing)
	} else {
		fmt.Fprintln(stdout, "listing: same commits in the same order")
	}
	for _, p := range report.Problems {
		fmt.Fprintf(stdout, "record %d, merge %s:\n", p.Index, p.Merge)
		for _, m := range p.Messages {
			fmt.Fprintf(stdout, "  %s\n", m)
		}
	}
	fmt.Fprintf(stdout, "checked %d records field by field: %d correct, %d wrong\n",
		report.Checked, report.Checked-len(report.Problems), len(report.Problems))
	if !report.OK() {
		return errMismatch
	}
	return nil
}

// quote renders a command line so that it can be pasted into a shell.
func quote(args []string) string {
	parts := make([]string, len(args))
	for i, a := range args {
		if a != "" && strings.IndexFunc(a, func(r rune) bool {
			return !strings.ContainsRune("abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-_=+./:,@%", r)
		}) < 0 {
			parts[i] = a
			continue
		}
		parts[i] = "'" + strings.ReplaceAll(a, "'", `'\''`) + "'"
	}
	return strings.Join(parts, " ")
}
