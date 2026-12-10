package api_test

import (
	"bufio"
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/KarthikSubramanian07/Dibs/simon/api"
	"github.com/KarthikSubramanian07/Dibs/simon/events"
	"github.com/KarthikSubramanian07/Dibs/simon/internal/testrig"
	"github.com/KarthikSubramanian07/Dibs/simon/receipt"
)

const (
	alpha = testrig.Alpha
	beta  = testrig.Beta
	gamma = testrig.Gamma
)

// service is a rig behind a real HTTP server.
type service struct {
	t   *testing.T
	rig *testrig.Rig
	api *api.Server
	url string
}

func serve(t *testing.T, opts api.Options) *service {
	t.Helper()
	rig := testrig.New(t, nil, nil)
	opts.Events = rig.Log
	handler := api.New(rig.Coord, opts)
	server := httptest.NewServer(handler)
	t.Cleanup(func() {
		handler.Close()
		server.Close()
	})
	return &service{t: t, rig: rig, api: handler, url: server.URL}
}

type answer = testrig.Answer

func str(v any) string {
	s, _ := v.(string)
	return s
}

func (s *service) call(method, path, token string, body any) answer {
	s.t.Helper()
	a, err := testrig.Call(method, s.url+path, token, body)
	if err != nil {
		s.t.Fatal(err)
	}
	return a
}

// want fails the test unless the answer has the status.
func (s *service) want(a answer, status int) answer {
	s.t.Helper()
	if a.Status != status {
		s.t.Fatalf("status %d, want %d: %s", a.Status, status, a.Raw)
	}
	return a
}

func (s *service) join(name string) (token string) {
	s.t.Helper()
	a := s.want(s.call("POST", "/v1/agents", "", map[string]any{"name": name, "model": "model-" + name}), 200)
	if a.Body["agent"] != name || str(a.Body["token"]) == "" {
		s.t.Fatalf("join: %s", a.Raw)
	}
	return str(a.Body["token"])
}

func (s *service) claim(token string, wait bool, ids ...string) answer {
	s.t.Helper()
	return s.call("POST", "/v1/claims", token, map[string]any{"entities": ids, "intent": "an intent", "wait": wait})
}

func TestJoinAndLeave(t *testing.T) {
	s := serve(t, api.Options{})
	a := s.want(s.call("POST", "/v1/agents", "", map[string]any{"name": "ann", "model": "m1"}), 200)
	if a.Body["agent"] != "ann" || a.Body["color"] != float64(0) || len(str(a.Body["token"])) != 64 {
		t.Fatalf("join: %s", a.Raw)
	}
	ann := str(a.Body["token"])
	if a := s.call("POST", "/v1/agents", "", map[string]any{"name": "ann"}); a.Status != 409 || a.Code() != "agent_exists" {
		t.Fatalf("second join: %d %s", a.Status, a.Raw)
	}
	// An empty body is a join without a name.
	if a := s.want(s.call("POST", "/v1/agents", "", nil), 200); a.Body["agent"] != "agent-2" {
		t.Fatalf("anonymous join: %s", a.Raw)
	}
	bob := s.join("bob")
	s.want(s.claim(ann, false, alpha), 200)

	if a := s.call("DELETE", "/v1/agents/ann", "", nil); a.Status != 401 || a.Code() != "unauthorized" || a.Header.Get("WWW-Authenticate") == "" {
		t.Fatalf("leave without a token: %d %s", a.Status, a.Raw)
	}
	if a := s.call("DELETE", "/v1/agents/ann", bob, nil); a.Status != 403 || a.Code() != "forbidden" {
		t.Fatalf("leave with another agent's token: %d %s", a.Status, a.Raw)
	}
	a = s.want(s.call("DELETE", "/v1/agents/ann", ann, nil), 200)
	if a.Body["left"] != "ann" || len(a.Body["released"].([]any)) != 1 {
		t.Fatalf("leave: %s", a.Raw)
	}
	if a := s.claim(ann, false, alpha); a.Status != 401 {
		t.Fatalf("a token of an agent that left: %d %s", a.Status, a.Raw)
	}
	s.want(s.claim(bob, false, alpha), 200)
}

func TestClaimStatuses(t *testing.T) {
	s := serve(t, api.Options{})
	ann, bob := s.join("ann"), s.join("bob")

	a := s.want(s.claim(ann, false, alpha), 200)
	entities := a.Body["entities"].([]any)
	first := entities[0].(map[string]any)
	if a.Body["granted"] != true || first["id"] != alpha || !strings.HasPrefix(str(first["body_hash"]), "b3:") {
		t.Fatalf("granted: %s", a.Raw)
	}
	if a.Body["trunk"] != s.rig.Repo.Trunk() || a.Body["lease_ms"] != float64(testrig.Lease.Milliseconds()) || a.Body["headsup"] == nil {
		t.Fatalf("granted: %s", a.Raw)
	}
	// Times are UTC to the millisecond, like the timestamps of events.
	if expires := str(a.Body["expires"]); !strings.HasSuffix(expires, "Z") || len(expires) > len("2026-12-10T08:02:00.000Z") {
		t.Fatalf("expires is %q", expires)
	} else if _, err := time.Parse(time.RFC3339, expires); err != nil {
		t.Fatalf("expires: %v", err)
	}

	a = s.want(s.claim(bob, false, alpha), 409)
	e := a.Error()
	holder := e["holders"].([]any)[0].(map[string]any)
	if e["code"] != "claim_denied" || str(e["message"]) == "" || holder["agent"] != "ann" || holder["entity"] != alpha {
		t.Fatalf("denied: %s", a.Raw)
	}
	if suggestions := e["suggestions"].([]any); len(suggestions) == 0 || len(suggestions) > 5 {
		t.Fatalf("suggestions: %v", suggestions)
	}

	a = s.want(s.claim(bob, true, alpha), 202)
	if a.Body["queued"] != true || a.Body["position"] != float64(1) || len(a.Body["holders"].([]any)) != 1 {
		t.Fatalf("queued: %s", a.Raw)
	}

	a = s.want(s.call("DELETE", "/v1/claims", ann, map[string]any{"entities": []string{alpha, beta}}), 200)
	if released := a.Body["released"].([]any); len(released) != 1 || released[0] != alpha {
		t.Fatalf("release: %s", a.Raw)
	}
	s.want(s.claim(bob, true, alpha), 200)

	for name, a := range map[string]answer{
		"no entities":  s.call("POST", "/v1/claims", ann, map[string]any{"intent": "x"}),
		"malformed id": s.claim(ann, false, "not an entity"),
		"not JSON":     s.call("POST", "/v1/claims", ann, "{"),
		"wrong type":   s.call("POST", "/v1/claims", ann, `{"entities":"lib.toy#fn:alpha"}`),
	} {
		if a.Status != 400 || a.Code() != "bad_request" {
			t.Errorf("%s: %d %s", name, a.Status, a.Raw)
		}
	}
	if a := s.call("POST", "/v1/claims", ann, strings.Repeat(" ", 2<<20)); a.Status != 413 {
		t.Errorf("a body of 2 MiB: %d %s", a.Status, a.Raw)
	}
	if a := s.call("POST", "/v1/claims", "", nil); a.Status != 401 {
		t.Errorf("claim without a token: %d", a.Status)
	}
}

func TestLongPollClaim(t *testing.T) {
	s := serve(t, api.Options{})
	ann, bob := s.join("ann"), s.join("bob")
	s.want(s.claim(ann, false, alpha), 200)

	done := make(chan answer, 1)
	go func() {
		done <- s.call("POST", "/v1/claims", bob, map[string]any{"entities": []string{alpha}, "wait": true, "wait_ms": 60000})
	}()
	for len(s.rig.Coord.Map("").Queue) == 0 {
		time.Sleep(time.Millisecond)
	}
	s.want(s.call("DELETE", "/v1/claims", ann, map[string]any{"entities": []string{alpha}}), 200)
	select {
	case a := <-done:
		if a.Status != 200 || a.Body["granted"] != true {
			t.Fatalf("the waiting claim: %d %s", a.Status, a.Raw)
		}
	case <-time.After(30 * time.Second):
		t.Fatal("the waiting claim did not return after the release")
	}

	// Closing the server ends a wait that nothing else would.
	go func() {
		done <- s.call("POST", "/v1/claims", ann, map[string]any{"entities": []string{alpha}, "wait": true, "wait_ms": 60000})
	}()
	for len(s.rig.Coord.Map("").Queue) == 0 {
		time.Sleep(time.Millisecond)
	}
	s.api.Close()
	select {
	case a := <-done:
		if a.Status != 202 {
			t.Fatalf("a wait cut short by shutdown: %d %s", a.Status, a.Raw)
		}
	case <-time.After(30 * time.Second):
		t.Fatal("the waiting claim outlived the server")
	}
}

func TestMapWhoEditsCost(t *testing.T) {
	s := serve(t, api.Options{})
	ann, bob := s.join("ann"), s.join("bob")
	s.want(s.claim(ann, false, alpha), 200)

	a := s.want(s.call("GET", "/v1/map", "", nil), 200)
	if a.Header.Get("Access-Control-Allow-Origin") != "*" {
		t.Fatal("GET /v1/map does not allow other origins")
	}
	if a.Body["trunk"] != s.rig.Repo.Trunk() || a.Body["branch"] != "main" || a.Body["seq"] != float64(s.rig.Log.Seq()) {
		t.Fatalf("map: %s", a.Raw)
	}
	held := 0
	for _, raw := range a.Body["entities"].([]any) {
		e := raw.(map[string]any)
		for _, member := range []string{"id", "path", "kind", "name", "start_line", "end_line", "sig_hash", "body_hash", "refs", "holder"} {
			if _, ok := e[member]; !ok {
				t.Fatalf("entity without %q: %v", member, e)
			}
		}
		if h, ok := e["holder"].(map[string]any); ok {
			held++
			if e["id"] != alpha || h["agent"] != "ann" {
				t.Fatalf("holder: %v", e)
			}
		}
	}
	if held != 1 || len(a.Body["edges"].([]any)) != 2 || len(a.Body["holders"].([]any)) != 1 || len(a.Body["agents"].([]any)) != 2 {
		t.Fatalf("map: %s", a.Raw)
	}
	if a := s.want(s.call("GET", "/v1/map?path=nowhere/", "", nil), 200); len(a.Body["entities"].([]any)) != 0 {
		t.Fatalf("map of an empty prefix: %s", a.Raw)
	}

	a = s.want(s.call("GET", "/v1/who?entity="+strings.ReplaceAll(alpha, "#", "%23"), "", nil), 200)
	if h := a.Body["holder"].(map[string]any); h["agent"] != "ann" || a.Body["entity"] != alpha {
		t.Fatalf("who: %s", a.Raw)
	}
	if a := s.want(s.call("GET", "/v1/who?entity="+strings.ReplaceAll(beta, "#", "%23"), "", nil), 200); a.Body["holder"] != nil {
		t.Fatalf("who has beta: %s", a.Raw)
	}
	if a := s.call("GET", "/v1/who", "", nil); a.Status != 400 {
		t.Fatalf("who without an entity: %d", a.Status)
	}

	edit := map[string]any{"path": "lib.toy", "entity": alpha, "added": 2, "removed": 1}
	if a := s.want(s.call("POST", "/v1/edits", ann, edit), 200); a.Body["allowed"] != true {
		t.Fatalf("edit by the holder: %s", a.Raw)
	}
	a = s.want(s.call("POST", "/v1/edits", bob, edit), 409)
	if e := a.Error(); e["code"] != "edit_blocked" || e["entity"] != alpha || e["holder"].(map[string]any)["agent"] != "ann" {
		t.Fatalf("edit by another agent: %s", a.Raw)
	}
	if a := s.want(s.call("POST", "/v1/edits", bob, map[string]any{"path": "lib.toy", "entity": beta}), 409); a.Error()["holder"] != nil {
		t.Fatalf("edit of a free entity: %s", a.Raw)
	}

	s.want(s.call("POST", "/v1/cost", ann, map[string]any{"input_tokens": 10, "output_tokens": 5, "micro_usd": 70, "wall_ms": 900}), 200)
	if a := s.call("POST", "/v1/cost", ann, `{"input_tokens":-1}`); a.Status != 400 {
		t.Fatalf("a negative counter: %d %s", a.Status, a.Raw)
	}
	if a := s.call("POST", "/v1/cost", ann, `{"input_tokens":9007199254740992}`); a.Status != 400 {
		t.Fatalf("a counter above 2^53-1: %d %s", a.Status, a.Raw)
	}
	evs := s.rig.Events(t, 0)
	sample := evs[len(evs)-1]
	if sample.Type != events.CostSample || sample.Agent != "ann" || sample.Data.(map[string]any)["micro_usd"] != float64(70) {
		t.Fatalf("cost.sample: %+v", sample)
	}

	a = s.want(s.call("GET", "/v1/healthz", "", nil), 200)
	if a.Body["ok"] != true || a.Body["trunk"] != s.rig.Repo.Trunk() || a.Body["seq"] != float64(s.rig.Log.Seq()) {
		t.Fatalf("healthz: %s", a.Raw)
	}
}

func TestLandAndReceipts(t *testing.T) {
	s := serve(t, api.Options{})
	ann := s.join("ann")
	wt := s.rig.Repo.Worktree("ann")

	// The intent ends up in the receipt. These characters are the ones a
	// careless JSON encoder rewrites, which would break the hash.
	intent := "make a < b && c > d" + string(rune(0x2028)) + "work"
	s.want(s.call("POST", "/v1/claims", ann, map[string]any{"entities": []string{alpha}, "intent": intent}), 200)

	wt.Edit("lib.toy", "return 1", "return BROKEN")
	a := s.want(s.call("POST", "/v1/lands", ann, map[string]any{"commit": wt.Commit("Break alpha")}), 422)
	e := a.Error()
	if e["code"] != "land_rejected" || e["reason"] != "check_failed" || !strings.Contains(str(e["log_tail"]), "found broken code") || e["timed_out"] != false {
		t.Fatalf("rejected: %s", a.Raw)
	}

	wt.Edit("lib.toy", "return BROKEN", "return 7")
	commit := wt.Commit("Change alpha")
	a = s.want(s.call("POST", "/v1/lands", ann, map[string]any{"commit": commit}), 200)
	rec := a.Body["receipt"].(map[string]any)
	if a.Body["landed"] != true || a.Body["trunk"] != s.rig.Repo.Trunk() || rec["trunk_after"] != a.Body["trunk"] {
		t.Fatalf("landed: %s", a.Raw)
	}
	if rec["seq"] != float64(1) || rec["agent"] != "ann" || rec["intent"] != intent || rec["rejected_before"] != float64(1) {
		t.Fatalf("receipt: %v", rec)
	}
	if released := a.Body["released"].([]any); len(released) != 1 || released[0] != alpha {
		t.Fatalf("released: %v", released)
	}

	for name, c := range map[string]struct {
		body   any
		status int
		code   string
	}{
		"no commit":        {map[string]any{}, 400, "bad_request"},
		"unknown commit":   {map[string]any{"commit": "0123456789abcdef0123456789abcdef01234567"}, 400, "bad_commit"},
		"already on trunk": {map[string]any{"commit": commit}, 400, "nothing_to_land"},
	} {
		if a := s.call("POST", "/v1/lands", ann, c.body); a.Status != c.status || a.Code() != c.code {
			t.Errorf("%s: %d %s", name, a.Status, a.Raw)
		}
	}

	// The key and the ledger from the API are enough to verify a receipt.
	a = s.want(s.call("GET", "/v1/pubkey", "", nil), 200)
	key, err := base64.StdEncoding.DecodeString(str(a.Body["public_key"]))
	if err != nil || len(key) != 32 || a.Body["alg"] != "ed25519" || a.Body["key_id"] != rec["key_id"] {
		t.Fatalf("pubkey: %s", a.Raw)
	}
	a = s.want(s.call("GET", "/v1/receipts", "", nil), 200)
	var ledger struct {
		Receipts []json.RawMessage `json:"receipts"`
	}
	if err := json.Unmarshal(a.Raw, &ledger); err != nil || len(ledger.Receipts) != 1 {
		t.Fatalf("receipts: %v %s", err, a.Raw)
	}
	if _, err := receipt.Verify(ledger.Receipts[0], key); err != nil {
		t.Fatalf("the receipt from GET /v1/receipts does not verify: %v\n%s", err, ledger.Receipts[0])
	}
	lines := s.want(s.call("GET", "/v1/receipts?format=jsonl", "", nil), 200)
	if !bytes.Equal(lines.Raw, append([]byte(ledger.Receipts[0]), '\n')) {
		t.Fatalf("the jsonl form differs from the JSON form:\n%s\n%s", lines.Raw, ledger.Receipts[0])
	}
	if _, err := receipt.VerifyChain(bytes.Split(bytes.TrimSpace(lines.Raw), []byte("\n")), key); err != nil {
		t.Fatalf("the ledger does not verify: %v", err)
	}
	if a := s.want(s.call("GET", "/v1/receipts?after=1", "", nil), 200); len(a.Body["receipts"].([]any)) != 0 {
		t.Fatalf("receipts after 1: %s", a.Raw)
	}
	if a := s.call("GET", "/v1/receipts?after=x", "", nil); a.Status != 400 {
		t.Fatalf("receipts after x: %d", a.Status)
	}
}

func TestRouting(t *testing.T) {
	s := serve(t, api.Options{})
	ann := s.join("ann")

	if a := s.call("GET", "/v1/nothing", "", nil); a.Status != 404 || a.Code() != "not_found" {
		t.Fatalf("unknown route: %d %s", a.Status, a.Raw)
	}
	a := s.call("PUT", "/v1/claims", ann, nil)
	if a.Status != 405 || a.Code() != "method_not_allowed" || a.Header.Get("Allow") != "POST, DELETE" {
		t.Fatalf("PUT /v1/claims: %d %q %s", a.Status, a.Header.Get("Allow"), a.Raw)
	}
	if a := s.call("DELETE", "/v1/agents/ann/extra", ann, nil); a.Status != 404 {
		t.Fatalf("a path below an agent: %d", a.Status)
	}
	if a := s.call("POST", "/v1/claims", ann, nil); a.Header.Get("Access-Control-Allow-Origin") != "" {
		t.Fatal("a POST route allows other origins")
	}
	// The MCP endpoint is not built. It says so instead of pretending.
	if a := s.call("POST", "/mcp", "", `{"jsonrpc":"2.0","id":1,"method":"tools/list"}`); a.Status != 501 || a.Code() != "not_implemented" {
		t.Fatalf("POST /mcp: %d %s", a.Status, a.Raw)
	}
	// Without a web app the root describes the service.
	if a := s.want(s.call("GET", "/", "", nil), 200); a.Body["name"] != "simon" {
		t.Fatalf("GET /: %s", a.Raw)
	}
	if a := s.call("GET", "/dashboard", "", nil); a.Status != 404 {
		t.Fatalf("GET /dashboard without a web app: %d", a.Status)
	}
}

func TestStaticWebApp(t *testing.T) {
	dir := t.TempDir()
	for path, content := range map[string]string{
		"index.html":    "<!doctype html><title>dibs</title>",
		"assets/app.js": "console.log('dibs')",
	} {
		full := filepath.Join(dir, path)
		if err := os.MkdirAll(filepath.Dir(full), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(full, []byte(content), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.WriteFile(filepath.Join(filepath.Dir(dir), "secret.txt"), []byte("secret"), 0o644); err != nil {
		t.Fatal(err)
	}
	s := serve(t, api.Options{Static: dir})

	for _, path := range []string{"/", "/map", "/map/", "/chart", "/compare", "/receipts", "/results", "/model"} {
		a := s.want(s.call("GET", path, "", nil), 200)
		if !strings.Contains(string(a.Raw), "<title>dibs</title>") || !strings.HasPrefix(a.Header.Get("Content-Type"), "text/html") {
			t.Errorf("GET %s did not serve the app: %q", path, a.Raw)
		}
	}
	if a := s.want(s.call("GET", "/assets/app.js", "", nil), 200); string(a.Raw) != "console.log('dibs')" {
		t.Fatalf("the script: %q", a.Raw)
	}
	// Without a 404.html, anything else is the JSON 404.
	for _, path := range []string{"/assets/missing.js", "/runs/42", "/assets", "/a/deep/route", "/wp-login.php"} {
		if a := s.call("GET", path, "", nil); a.Status != 404 || a.Code() != "not_found" {
			t.Errorf("GET %s: %d %s", path, a.Status, a.Raw)
		}
	}
	if a := s.call("GET", "/../secret.txt", "", nil); strings.Contains(string(a.Raw), "secret") && !strings.Contains(string(a.Raw), "no such") {
		t.Fatalf("a path outside the directory was served: %q", a.Raw)
	}
	if a := s.call("POST", "/", "", nil); a.Status != 405 {
		t.Fatalf("POST /: %d", a.Status)
	}
	// The API still answers under the web app, and its unknown paths are
	// JSON 404s, never a page.
	s.want(s.call("GET", "/v1/healthz", "", nil), 200)
	for _, path := range []string{"/v1/nope", "/v1"} {
		if a := s.call("GET", path, "", nil); a.Status != 404 || a.Code() != "not_found" {
			t.Errorf("GET %s: %d %s", path, a.Status, a.Raw)
		}
	}
}

// A build with its own 404 page and a page shell per route: unknown paths
// get that page with status 404, and client routes still get the app.
func TestStaticWebAppNotFoundPage(t *testing.T) {
	dir := t.TempDir()
	for path, content := range map[string]string{
		"index.html":     "<!doctype html><title>dibs</title>",
		"map/index.html": "<!doctype html><title>the map</title>",
		"404.html":       "<!doctype html><title>Not found</title>",
		"robots.txt":     "User-agent: *",
	} {
		full := filepath.Join(dir, path)
		if err := os.MkdirAll(filepath.Dir(full), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(full, []byte(content), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	s := serve(t, api.Options{Static: dir})
	for path, title := range map[string]string{
		"/": "dibs", "/model": "dibs", "/results/": "dibs", "/compare": "dibs", "/map": "the map", "/map/": "the map",
	} {
		a := s.want(s.call("GET", path, "", nil), 200)
		if !strings.Contains(string(a.Raw), "<title>"+title+"</title>") {
			t.Errorf("GET %s: %q", path, a.Raw)
		}
	}
	s.want(s.call("GET", "/robots.txt", "", nil), 200)
	for _, path := range []string{"/nope", "/map/extra", "/runs/42", "/assets/gone.js", "/.env"} {
		a := s.call("GET", path, "", nil)
		if a.Status != 404 || !strings.Contains(string(a.Raw), "<title>Not found</title>") || !strings.HasPrefix(a.Header.Get("Content-Type"), "text/html") {
			t.Errorf("GET %s: %d %q", path, a.Status, a.Raw)
		}
	}
	if a := s.call("HEAD", "/nope", "", nil); a.Status != 404 || len(a.Raw) != 0 {
		t.Errorf("HEAD /nope: %d %q", a.Status, a.Raw)
	}
	if a := s.call("GET", "/v1/nope", "", nil); a.Status != 404 || a.Code() != "not_found" {
		t.Errorf("GET /v1/nope: %d %s", a.Status, a.Raw)
	}
}

// stream is an open event stream.
type stream struct {
	t      *testing.T
	res    *http.Response
	lines  chan string
	cancel context.CancelFunc
}

func (s *service) stream(query string, header map[string]string) *stream {
	s.t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	req, err := http.NewRequestWithContext(ctx, "GET", s.url+"/v1/events"+query, nil)
	if err != nil {
		s.t.Fatal(err)
	}
	for k, v := range header {
		req.Header.Set(k, v)
	}
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		s.t.Fatal(err)
	}
	st := &stream{t: s.t, res: res, lines: make(chan string, 1024), cancel: cancel}
	s.t.Cleanup(st.close)
	go func() {
		defer close(st.lines)
		scanner := bufio.NewScanner(res.Body)
		scanner.Buffer(make([]byte, 1<<20), 1<<20)
		for scanner.Scan() {
			st.lines <- scanner.Text()
		}
	}()
	return st
}

func (st *stream) close() {
	st.cancel()
	st.res.Body.Close()
}

// line returns the next line of the stream, or false when the stream ended.
func (st *stream) line() (string, bool) {
	st.t.Helper()
	select {
	case line, ok := <-st.lines:
		return line, ok
	case <-time.After(30 * time.Second):
		st.t.Fatal("no line from the event stream in 30 seconds")
		return "", false
	}
}

// next returns the next event, skipping comments.
func (st *stream) next() events.Event {
	st.t.Helper()
	var id string
	for {
		line, ok := st.line()
		if !ok {
			st.t.Fatal("the event stream ended")
		}
		switch {
		case strings.HasPrefix(line, "id: "):
			id = strings.TrimPrefix(line, "id: ")
		case strings.HasPrefix(line, "data: "):
			var ev events.Event
			if err := json.Unmarshal([]byte(strings.TrimPrefix(line, "data: ")), &ev); err != nil {
				st.t.Fatalf("event data is not JSON: %v: %s", err, line)
			}
			if id != strconv.FormatUint(ev.Seq, 10) {
				st.t.Fatalf("event %d was sent with id %q", ev.Seq, id)
			}
			return ev
		case strings.HasPrefix(line, "event:"):
			st.t.Fatalf("the stream names its events, which hides them from EventSource.onmessage: %s", line)
		}
	}
}

func TestEventStream(t *testing.T) {
	s := serve(t, api.Options{Heartbeat: 20 * time.Millisecond})
	ann := s.join("ann")

	st := s.stream("", nil)
	if ct := st.res.Header.Get("Content-Type"); ct != "text/event-stream" {
		t.Fatalf("content type %q", ct)
	}
	if st.res.Header.Get("Access-Control-Allow-Origin") != "*" || st.res.Header.Get("Cache-Control") != "no-cache" {
		t.Fatalf("stream headers: %v", st.res.Header)
	}
	// A new reader gets the whole run from the start.
	if ev := st.next(); ev.Seq != 1 || ev.Type != events.RunStart {
		t.Fatalf("first event: %+v", ev)
	}
	if ev := st.next(); ev.Seq != 2 || ev.Type != events.AgentJoin || ev.Agent != "ann" {
		t.Fatalf("second event: %+v", ev)
	}

	// Then it gets what happens, as it happens.
	s.want(s.claim(ann, false, alpha, beta), 200)
	ev := st.next()
	if ev.Seq != 3 || ev.Type != events.ClaimGranted || len(ev.Entities) != 2 {
		t.Fatalf("live event: %+v", ev)
	}

	// An idle stream sends comment lines.
	for {
		line, ok := st.line()
		if !ok {
			t.Fatal("the stream ended while idle")
		}
		if line == ": heartbeat" {
			break
		}
	}

	// Events keep their order under load, without gaps.
	const burst = 300
	for i := 0; i < burst; i++ {
		s.rig.Log.Append(events.Edit, "ann", []string{alpha}, map[string]any{"n": i})
	}
	for want := uint64(4); want < 4+burst; want++ {
		if ev := st.next(); ev.Seq != want {
			t.Fatalf("got event %d, want %d", ev.Seq, want)
		}
	}

	// A reader resumes after the last event it saw, by query parameter or
	// by the header a browser sends when it reconnects.
	last := s.rig.Log.Seq()
	resumed := s.stream("?after="+strconv.FormatUint(last-1, 10), nil)
	if ev := resumed.next(); ev.Seq != last {
		t.Fatalf("resumed with ?after: got %d, want %d", ev.Seq, last)
	}
	header := s.stream("", map[string]string{"Last-Event-ID": strconv.FormatUint(last-2, 10)})
	if ev := header.next(); ev.Seq != last-1 {
		t.Fatalf("resumed with Last-Event-ID: got %d, want %d", ev.Seq, last-1)
	}
	if a := s.call("GET", "/v1/events?after=soon", "", nil); a.Status != 400 {
		t.Fatalf("after=soon: %d", a.Status)
	}

	// Closing the server ends the streams, so shutdown does not hang.
	s.api.Close()
	for {
		if _, ok := st.line(); !ok {
			break
		}
	}
}

// TestLazyExpiryOverHTTP has no ticker: the rig never calls Sweep. A read
// after a long pause must already show the lease gone, in the map and in
// the event stream.
func TestLazyExpiryOverHTTP(t *testing.T) {
	s := serve(t, api.Options{})
	ann := s.join("ann")
	s.want(s.claim(ann, false, alpha), 200)
	s.rig.Clock.Advance(10 * testrig.Lease)

	m := s.want(s.call("GET", "/v1/map", "", nil), 200)
	if holders, _ := m.Body["holders"].([]any); len(holders) != 0 {
		t.Fatalf("holders after the pause: %v", holders)
	}
	found := false
	for _, ev := range s.rig.Events(t, 0) {
		if ev.Type == events.ClaimExpired && ev.Agent == "ann" {
			found = true
		}
	}
	if !found {
		t.Fatal("no claim.expired event after a read past the lease")
	}
}

func TestStats(t *testing.T) {
	s := serve(t, api.Options{})
	ann, bob := s.join("ann"), s.join("bob")
	s.want(s.claim(ann, false, alpha), 200)
	s.want(s.claim(bob, false, alpha), 409)
	s.rig.Clock.Advance(1500 * time.Millisecond)
	s.want(s.claim(bob, false, beta), 200)

	a := s.want(s.call("GET", "/v1/stats", "", nil), 200)
	if a.Header.Get("Access-Control-Allow-Origin") != "*" {
		t.Fatal("stats is not readable from another origin")
	}
	agents, _ := a.Body["agents"].([]any)
	if len(agents) != 2 {
		t.Fatalf("agents: %s", a.Raw)
	}
	b, _ := agents[1].(map[string]any)
	if b["agent"] != "bob" || b["blocked_ms"] != float64(1500) || b["blocked_spells"] != float64(1) || b["denials"] != float64(1) {
		t.Fatalf("bob: %v", b)
	}
	for _, key := range []string{"seq", "at", "blocked_ms", "queue_wait_ms", "check_ms", "landed", "rejected", "landings"} {
		if _, ok := a.Body[key]; !ok {
			t.Fatalf("stats has no %q: %s", key, a.Raw)
		}
	}
}

func TestDenialReasonAndBudgetRoute(t *testing.T) {
	s := serve(t, api.Options{})
	ann, bob := s.join("ann"), s.join("bob")
	s.want(s.claim(ann, false, alpha), 200)
	if e := s.want(s.claim(bob, false, alpha), 409).Error(); e["reason"] != "conflict" {
		t.Fatalf("denial: %v", e)
	}
	b := s.want(s.call("GET", "/v1/budget", "", nil), 200)
	if b.Body["budget_micro_usd"] != float64(0) || b.Body["exhausted"] != false {
		t.Fatalf("budget: %s", b.Raw)
	}
}

func TestMapQueries(t *testing.T) {
	s := serve(t, api.Options{})
	ann := s.join("ann")
	s.want(s.claim(ann, false, alpha), 200)

	a := s.want(s.call("GET", "/v1/map?name=beta", "", nil), 200)
	if es := a.Body["entities"].([]any); len(es) != 1 || es[0].(map[string]any)["id"] != beta {
		t.Fatalf("map?name=beta: %s", a.Raw)
	}
	a = s.want(s.call("GET", "/v1/map?held=1", "", nil), 200)
	if es := a.Body["entities"].([]any); len(es) != 1 || es[0].(map[string]any)["id"] != alpha {
		t.Fatalf("map?held=1: %s", a.Raw)
	}
	if a := s.want(s.call("GET", "/v1/map?held=maybe", "", nil), 400); a.Code() != "bad_request" {
		t.Fatalf("map?held=maybe: %s", a.Raw)
	}
}
