package main

import (
	"bytes"
	"context"
	"encoding/hex"
	"encoding/json"
	"io"
	"net"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/modelcontextprotocol/go-sdk/mcp"

	"github.com/KarthikSubramanian07/Dibs/simon/internal/testrepo"
	"github.com/KarthikSubramanian07/Dibs/simon/internal/testrig"
	"github.com/KarthikSubramanian07/Dibs/simon/receipt"
)

// stubDibs stands in for the dibs binary. It knows no language: the index
// is empty and the footprint of a commit is the whole-file entity of every
// file it changes. That is enough to take a commit through the real daemon.
const stubDibs = `#!/bin/sh
case "$1" in
index)
	echo '{"entities":[],"edges":[]}' ;;
footprint)
	printf '{"entities":['
	sep=
	for f in $(git diff --name-only "$3" "$5"); do
		printf '%s{"id":"%s#file:*","change":"body"}' "$sep" "$f"
		sep=,
	done
	echo ']}' ;;
*)
	echo "stub dibs: unknown command $1" >&2
	exit 2 ;;
esac
`

const libFile = "lib.toy#file:*"

// syncBuffer is a log destination that the test reads while the daemon
// writes.
type syncBuffer struct {
	mu  sync.Mutex
	buf bytes.Buffer
}

func (b *syncBuffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.Write(p)
}

func (b *syncBuffer) String() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.String()
}

// daemon is one run of the program.
type daemon struct {
	t    *testing.T
	url  string
	log  *syncBuffer
	stop context.CancelFunc
	done chan error
}

func start(t *testing.T, args ...string) *daemon {
	t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	d := &daemon{t: t, log: &syncBuffer{}, stop: cancel, done: make(chan error, 1)}
	ready := make(chan net.Addr, 1)
	go func() {
		d.done <- run(ctx, append(args, "--listen", "127.0.0.1:0"), d.log, func(addr net.Addr) { ready <- addr })
	}()
	select {
	case addr := <-ready:
		d.url = "http://" + addr.String()
	case err := <-d.done:
		t.Fatalf("simon did not start: %v\n%s", err, d.log)
	case <-time.After(60 * time.Second):
		t.Fatalf("simon did not start in a minute\n%s", d.log)
	}
	t.Cleanup(cancel)
	return d
}

// shutdown stops the daemon the way a signal does and waits for it.
func (d *daemon) shutdown() {
	d.t.Helper()
	d.stop()
	select {
	case err := <-d.done:
		if err != nil {
			d.t.Fatalf("simon ended with %v", err)
		}
	case <-time.After(60 * time.Second):
		d.t.Fatal("simon did not shut down in a minute")
	}
}

func (d *daemon) call(method, path, token string, body any) (int, map[string]any) {
	d.t.Helper()
	a, err := testrig.Call(method, d.url+path, token, body)
	if err != nil {
		d.t.Fatal(err)
	}
	return a.Status, a.Body
}

// landAs joins an agent, takes the file and lands a commit that changes it.
func (d *daemon) landAs(repo *testrepo.Repo, agent, from, to string) map[string]any {
	d.t.Helper()
	status, joined := d.call("POST", "/v1/agents", "", map[string]any{"name": agent, "model": "a-model"})
	if status != 200 {
		d.t.Fatalf("join: %d %v", status, joined)
	}
	token := joined["token"].(string)
	if status, out := d.call("POST", "/v1/claims", token, map[string]any{"entities": []string{libFile}, "intent": "work on the library"}); status != 200 {
		d.t.Fatalf("claim: %d %v", status, out)
	}
	wt := repo.Worktree(agent)
	wt.Edit("lib.toy", from, to)
	status, landed := d.call("POST", "/v1/lands", token, map[string]any{"commit": wt.Commit("Change the library")})
	if status != 200 {
		d.t.Fatalf("land: %d %v\n%s", status, landed, d.log)
	}
	return landed["receipt"].(map[string]any)
}

func writeStub(t *testing.T) {
	t.Helper()
	path := filepath.Join(t.TempDir(), "dibs")
	if err := os.WriteFile(path, []byte(stubDibs), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("DIBS_BIN", path)
}

func lines(t *testing.T, path string) [][]byte {
	t.Helper()
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	return bytes.Split(bytes.TrimSuffix(data, []byte("\n")), []byte("\n"))
}

func TestDaemonLandsAndKeepsItsStateAcrossRestarts(t *testing.T) {
	repo := testrepo.New(t, nil)
	writeStub(t)
	args := []string{"--repo", repo.Dir, "--check", testrepo.Check, "--merge-driver", "git"}
	data := filepath.Join(repo.Dir, ".git", "dibs")

	d := start(t, args...)
	first := d.landAs(repo, "ann", "return 1", "return 2")
	if first["seq"] != float64(1) || first["trunk_after"] != repo.Trunk() {
		t.Fatalf("first receipt: %v", first)
	}
	d.shutdown()

	// The key is private to its owner and never shows up in the log.
	info, err := os.Stat(filepath.Join(data, "signing.key"))
	if err != nil || info.Mode().Perm() != 0o600 {
		t.Fatalf("key file: %v, %v", info, err)
	}
	seed, err := os.ReadFile(filepath.Join(data, "signing.key"))
	if err != nil {
		t.Fatal(err)
	}
	if text := strings.TrimSpace(string(seed)); text == "" || strings.Contains(d.log.String(), text) {
		t.Fatal("the signing seed is in the log")
	}
	if strings.Contains(d.log.String(), "level=WARN") || strings.Contains(d.log.String(), "level=ERROR") {
		t.Fatalf("a clean run logged a warning:\n%s", d.log)
	}

	evs := lines(t, filepath.Join(data, "events.jsonl"))
	var firstEvent, lastEvent struct {
		Seq  uint64 `json:"seq"`
		Type string `json:"type"`
	}
	if err := json.Unmarshal(evs[0], &firstEvent); err != nil || firstEvent.Seq != 1 || firstEvent.Type != "run.start" {
		t.Fatalf("first event: %s", evs[0])
	}
	if err := json.Unmarshal(evs[len(evs)-1], &lastEvent); err != nil || lastEvent.Type != "run.end" || lastEvent.Seq != uint64(len(evs)) {
		t.Fatalf("last event: %s", evs[len(evs)-1])
	}

	// A second run continues the ledger and the event numbering.
	d = start(t, args...)
	second := d.landAs(repo, "bob", "return 2", "return 3")
	if second["seq"] != float64(2) || second["prev"] != first["hash"] || second["key_id"] != first["key_id"] {
		t.Fatalf("second receipt does not continue the chain:\n%v\n%v", first, second)
	}
	status, health := d.call("GET", "/v1/healthz", "", nil)
	if status != 200 || health["receipts"] != float64(2) || health["seq"].(float64) <= float64(lastEvent.Seq) {
		t.Fatalf("healthz after the restart: %v (the first run ended at event %d)", health, lastEvent.Seq)
	}
	_, key := d.call("GET", "/v1/pubkey", "", nil)
	d.shutdown()

	signer, err := receipt.LoadOrCreateKey(filepath.Join(data, "signing.key"))
	if err != nil {
		t.Fatal(err)
	}
	if key["key_id"] != signer.KeyID() {
		t.Fatalf("the served key %v is not the stored key %s", key["key_id"], signer.KeyID())
	}
	recs, err := receipt.VerifyChain(lines(t, filepath.Join(data, "receipts.jsonl")), signer.PublicKey())
	if err != nil || len(recs) != 2 || recs[1].TrunkAfter != repo.Trunk() {
		t.Fatalf("the ledger on disk: %d receipts, %v", len(recs), err)
	}
	if got := repo.Show("refs/heads/main", "lib.toy"); !strings.Contains(got, "return 3") {
		t.Fatalf("the trunk does not have the second landing:\n%s", got)
	}
}

func TestSeedFromTheEnvironment(t *testing.T) {
	repo := testrepo.New(t, nil)
	writeStub(t)
	// Put main back in the work tree, which the daemon warns about.
	repo.Git("checkout", "--quiet", "main")

	seed := bytes.Repeat([]byte{9}, 32)
	t.Setenv(seedVariable, hex.EncodeToString(seed))
	data := t.TempDir()
	// The check prints its environment into the log that a rejection
	// returns. The seed must not be in it.
	d := start(t, "--repo", repo.Dir, "--data", data, "--merge-driver", "git",
		"--check", "env | grep -c "+seedVariable+" && exit 1; echo clean")

	if _, set := os.LookupEnv(seedVariable); set {
		t.Fatal("the seed is still in the environment of the daemon")
	}
	want, err := receipt.NewSigner(seed)
	if err != nil {
		t.Fatal(err)
	}
	if _, key := d.call("GET", "/v1/pubkey", "", nil); key["key_id"] != want.KeyID() {
		t.Fatalf("key id %v, want %s", key["key_id"], want.KeyID())
	}
	// The landing only succeeds if the check did not see the variable.
	d.landAs(repo, "ann", "return 1", "return 2")
	d.shutdown()

	if _, err := os.Stat(filepath.Join(data, "signing.key")); !os.IsNotExist(err) {
		t.Fatalf("a key file was written although the seed came from the environment: %v", err)
	}
	log := d.log.String()
	if strings.Contains(log, hex.EncodeToString(seed)) {
		t.Fatal("the signing seed is in the log")
	}
	if !strings.Contains(log, "the trunk branch is checked out") {
		t.Fatalf("no warning about the checked out trunk:\n%s", log)
	}
}

func TestCommandLineErrors(t *testing.T) {
	repo := testrepo.New(t, nil)
	writeStub(t)
	taken, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer taken.Close()
	for name, c := range map[string]struct {
		args []string
		want string
	}{
		"no check":          {[]string{"--repo", repo.Dir}, "--check is required"},
		"stray argument":    {[]string{"--check", "true", "extra"}, "unexpected argument"},
		"short lease":       {[]string{"--check", "true", "--lease", "10ms"}, "--lease"},
		"bad merge driver":  {[]string{"--repo", repo.Dir, "--check", "true", "--merge-driver", "cat"}, "--merge-driver"},
		"not a repository":  {[]string{"--repo", t.TempDir(), "--check", "true"}, "not a Git repository"},
		"no such trunk":     {[]string{"--repo", repo.Dir, "--check", "true", "--trunk", "nope", "--data", t.TempDir()}, "nope"},
		"bad seed":          {[]string{"--repo", repo.Dir, "--check", "true", "--data", t.TempDir()}, seedVariable},
		"address in use":    {[]string{"--repo", repo.Dir, "--check", "true", "--data", t.TempDir(), "--listen", taken.Addr().String()}, "address already in use"},
		"missing dibs":      {[]string{"--repo", repo.Dir, "--check", "true", "--dibs", "", "--data", t.TempDir()}, "DIBS_BIN"},
		"unknown flag":      {[]string{"--check", "true", "--frobnicate"}, "frobnicate"},
		"bad duration":      {[]string{"--check", "true", "--check-timeout", "soon"}, "check-timeout"},
		"help prints usage": {[]string{"--help"}, "help requested"},
	} {
		t.Run(name, func(t *testing.T) {
			switch name {
			case "bad seed":
				t.Setenv(seedVariable, "not a seed")
			case "missing dibs":
				t.Setenv("DIBS_BIN", filepath.Join(t.TempDir(), "gone"))
			}
			var log bytes.Buffer
			err := run(context.Background(), c.args, &log, nil)
			if err == nil || !strings.Contains(err.Error(), c.want) {
				t.Fatalf("run: %v, want an error that mentions %q", err, c.want)
			}
			if name == "bad seed" && strings.Contains(err.Error()+log.String(), "not a seed") {
				t.Fatal("the error repeats the text of the seed")
			}
		})
	}
}

func TestAblationFlags(t *testing.T) {
	s, err := parse([]string{"--no-gate", "--no-claims"}, io.Discard)
	if err != nil || !s.noGate || !s.noClaims {
		t.Fatalf("parse: %+v %v", s, err)
	}
	if _, err := parse([]string{"--no-claims"}, io.Discard); err == nil {
		t.Fatal("--no-claims alone still needs a check")
	}
}

func TestHealthzAndStructuredLogs(t *testing.T) {
	repo := testrepo.New(t, nil)
	writeStub(t)
	d := start(t, "--repo", repo.Dir, "--check", "true", "--merge-driver", "git", "--no-claims", "--log-format", "json", "--sweep-every", "0")
	status, h := d.call("GET", "/v1/healthz", "", nil)
	if status != 200 || h["ok"] != true || h["version"] != "dev" || h["mode"] != "standard" || h["commit"] == "" {
		t.Fatalf("healthz: %d %v", status, h)
	}
	cfg, _ := h["config"].(map[string]any)
	if cfg["claims_required"] != false || cfg["check_required"] != true || cfg["ablation"] != "no-claims" || cfg["check"] != "true" {
		t.Fatalf("healthz config: %v", cfg)
	}
	if status, _ := d.call("POST", "/v1/agents", "", map[string]any{"name": "ann"}); status != 200 {
		t.Fatalf("join: %d", status)
	}
	d.shutdown()
	sawRequest := false
	for _, line := range strings.Split(strings.TrimSpace(d.log.String()), "\n") {
		var rec map[string]any
		if err := json.Unmarshal([]byte(line), &rec); err != nil {
			t.Fatalf("log line is not JSON: %q", line)
		}
		if rec["msg"] == "request" && rec["method"] == "POST" && rec["path"] == "/v1/agents" && rec["status"] == float64(200) {
			sawRequest = true
		}
	}
	if !sawRequest {
		t.Fatalf("no request line for the join:\n%s", d.log)
	}
	if _, err := newLogger(io.Discard, "xml", "info"); err == nil {
		t.Fatal("an unknown log format was accepted")
	}
}

// An open MCP session, with its GET stream, must not hold up a graceful
// shutdown.
func TestShutdownWithAnOpenMCPSession(t *testing.T) {
	repo := testrepo.New(t, nil)
	writeStub(t)
	d := start(t, "--repo", repo.Dir, "--check", "true", "--merge-driver", "git")
	client := mcp.NewClient(&mcp.Implementation{Name: "test", Version: "v0"}, nil)
	session, err := client.Connect(context.Background(), &mcp.StreamableClientTransport{Endpoint: d.url + "/mcp"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer session.Close()
	res, err := session.CallTool(context.Background(), &mcp.CallToolParams{Name: "dibs_map", Arguments: map[string]any{}})
	if err != nil || res.IsError {
		t.Fatalf("dibs_map: %v %+v", err, res)
	}
	// Give the client time to open its GET stream.
	time.Sleep(200 * time.Millisecond)
	d.shutdown()
}
