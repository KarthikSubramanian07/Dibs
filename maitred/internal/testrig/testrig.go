// Package testrig builds a whole coordinator for tests: a real temporary Git
// repository, the fake core, an in-memory ledger and event log, and a clock
// that only moves when the test says so.
package testrig

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"math"
	"path/filepath"
	"sync/atomic"
	"testing"
	"time"

	"github.com/KarthikSubramanian07/Dibs/maitred/coord"
	"github.com/KarthikSubramanian07/Dibs/maitred/core"
	"github.com/KarthikSubramanian07/Dibs/maitred/events"
	"github.com/KarthikSubramanian07/Dibs/maitred/internal/clock"
	"github.com/KarthikSubramanian07/Dibs/maitred/internal/testrepo"
	"github.com/KarthikSubramanian07/Dibs/maitred/pass"
	"github.com/KarthikSubramanian07/Dibs/maitred/receipt"
)

// Lease is the claim lease of a rig.
const Lease = 2 * time.Minute

// Entities of testrepo.Lib.
const (
	Alpha = "lib.toy#fn:alpha"
	Beta  = "lib.toy#fn:beta"
	Gamma = "lib.toy#fn:gamma"
)

// Rig is a coordinator with everything around it.
type Rig struct {
	Repo   *testrepo.Repo
	Clock  *clock.Manual
	Ledger *receipt.Ledger
	Log    *events.Log
	Core   *FlakyCore
	Coord  *coord.Coordinator
}

// FlakyCore is the fake core with a switch that makes indexing fail, for
// tests of what the coordinator does when the real binary breaks.
type FlakyCore struct {
	core.Core
	FailIndex atomic.Bool
}

// Index fails while the switch is on.
func (f *FlakyCore) Index(ctx context.Context, rev string) (*core.Index, error) {
	if f.FailIndex.Load() {
		return nil, errors.New("the index is switched off for this test")
	}
	return f.Core.Index(ctx, rev)
}

// New builds a rig over a new repository. files is passed to testrepo.New.
// adjust, when not nil, may change the options before the coordinator is
// built.
func New(t testing.TB, files map[string]string, adjust func(*coord.Options)) *Rig {
	t.Helper()
	repo := testrepo.New(t, files)
	clk := clock.NewManual()
	signer, err := receipt.NewSigner(bytes.Repeat([]byte{7}, 32))
	if err != nil {
		t.Fatal(err)
	}
	r := &Rig{
		Repo: repo, Clock: clk,
		Ledger: receipt.NewMemoryLedger(signer),
		Log:    events.NewMemory(1<<16, clk.Now),
		Core:   &FlakyCore{Core: core.NewFake(core.GitSource{Repo: repo.Dir})},
	}
	opts := coord.Options{
		Pass: pass.Config{
			Repo: repo.Dir, Trunk: "main", Check: testrepo.Check, CheckTimeout: time.Minute,
			Scratch: filepath.Join(t.TempDir(), "scratch"),
		},
		Lease: Lease, Core: r.Core, Ledger: r.Ledger, Events: r.Log, Now: clk.Now,
	}
	if adjust != nil {
		adjust(&opts)
	}
	r.Coord, err = coord.New(context.Background(), opts)
	if err != nil {
		t.Fatal(err)
	}
	return r
}

// Events returns every event after seq, decoded.
func (r *Rig) Events(t testing.TB, after uint64) []events.Event {
	t.Helper()
	recs, err := r.Log.Since(after, math.MaxInt)
	if err != nil {
		t.Fatal(err)
	}
	out := make([]events.Event, len(recs))
	for i, rec := range recs {
		if err := json.Unmarshal(rec.JSON, &out[i]); err != nil {
			t.Fatalf("event %d is not valid JSON: %v", rec.Seq, err)
		}
	}
	return out
}

// Types returns the types of the events after seq, in order.
func (r *Rig) Types(t testing.TB, after uint64) []string {
	t.Helper()
	evs := r.Events(t, after)
	out := make([]string, len(evs))
	for i, ev := range evs {
		out[i] = ev.Type
	}
	return out
}
