package house

import (
	"context"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/KarthikSubramanian07/Dibs/simon/api"
	"github.com/KarthikSubramanian07/Dibs/simon/core"
	"github.com/KarthikSubramanian07/Dibs/simon/events"
	"github.com/KarthikSubramanian07/Dibs/simon/gitx"
	"github.com/KarthikSubramanian07/Dibs/simon/internal/audit"
	"github.com/KarthikSubramanian07/Dibs/simon/internal/testrig"
)

func TestBump(t *testing.T) {
	src := []byte("x = 1\n\ndef f(a):\n    \"\"\"Doc.\"\"\"\n    return a\n")
	e := core.Entity{ID: "m.py#fn:f", StartByte: 7, EndByte: len(src) - 1}
	once, err := Bump(src, e)
	if err != nil {
		t.Fatal(err)
	}
	if want := "x = 1\n\ndef f(a):\n    _revision = 1\n    \"\"\"Doc.\"\"\"\n    return a\n"; string(once) != want {
		t.Fatalf("first bump:\n%s", once)
	}
	e.EndByte = len(once) - 1
	twice, err := Bump(once, e)
	if err != nil || !strings.Contains(string(twice), "    _revision = 2\n") || strings.Contains(string(twice), "_revision = 1") {
		t.Fatalf("second bump: %v\n%s", err, twice)
	}
	if _, err := Bump([]byte("def f(): pass\n"), core.Entity{ID: "m.py#fn:f", StartByte: 0, EndByte: 13}); err == nil {
		t.Fatal("a one-line function was bumped")
	}
	if _, err := Bump(src, core.Entity{ID: "m.py#fn:f", StartByte: 7, EndByte: 999}); err == nil {
		t.Fatal("a range outside the file was accepted")
	}
}

// A variable is changed on its own last line, with a comment, so that the
// change stays inside the variable. A "_revision = 1" line next to it would
// be a new variable that the visitor holds no dibs on.
func TestBumpVariable(t *testing.T) {
	src := []byte("\"\"\"P.\"\"\"\n\nPRICES = {\"flour\": 250}\nLOW = {\n    \"a\": 1,\n}\n\n\ndef f():\n    return 1\n")
	prices := core.Entity{ID: "p.py#var:PRICES", Path: "p.py", Kind: "var", StartByte: 10, EndByte: 33}
	low := core.Entity{ID: "p.py#var:LOW", Path: "p.py", Kind: "var", StartByte: 34, EndByte: 55}
	once, err := Bump(src, prices)
	if err != nil {
		t.Fatal(err)
	}
	if want := strings.Replace(string(src), "250}\n", "250}  # _revision 1\n", 1); string(once) != want {
		t.Fatalf("first bump:\n%s", once)
	}
	prices.EndByte += len("  # _revision 1")
	twice, err := Bump(once, prices)
	if err != nil || !strings.Contains(string(twice), "250}  # _revision 2\nLOW") || strings.Contains(string(twice), "_revision 1") {
		t.Fatalf("second bump: %v\n%s", err, twice)
	}
	// A variable over several lines takes the comment on its last line.
	multi, err := Bump(src, low)
	if err != nil || !strings.Contains(string(multi), "    \"a\": 1,\n}  # _revision 1\n\n") {
		t.Fatalf("multi-line variable: %v\n%s", err, multi)
	}
	if strings.Contains(string(once)+string(twice)+string(multi), "_revision =") {
		t.Fatal("a variable got a _revision statement, which is a variable of its own")
	}
	// The comment syntax follows the language, and an unknown one is an
	// error rather than a broken file.
	goSrc := []byte("package p\n\nvar Limit = 3\n")
	got, err := Bump(goSrc, core.Entity{ID: "p.go#var:Limit", Path: "p.go", Kind: "var", StartByte: 11, EndByte: 24})
	if err != nil || string(got) != "package p\n\nvar Limit = 3  // _revision 1\n" {
		t.Fatalf("go variable: %v %q", err, got)
	}
	if _, err := Bump([]byte("x = 1\n"), core.Entity{ID: "x.unknown#var:x", Path: "x.unknown", Kind: "var", StartByte: 0, EndByte: 5}); err == nil {
		t.Fatal("a file with unknown comment syntax was bumped")
	}
}

func TestClientAddress(t *testing.T) {
	r := httptest.NewRequest("GET", "/v1/map", nil)
	r.RemoteAddr = "10.0.0.1:5000"
	r.Header.Set("X-Forwarded-For", "6.6.6.6, 203.0.113.9")
	if got := clientAddress(r, true); got != "203.0.113.9" {
		t.Fatalf("behind a proxy: %s", got)
	}
	if got := clientAddress(r, false); got != "10.0.0.1" {
		t.Fatalf("direct: %s", got)
	}
}

type fixture struct {
	t     *testing.T
	rig   *testrig.Rig
	house *House
	url   string
	bench *Bench
}

func newFixture(t *testing.T, limits Limits, runs []*Run) *fixture {
	t.Helper()
	rig := testrig.New(t, nil, nil)
	server := api.New(rig.Coord, api.Options{Events: rig.Log, Mode: "house"})
	bench := NewBench(gitx.Repo{Dir: rig.Repo.Dir}, filepath.Join(t.TempDir(), "bench"))
	h := New(rig.Coord, server, bench, runs, []string{"house-ada"}, limits, nil)
	ts := httptest.NewServer(h)
	t.Cleanup(func() {
		server.Close()
		ts.Close()
	})
	return &fixture{t: t, rig: rig, house: h, url: ts.URL, bench: bench}
}

func (f *fixture) call(method, path, token string, body any) testrig.Answer {
	f.t.Helper()
	a, err := testrig.Call(method, f.url+path, token, body)
	if err != nil {
		f.t.Fatal(err)
	}
	return a
}

func (f *fixture) want(a testrig.Answer, status int, code string) testrig.Answer {
	f.t.Helper()
	if a.Status != status || (code != "" && a.Code() != code) {
		f.t.Fatalf("got %d %s, want %d %s: %s", a.Status, a.Code(), status, code, a.Raw)
	}
	return a
}

func TestBotLandsAndIsLabeledScripted(t *testing.T) {
	f := newFixture(t, DefaultLimits, nil)
	bot, err := NewBot(f.rig.Coord, f.bench, "house-ada", 1)
	if err != nil {
		t.Fatal(err)
	}
	bot.Pace, bot.Contest = 0, 0
	for range 3 {
		if err := bot.Step(context.Background()); err != nil {
			t.Fatal(err)
		}
	}
	evs := f.rig.Events(t, 0)
	landed := 0
	for _, ev := range evs {
		if ev.Agent == "house-ada" && !ev.Scripted {
			t.Fatalf("an event of a bot is not labeled scripted: %+v", ev)
		}
		if ev.Type == events.LandLanded {
			landed++
		}
	}
	if landed != 3 {
		t.Fatalf("%d landings, want 3", landed)
	}
	if rep := audit.Check(evs, audit.Options{}); len(rep.Violations) > 0 {
		t.Fatalf("the bot's log breaks a property: %v", rep.Violations[0])
	}
	if !strings.Contains(f.rig.Repo.Show("main", "lib.toy"), "_revision = ") {
		t.Fatal("the trunk does not have the bot's change")
	}
}

func TestVisitorFlowAndHouseRules(t *testing.T) {
	limits := DefaultLimits
	limits.MaxVisitors = 2
	f := newFixture(t, limits, nil)

	f.want(f.call("POST", "/v1/agents", "", map[string]any{"name": "House-Bob"}), 403, "house_rule")
	ann := f.want(f.call("POST", "/v1/agents", "", map[string]any{"name": "ann"}), 200, "").Body["token"].(string)
	f.want(f.call("POST", "/v1/agents", "", map[string]any{"name": "cy"}), 200, "")
	f.want(f.call("POST", "/v1/agents", "", map[string]any{"name": "dee"}), 503, "house_full")

	// Landing needs dibs first, and only the house writes commits.
	f.want(f.call("POST", "/v1/house/land", ann, map[string]any{"entity": testrig.Alpha}), 409, "no_dibs")
	f.want(f.call("POST", "/v1/claims", ann, map[string]any{"entities": []string{testrig.Alpha}, "intent": "try it"}), 200, "")
	f.want(f.call("POST", "/v1/lands", ann, map[string]any{"commit": "HEAD"}), 403, "house_rule")
	f.want(f.call("POST", "/v1/cost", ann, map[string]any{"micro_usd": 1}), 403, "house_rule")
	f.want(f.call("POST", "/v1/house/land", "", map[string]any{"entity": testrig.Alpha}), 401, "unauthorized")
	landed := f.want(f.call("POST", "/v1/house/land", ann, map[string]any{"entity": testrig.Alpha}), 200, "")
	if landed.Body["landed"] != true || landed.Body["receipt"] == nil {
		t.Fatalf("land: %s", landed.Raw)
	}
	f.want(f.call("POST", "/v1/claims", ann, map[string]any{"entities": []string{testrig.Alpha}, "intent": "again"}), 200, "")
	f.want(f.call("POST", "/v1/house/land", ann, map[string]any{"entity": testrig.Alpha}), 429, "rate_limited")

	info := f.want(f.call("GET", "/v1/house", "", nil), 200, "")
	if info.Body["mode"] != "house" || info.Body["resets_on_restart"] != true {
		t.Fatalf("info: %s", info.Raw)
	}

	// An idle visitor is made to leave, which releases its claims.
	f.house.ReapNow(f.rig.Clock.Now().Add(limits.VisitorIdle + time.Second))
	if w, _ := f.rig.Coord.Who(testrig.Alpha); w.Holder != nil {
		t.Fatalf("alpha is still held after the reaper: %+v", w.Holder)
	}
	f.want(f.call("POST", "/v1/agents", "", map[string]any{"name": "dee"}), 200, "")
}

func TestRateLimit(t *testing.T) {
	limits := DefaultLimits
	limits.RequestsPerSecond, limits.Burst = 0.001, 3
	f := newFixture(t, limits, nil)
	for range 3 {
		f.want(f.call("GET", "/v1/map", "", nil), 200, "")
	}
	a := f.want(f.call("GET", "/v1/map", "", nil), 429, "rate_limited")
	if a.Header.Get("Retry-After") == "" {
		t.Fatal("no Retry-After")
	}
	// The web app is not rate limited.
	if a := f.call("GET", "/", "", nil); a.Status == http.StatusTooManyRequests {
		t.Fatal("the web app was rate limited")
	}
}

func TestRecordedRuns(t *testing.T) {
	dir := t.TempDir()
	write := func(path, content string) {
		t.Helper()
		full := filepath.Join(dir, path)
		if err := os.MkdirAll(filepath.Dir(full), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(full, []byte(content), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	good := `{"seq":1,"ts":"2026-12-10T08:00:00.000Z","type":"run.start","data":{"arm":"dibs","trunk":"t0","lease_ms":1000}}
{"seq":2,"ts":"2026-12-10T08:00:01.000Z","type":"agent.join","agent":"ann","data":{}}
{"seq":3,"ts":"2026-12-10T08:00:02.000Z","type":"claim.granted","agent":"ann","entities":["a.go#fn:a"],"data":{}}
`
	write("good/events.jsonl", good)
	write("good/meta.json", `{"title":"a run"}`)
	write("bad/events.jsonl", good+`{"seq":4,"ts":"2026-12-10T08:00:03.000Z","type":"claim.granted","agent":"bob","entities":["a.go#fn:a"],"data":{}}
`)
	write("no-events/meta.json", `{}`)
	write(".hidden/events.jsonl", good)
	runs, err := LoadRuns(dir)
	if err != nil {
		t.Fatal(err)
	}
	if len(runs) != 2 || runs[0].ID != "bad" || runs[1].ID != "good" {
		t.Fatalf("runs: %+v", runs)
	}
	if runs[0].Trace.OK || !strings.Contains(runs[0].Trace.Violation, "log") && !strings.Contains(runs[0].Trace.Violation, "exclusive") {
		t.Fatalf("bad run: %+v", runs[0].Trace)
	}
	if !runs[1].Trace.OK || runs[1].Events != 3 || string(runs[1].Meta) != `{"title":"a run"}` || runs[1].Arm != "dibs" {
		t.Fatalf("good run: %+v", runs[1])
	}

	f := newFixture(t, DefaultLimits, runs)
	list := f.want(f.call("GET", "/v1/runs", "", nil), 200, "")
	if items, _ := list.Body["runs"].([]any); len(items) != 2 {
		t.Fatalf("list: %s", list.Raw)
	}
	detail := f.want(f.call("GET", "/v1/runs/good", "", nil), 200, "")
	if detail.Body["id"] != "good" || detail.Body["stats"] == nil {
		t.Fatalf("detail: %s", detail.Raw)
	}
	ev := f.call("GET", "/v1/runs/good/events", "", nil)
	if ev.Status != 200 || string(ev.Raw) != good || !strings.HasPrefix(ev.Header.Get("Content-Type"), "application/x-ndjson") {
		t.Fatalf("events: %d %q", ev.Status, ev.Raw)
	}
	f.want(f.call("GET", "/v1/runs/nope/events", "", nil), 404, "not_found")
	f.want(f.call("GET", "/v1/runs/..%2Fetc/events", "", nil), 404, "not_found")
}
