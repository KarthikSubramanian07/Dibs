// Command simon is the Dibs coordinator: it keeps the claim table, runs
// the gate, signs receipts and serves the HTTP API for one repository.
package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"strings"
	"syscall"
	"time"

	"github.com/KarthikSubramanian07/Dibs/simon/api"
	"github.com/KarthikSubramanian07/Dibs/simon/coord"
	"github.com/KarthikSubramanian07/Dibs/simon/core"
	"github.com/KarthikSubramanian07/Dibs/simon/events"
	"github.com/KarthikSubramanian07/Dibs/simon/gate"
	"github.com/KarthikSubramanian07/Dibs/simon/gitx"
	"github.com/KarthikSubramanian07/Dibs/simon/mcpapi"
	"github.com/KarthikSubramanian07/Dibs/simon/receipt"
)

// seedVariable names the environment variable that supplies the signing
// seed, for deployments that keep secrets out of the file system.
const seedVariable = "SIMON_SIGNING_SEED"

// Files in the data directory. The key file ends in .key so that common
// ignore rules cover it if the directory ever ends up inside a work tree.
const (
	eventsFile   = "events.jsonl"
	receiptsFile = "receipts.jsonl"
	keyFile      = "signing.key"
	scratchDir   = "scratch"
)

// eventRing is how many events stay in memory for stream readers. Older
// ones are read back from the file.
const eventRing = 4096

func main() {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	// After the first signal the default behavior comes back, so a second
	// one ends the process without waiting for a landing to finish.
	go func() {
		<-ctx.Done()
		stop()
	}()
	if err := dispatch(ctx, os.Args[1:], os.Stdout, os.Stderr); err != nil {
		switch {
		case errors.Is(err, flag.ErrHelp):
			os.Exit(2)
		case errors.Is(err, errViolation):
		default:
			fmt.Fprintln(os.Stderr, "simon:", err)
		}
		os.Exit(1)
	}
}

// dispatch runs a subcommand, or the coordinator when the first argument
// is a flag.
func dispatch(ctx context.Context, args []string, stdout, stderr io.Writer) error {
	if len(args) > 0 {
		switch args[0] {
		case "check-trace":
			return checkTrace(args[1:], stdout)
		case "house":
			return runHouse(ctx, args[1:], stderr, nil)
		case "version", "--version":
			fmt.Fprintf(stdout, "simon %s %s\n", version, buildCommit())
			return nil
		}
	}
	return run(ctx, args, stderr, nil)
}

// settings is the command line.
type settings struct {
	repo         string
	trunk        string
	check        string
	checkTimeout time.Duration
	lease        time.Duration
	listen       string
	data         string
	static       string
	dibs         string
	mergeDriver  string
	keepScratch  bool
	sweepEvery   time.Duration
	noClaims     bool
	noGate       bool
	logFormat    string
	logLevel     string
	budget       uint64
}

func parse(args []string, out io.Writer) (settings, error) {
	var s settings
	fs := flag.NewFlagSet("simon", flag.ContinueOnError)
	fs.SetOutput(out)
	fs.StringVar(&s.repo, "repo", ".", "the Git repository to coordinate")
	fs.StringVar(&s.trunk, "trunk", "main", "the branch that commits land on")
	fs.StringVar(&s.check, "check", "", "shell command that must pass on the merged tree before a commit lands (required)")
	fs.DurationVar(&s.checkTimeout, "check-timeout", 10*time.Minute, "how long the check may run")
	fs.DurationVar(&s.lease, "lease", 120*time.Second, "how long a claim lasts without activity from its holder")
	fs.StringVar(&s.listen, "listen", "127.0.0.1:8080", "address to serve the API on (use :8080 to accept other hosts)")
	fs.StringVar(&s.data, "data", "", "directory for the event log, the ledger and the signing key (default: dibs/ in the Git directory)")
	fs.StringVar(&s.static, "static", "", "directory with the built web app to serve at /")
	fs.StringVar(&s.dibs, "dibs", "", "path of the dibs binary (default: $DIBS_BIN, then dibs on PATH)")
	fs.StringVar(&s.mergeDriver, "merge-driver", "dibs", `how the gate merges files: "dibs" for the entity merge, "git" for Git's line merge, or a merge driver command with %O %A %B %P`)
	fs.BoolVar(&s.keepScratch, "keep-scratch", false, "reuse one scratch worktree for every landing, so an incremental build stays warm")
	fs.StringVar(&s.logFormat, "log-format", "text", `log format: "text" or "json"`)
	fs.StringVar(&s.logLevel, "log-level", "info", `least important log level to print: "debug" (every request), "info" (every change), "warn" or "error"`)
	fs.Uint64Var(&s.budget, "budget-micro-usd", 0, "run budget in millionths of a dollar, from the agents' cost reports; once spent, claims are refused (0: no budget)")
	fs.BoolVar(&s.noClaims, "no-claims", false, "ablation: the gate lands commits without requiring claims on what they change")
	fs.BoolVar(&s.noGate, "no-gate", false, "ablation: claims are enforced but commits land without the check")
	fs.DurationVar(&s.sweepEvery, "sweep-every", time.Second, "how often to expire leases in the background (0: only when a request arrives, which is always done anyway)")
	fs.Usage = func() {
		fmt.Fprintf(out, "usage: simon --check COMMAND [flags]\n       simon check-trace [flags] EVENTS.jsonl\n       simon house --port PORT --web DIR --runs DIR [flags]\n       simon version\n\n")
		fs.PrintDefaults()
		fmt.Fprintf(out, "\nSet %s to 64 hex digits or base64 to supply the signing seed.\nWithout it, a key is created in the data directory on first start.\n", seedVariable)
	}
	if err := fs.Parse(args); err != nil {
		return s, err
	}
	if fs.NArg() > 0 {
		return s, fmt.Errorf("unexpected argument %q", fs.Arg(0))
	}
	if s.check == "" && !s.noGate {
		return s, errors.New(`--check is required: nothing lands without a check (use --check true to accept everything)`)
	}
	if s.lease < time.Second {
		return s, errors.New("--lease must be at least one second")
	}
	return s, nil
}

// run is the whole program. It returns when ctx is done and the server has
// shut down. ready, when not nil, is called with the address once the
// server accepts connections.
func run(ctx context.Context, args []string, logOut io.Writer, ready func(addr net.Addr)) error {
	s, err := parse(args, logOut)
	if err != nil {
		return err
	}
	logger, err := newLogger(logOut, s.logFormat, s.logLevel)
	if err != nil {
		return err
	}

	signer, err := seedFromEnvironment()
	if err != nil {
		return err
	}

	repo, err := filepath.Abs(s.repo)
	if err != nil {
		return err
	}
	git := gitx.Repo{Dir: repo}
	common, err := git.Run(ctx, "rev-parse", "--path-format=absolute", "--git-common-dir")
	if err != nil {
		return fmt.Errorf("%s is not a Git repository: %w", repo, err)
	}
	if s.data == "" {
		s.data = filepath.Join(common, "dibs")
	}
	if s.data, err = filepath.Abs(s.data); err != nil {
		return err
	}
	// The data directory holds the signing key. Nobody else needs it.
	if err := os.MkdirAll(s.data, 0o700); err != nil {
		return err
	}

	bin := s.dibs
	if bin == "" {
		if bin, err = core.FindBin(); err != nil {
			return err
		}
	}
	if bin, err = filepath.Abs(bin); err != nil {
		return err
	}
	driver, err := mergeDriver(s.mergeDriver, bin)
	if err != nil {
		return err
	}

	if signer == nil {
		if signer, err = receipt.LoadOrCreateKey(filepath.Join(s.data, keyFile)); err != nil {
			return err
		}
	}
	ledger, err := receipt.OpenLedger(filepath.Join(s.data, receiptsFile), signer)
	if err != nil {
		return fmt.Errorf("ledger: %w", err)
	}
	defer ledger.Close()
	log, err := events.Open(filepath.Join(s.data, eventsFile), eventRing, time.Now)
	if err != nil {
		return fmt.Errorf("event log: %w", err)
	}
	defer log.Close()

	c, err := coord.New(ctx, coord.Options{
		Pass: gate.Config{
			Repo: repo, Trunk: s.trunk, Check: s.check, CheckTimeout: s.checkTimeout,
			Scratch: filepath.Join(s.data, scratchDir), MergeDriver: driver, KeepScratch: s.keepScratch,
			SkipClaims: s.noClaims, SkipCheck: s.noGate,
		},
		Lease:          s.lease,
		BudgetMicroUSD: s.budget,
		Core:           &core.Exec{Bin: bin, Repo: repo},
		Ledger:         ledger,
		Events:         log,
	})
	if err != nil {
		return err
	}
	defer c.Close()
	warnAboutTheRepository(ctx, logger, git, s.trunk, c, ledger)

	listener, err := net.Listen("tcp", s.listen)
	if err != nil {
		return err
	}
	handler := api.New(c, api.Options{
		Events: log, Static: s.static, Logger: logger,
		Version: version, Commit: buildCommit(), Mode: "standard",
		MCP: mcpapi.Handler(c, version),
	})
	server := &http.Server{
		Handler: api.Logged(handler, logger),
		// No write timeout: event streams stay open and a landing takes
		// as long as the check does.
		ReadHeaderTimeout: 10 * time.Second,
		IdleTimeout:       2 * time.Minute,
	}

	sweeping, stopSweeping := context.WithCancel(context.Background())
	defer stopSweeping()
	if s.sweepEvery > 0 {
		go c.Run(sweeping, s.sweepEvery)
	}

	logger.Info("simon is serving",
		"version", version, "commit", buildCommit(), "ablation", c.Config().Ablation,
		"address", listener.Addr().String(), "repo", repo, "trunk", s.trunk,
		"data", s.data, "key_id", signer.KeyID(), "merge", s.mergeDriver, "lease", s.lease.String())
	if ready != nil {
		ready(listener.Addr())
	}

	served := make(chan error, 1)
	go func() { served <- server.Serve(listener) }()
	select {
	case err := <-served:
		return err
	case <-ctx.Done():
	}

	// Streams and long polls end now. Requests that are doing work, which
	// means landings, run to their end: a landing that is cut off between
	// moving the trunk and writing its receipt would leave a commit on the
	// trunk that the ledger does not account for.
	logger.Info("simon is shutting down, waiting for landings in progress")
	handler.Close()
	if err := server.Shutdown(context.Background()); err != nil {
		return err
	}
	if err := log.Err(); err != nil {
		return fmt.Errorf("event log: %w", err)
	}
	logger.Info("simon stopped")
	return nil
}

// seedFromEnvironment returns the signer for the seed in the environment,
// or nil when there is none. The variable is removed from the process
// environment right away, so the check command and Git never inherit it.
func seedFromEnvironment() (*receipt.Signer, error) {
	text, ok := os.LookupEnv(seedVariable)
	if !ok {
		return nil, nil
	}
	if err := os.Unsetenv(seedVariable); err != nil {
		return nil, err
	}
	seed, err := receipt.ParseSeed(text)
	if err != nil {
		return nil, fmt.Errorf("%s: %w", seedVariable, err)
	}
	return receipt.NewSigner(seed)
}

// mergeDriver turns the --merge-driver flag into the command Git runs, or
// the empty string for Git's own merge.
func mergeDriver(choice, bin string) (string, error) {
	switch choice {
	case "git":
		return "", nil
	case "dibs":
		return shellQuote(bin) + " merge-driver %O %A %B %P", nil
	}
	if !strings.Contains(choice, "%A") {
		return "", errors.New(`--merge-driver must be "dibs", "git" or a command that names %A, the file it writes the result to`)
	}
	return choice, nil
}

// shellQuote quotes a path for the shell that Git runs merge drivers with.
func shellQuote(s string) string {
	return "'" + strings.ReplaceAll(s, "'", `'\''`) + "'"
}

// warnAboutTheRepository logs two conditions that are not errors but that
// an operator should know about.
func warnAboutTheRepository(ctx context.Context, logger *slog.Logger, git gitx.Repo, trunk string, c *coord.Coordinator, ledger *receipt.Ledger) {
	// The gate moves the trunk with update-ref. A work tree that has the
	// trunk checked out is not touched by that and falls behind.
	if out, err := git.Run(ctx, "worktree", "list", "--porcelain"); err == nil {
		dir := ""
		for _, line := range strings.Split(out, "\n") {
			if rest, ok := strings.CutPrefix(line, "worktree "); ok {
				dir = rest
			}
			if line == "branch refs/heads/"+trunk {
				logger.Warn("the trunk branch is checked out, and that work tree will fall behind as commits land",
					"worktree", dir, "advice", "check out another branch or a detached HEAD there, or use a bare repository")
			}
		}
	}
	// Every receipt says where it left the trunk. If the trunk is somewhere
	// else, something moved it without going through the gate.
	if last, ok := ledger.Last(); ok {
		if now := c.Health().Trunk; now != last.TrunkAfter {
			logger.Warn("the trunk is not where the last receipt left it, so commits reached it outside the gate",
				"trunk", now, "last_receipt", last.Seq, "receipt_trunk_after", last.TrunkAfter)
		}
	}
}
