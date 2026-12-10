package main

import (
	"context"
	"crypto/rand"
	"errors"
	"flag"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"sync"
	"time"

	"github.com/KarthikSubramanian07/Dibs/simon/api"
	"github.com/KarthikSubramanian07/Dibs/simon/coord"
	"github.com/KarthikSubramanian07/Dibs/simon/core"
	"github.com/KarthikSubramanian07/Dibs/simon/events"
	"github.com/KarthikSubramanian07/Dibs/simon/gate"
	"github.com/KarthikSubramanian07/Dibs/simon/house"
	"github.com/KarthikSubramanian07/Dibs/simon/receipt"
)

// houseCheck is the gate's check in the sandbox: the dibs index of the
// merged tree must parse every file without an error node. It reads the
// code and never runs it. The binary comes from $DIBS_BIN, so the check as
// published in events and /v1/healthz names no path of the host.
const houseCheck = `out=$("$DIBS_BIN" index --json) && ! printf '%s' "$out" | grep -Eq '"(error_nodes|structural_errors)":[1-9]'`

// runHouse is `simon house`: the public demo. It makes a fresh sandbox
// repository in a temporary directory, starts scripted house bots on it,
// serves the web app and the recorded runs, and lets visitors join. All of
// it is deleted when the process stops.
func runHouse(ctx context.Context, args []string, logOut io.Writer, ready func(net.Addr)) error {
	fs := flag.NewFlagSet("simon house", flag.ContinueOnError)
	fs.SetOutput(logOut)
	port := fs.String("port", "", "port to listen on, on every interface (the PORT a host gives)")
	listen := fs.String("listen", "127.0.0.1:8080", "address to listen on when --port is not given")
	web := fs.String("web", "", "directory with the built web app (its routes get index.html, other unknown paths 404.html)")
	runsDir := fs.String("runs", "", "directory of recorded runs, one subdirectory with events.jsonl and meta.json each")
	dibs := fs.String("dibs", "", "path of the dibs binary (default: $DIBS_BIN, then dibs on PATH)")
	bots := fs.Int("bots", 3, fmt.Sprintf("number of scripted house bots, at most %d", len(house.BotNames)))
	lease := fs.Duration("lease", 60*time.Second, "claim lease in the sandbox")
	seed := fs.Uint64("seed", 0, "seed for the bots' choices (0: from the clock)")
	rate := fs.Float64("rate", house.DefaultLimits.RequestsPerSecond, "API requests per second per client address (0: no limit)")
	burst := fs.Int("burst", house.DefaultLimits.Burst, "burst of API requests per client address")
	maxVisitors := fs.Int("max-visitors", house.DefaultLimits.MaxVisitors, "visitors joined at once")
	idle := fs.Duration("visitor-idle", house.DefaultLimits.VisitorIdle, "remove a visitor after this long without a request")
	trustProxy := fs.Bool("trust-proxy", true, "take the client address from the last X-Forwarded-For entry")
	logFormat := fs.String("log-format", "json", `log format: "text" or "json"`)
	logLevel := fs.String("log-level", "info", "least important log level to print")
	fs.Usage = func() {
		fmt.Fprintf(logOut, "usage: simon house --port PORT --web DIR --runs DIR [flags]\n\n")
		fs.PrintDefaults()
	}
	if err := fs.Parse(args); err != nil {
		return err
	}
	if fs.NArg() > 0 {
		return fmt.Errorf("unexpected argument %q", fs.Arg(0))
	}
	if *bots < 0 || *bots > len(house.BotNames) {
		return fmt.Errorf("--bots must be between 0 and %d", len(house.BotNames))
	}
	if *lease < time.Second {
		return errors.New("--lease must be at least one second")
	}
	if *port != "" {
		*listen = ":" + *port
	}
	logger, err := newLogger(logOut, *logFormat, *logLevel)
	if err != nil {
		return err
	}
	bin := *dibs
	if bin == "" {
		if bin, err = core.FindBin(); err != nil {
			return err
		}
	}
	if bin, err = filepath.Abs(bin); err != nil {
		return err
	}
	if err := os.Setenv("DIBS_BIN", bin); err != nil {
		return err
	}
	runs, err := house.LoadRuns(*runsDir)
	if err != nil {
		return fmt.Errorf("recorded runs: %w", err)
	}

	// Everything the house writes lives here and is gone on restart.
	tmp, err := os.MkdirTemp("", "simon-house-")
	if err != nil {
		return err
	}
	defer os.RemoveAll(tmp)
	repo, err := house.NewSandbox(ctx, filepath.Join(tmp, "sandbox"))
	if err != nil {
		return err
	}
	signer, err := seedFromEnvironment()
	if err != nil {
		return err
	}
	if signer == nil {
		// A fresh key per start: receipts verify against /v1/pubkey for
		// as long as the house runs, which is as long as they exist.
		raw := make([]byte, 32)
		if _, err := rand.Read(raw); err != nil {
			return err
		}
		if signer, err = receipt.NewSigner(raw); err != nil {
			return err
		}
	}
	data := filepath.Join(tmp, "data")
	if err := os.MkdirAll(data, 0o700); err != nil {
		return err
	}
	ledger, err := receipt.OpenLedger(filepath.Join(data, receiptsFile), signer)
	if err != nil {
		return err
	}
	defer ledger.Close()
	log, err := events.Open(filepath.Join(data, eventsFile), eventRing, time.Now)
	if err != nil {
		return err
	}
	defer log.Close()

	c, err := coord.New(ctx, coord.Options{
		Pass: gate.Config{
			Repo: repo.Dir, Trunk: "main", Check: houseCheck, CheckTimeout: time.Minute,
			Scratch: filepath.Join(data, scratchDir), MergeDriver: shellQuote(bin) + " merge-driver %O %A %B %P",
		},
		Lease: *lease, Core: &core.Exec{Bin: bin, Repo: repo.Dir}, Ledger: ledger, Events: log,
	})
	if err != nil {
		return err
	}
	defer c.Close()

	botCtx, stopBots := context.WithCancel(context.Background())
	defer stopBots()
	bench := house.NewBench(repo, filepath.Join(tmp, "bench"))
	if *seed == 0 {
		*seed = uint64(time.Now().UnixNano())
	}
	var names []string
	var running sync.WaitGroup
	// The bots stop before the sandbox is deleted, a landing in progress
	// included.
	defer running.Wait()
	for i := range *bots {
		bot, err := house.NewBot(c, bench, house.BotNames[i], *seed+uint64(i))
		if err != nil {
			return err
		}
		names = append(names, bot.Name)
		running.Go(func() { bot.Run(botCtx) })
	}

	limits := house.DefaultLimits
	limits.RequestsPerSecond, limits.Burst, limits.MaxVisitors = *rate, *burst, *maxVisitors
	limits.VisitorIdle, limits.TrustProxy = *idle, *trustProxy
	server := api.New(c, api.Options{
		Events: log, Static: *web, Logger: logger,
		Version: version, Commit: buildCommit(), Mode: "house",
	})
	h := house.New(c, server, bench, runs, names, limits, logger)
	go c.Run(botCtx, time.Second)
	go h.Reap(botCtx, 30*time.Second)

	listener, err := net.Listen("tcp", *listen)
	if err != nil {
		return err
	}
	httpServer := &http.Server{Handler: api.Logged(h, logger), ReadHeaderTimeout: 10 * time.Second, IdleTimeout: 2 * time.Minute}
	traced := 0
	for _, r := range runs {
		if r.Trace.OK {
			traced++
		}
	}
	logger.Info("simon house is serving",
		"version", version, "commit", buildCommit(), "address", listener.Addr().String(),
		"web", *web, "runs", len(runs), "runs_with_clean_trace", traced, "bots", len(names), "lease", lease.String())
	for _, r := range runs {
		if !r.Trace.OK {
			logger.Warn("a recorded run breaks a safety property", "run", r.ID, "violation", r.Trace.Violation)
		}
	}
	if ready != nil {
		ready(listener.Addr())
	}
	served := make(chan error, 1)
	go func() { served <- httpServer.Serve(listener) }()
	select {
	case err := <-served:
		return err
	case <-ctx.Done():
	}
	logger.Info("simon house is shutting down")
	stopBots()
	server.Close()
	if err := httpServer.Shutdown(context.Background()); err != nil {
		return err
	}
	logger.Info("simon house stopped, the sandbox is deleted")
	return nil
}
