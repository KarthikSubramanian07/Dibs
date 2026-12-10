package house

import (
	"bytes"
	"context"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/KarthikSubramanian07/Dibs/simon/api"
	"github.com/KarthikSubramanian07/Dibs/simon/claims"
	"github.com/KarthikSubramanian07/Dibs/simon/coord"
	"github.com/KarthikSubramanian07/Dibs/simon/core"
	"github.com/KarthikSubramanian07/Dibs/simon/events"
	"github.com/KarthikSubramanian07/Dibs/simon/gate"
	"github.com/KarthikSubramanian07/Dibs/simon/gitx"
	"github.com/KarthikSubramanian07/Dibs/simon/receipt"
)

// dibsBin finds the real dibs binary: $DIBS_BIN, dibs on PATH, or a build
// in the repository's target directory. The test skips without one, since
// the toy core of the other tests has no variables.
func dibsBin(t *testing.T) string {
	t.Helper()
	if bin, err := core.FindBin(); err == nil {
		return bin
	}
	for _, build := range []string{"release", "debug"} {
		bin, err := filepath.Abs(filepath.Join("..", "..", "target", build, "dibs"))
		if err != nil {
			t.Fatal(err)
		}
		if info, err := os.Stat(bin); err == nil && !info.IsDir() {
			return bin
		}
	}
	t.Skip("no dibs binary: set DIBS_BIN or run cargo build")
	return ""
}

// sandboxFixture is the house as `simon house` runs it: the pantry
// sandbox, the real dibs core and the real parse check.
func sandboxFixture(t *testing.T) (*coord.Coordinator, *Bench, *fixture, gitx.Repo) {
	t.Helper()
	bin := dibsBin(t)
	t.Setenv("DIBS_BIN", bin)
	ctx := context.Background()
	repo, err := NewSandbox(ctx, filepath.Join(t.TempDir(), "sandbox"))
	if err != nil {
		t.Fatal(err)
	}
	signer, err := receipt.NewSigner(bytes.Repeat([]byte{7}, 32))
	if err != nil {
		t.Fatal(err)
	}
	log := events.NewMemory(1<<12, time.Now)
	c, err := coord.New(ctx, coord.Options{
		Pass: gate.Config{
			Repo: repo.Dir, Trunk: "main", CheckTimeout: time.Minute,
			Check:       `out=$("$DIBS_BIN" index --json) && ! printf '%s' "$out" | grep -Eq '"(error_nodes|structural_errors)":[1-9]'`,
			Scratch:     filepath.Join(t.TempDir(), "scratch"),
			MergeDriver: bin + " merge-driver %O %A %B %P",
		},
		Lease: time.Minute, Core: &core.Exec{Bin: bin, Repo: repo.Dir}, Ledger: receipt.NewMemoryLedger(signer), Events: log,
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { c.Close() })
	bench := NewBench(repo, filepath.Join(t.TempDir(), "bench"))
	limits := DefaultLimits
	limits.VisitorLandEvery = 0
	server := api.New(c, api.Options{Events: log, Mode: "house"})
	h := New(c, server, bench, nil, nil, limits, nil)
	ts := httptest.NewServer(h)
	t.Cleanup(func() {
		server.Close()
		ts.Close()
	})
	return c, bench, &fixture{t: t, house: h, url: ts.URL, bench: bench}, repo
}

func showMain(t *testing.T, repo gitx.Repo, path string) string {
	t.Helper()
	out, err := repo.Run(context.Background(), "show", "main:"+path)
	if err != nil {
		t.Fatal(err)
	}
	return out
}

// A visitor lands a variable and a function. The variable used to be
// turned down: the house wrote "_revision = 1" next to it, a new variable
// var:_revision outside the visitor's claim, and the gate said unclaimed.
func TestVisitorLandsVariableAndFunction(t *testing.T) {
	_, _, f, repo := sandboxFixture(t)
	token := f.want(f.call("POST", "/v1/agents", "", map[string]any{"name": "ann"}), 200, "").Body["token"].(string)
	for _, id := range []string{"pantry/prices.py#var:PRICES", "pantry/prices.py#fn:price", "pantry/prices.py#var:PRICES"} {
		f.want(f.call("POST", "/v1/claims", token, map[string]any{"entities": []string{id}, "intent": "count up"}), 200, "")
		landed := f.want(f.call("POST", "/v1/house/land", token, map[string]any{"entity": id}), 200, "")
		if landed.Body["landed"] != true {
			t.Fatalf("land %s: %s", id, landed.Raw)
		}
		rec, _ := landed.Body["receipt"].(map[string]any)
		ents, _ := rec["entities"].([]any)
		if len(ents) != 1 || ents[0].(map[string]any)["id"] != id {
			t.Fatalf("the receipt of %s names other entities: %s", id, landed.Raw)
		}
	}
	src := showMain(t, repo, "pantry/prices.py")
	if !strings.Contains(src, `"oil": 640}  # _revision 2`+"\n") || !strings.Contains(src, "def price(item):\n    _revision = 1\n") {
		t.Fatalf("the trunk:\n%s", src)
	}
	m := f.house.c.Map("")
	for _, e := range m.Entities {
		if strings.Contains(e.ID, "_revision") {
			t.Fatalf("the house's counter became an entity of its own: %s", e.ID)
		}
	}
}

// A scripted bot lands a variable through the same path.
func TestBotLandsVariable(t *testing.T) {
	c, bench, _, repo := sandboxFixture(t)
	ctx := context.Background()
	// Another agent holds everything else, so the bot's only free choice
	// is the variable.
	if _, err := c.Join("cy", "test"); err != nil {
		t.Fatal(err)
	}
	var others []string
	for _, e := range c.Map("").Entities {
		if Editable(e.Kind) && e.ID != "pantry/stock.py#var:LOW_WATER" {
			others = append(others, e.ID)
		}
	}
	if res, err := c.Claim(ctx, "cy", others, "hold", false, 0); err != nil || res.Outcome != claims.Granted {
		t.Fatalf("cy's claim: %v %+v", err, res)
	}
	bot, err := NewBot(c, bench, "house-ada", 1)
	if err != nil {
		t.Fatal(err)
	}
	bot.Pace, bot.Contest = 0, 0
	if err := bot.Step(ctx); err != nil {
		t.Fatalf("the bot's step: %v", err)
	}
	if src := showMain(t, repo, "pantry/stock.py"); !strings.Contains(src, "LOW_WATER = 3  # _revision 1\n") {
		t.Fatalf("the trunk:\n%s", src)
	}
}
