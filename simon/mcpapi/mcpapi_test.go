package mcpapi_test

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/modelcontextprotocol/go-sdk/mcp"

	"github.com/KarthikSubramanian07/Dibs/simon/api"
	"github.com/KarthikSubramanian07/Dibs/simon/internal/testrig"
	"github.com/KarthikSubramanian07/Dibs/simon/mcpapi"
)

// bearer adds the agent's token to every request of an MCP client.
type bearer struct{ token string }

func (b bearer) RoundTrip(r *http.Request) (*http.Response, error) {
	r = r.Clone(r.Context())
	if b.token != "" {
		r.Header.Set("Authorization", "Bearer "+b.token)
	}
	return http.DefaultTransport.RoundTrip(r)
}

func connect(t *testing.T, url, token string) *mcp.ClientSession {
	t.Helper()
	client := mcp.NewClient(&mcp.Implementation{Name: "test", Version: "v0"}, nil)
	session, err := client.Connect(context.Background(), &mcp.StreamableClientTransport{
		Endpoint: url + "/mcp", HTTPClient: &http.Client{Transport: bearer{token}},
	}, nil)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { session.Close() })
	return session
}

func call(t *testing.T, s *mcp.ClientSession, tool string, args any) (map[string]any, bool) {
	t.Helper()
	res, err := s.CallTool(context.Background(), &mcp.CallToolParams{Name: tool, Arguments: args})
	if err != nil {
		t.Fatalf("%s: %v", tool, err)
	}
	if res.IsError {
		return nil, true
	}
	raw, _ := json.Marshal(res.StructuredContent)
	var out map[string]any
	if err := json.Unmarshal(raw, &out); err != nil {
		t.Fatal(err)
	}
	return out, false
}

func TestTools(t *testing.T) {
	r := testrig.New(t, nil, nil)
	server := httptest.NewServer(api.New(r.Coord, api.Options{Events: r.Log, MCP: mcpapi.Handler(r.Coord, "test")}))
	// Cleanups run last first: the sessions close before the server
	// waits for its connections.
	t.Cleanup(server.Close)
	ann, err := r.Coord.Join("ann", "m")
	if err != nil {
		t.Fatal(err)
	}
	bob, err := r.Coord.Join("bob", "m")
	if err != nil {
		t.Fatal(err)
	}

	anon := connect(t, server.URL, "")
	tools, err := anon.ListTools(context.Background(), nil)
	if err != nil {
		t.Fatal(err)
	}
	names := map[string]bool{}
	for _, tool := range tools.Tools {
		names[tool.Name] = true
	}
	for _, want := range []string{"dibs_map", "dibs_call", "dibs_release", "dibs_who", "dibs_land"} {
		if !names[want] {
			t.Fatalf("no tool %s: %v", want, names)
		}
	}
	if m, _ := call(t, anon, "dibs_map", map[string]any{}); m["trunk"] != r.Repo.Trunk() {
		t.Fatalf("map: %v", m)
	}
	if _, isErr := call(t, anon, "dibs_call", map[string]any{"entities": []string{testrig.Alpha}, "intent": "x"}); !isErr {
		t.Fatal("a call without a token was accepted")
	}

	a, b := connect(t, server.URL, ann.Token), connect(t, server.URL, bob.Token)
	if out, _ := call(t, a, "dibs_call", map[string]any{"entities": []string{testrig.Alpha}, "intent": "change alpha"}); out["granted"] != true {
		t.Fatalf("ann's call: %v", out)
	}
	out, _ := call(t, b, "dibs_call", map[string]any{"entities": []string{testrig.Alpha}, "intent": "also alpha"})
	if out["granted"] != false || out["reason"] != "conflict" {
		t.Fatalf("bob's call: %v", out)
	}
	if w, _ := call(t, b, "dibs_who", map[string]any{"entity": testrig.Alpha}); w["holder"].(map[string]any)["agent"] != "ann" {
		t.Fatalf("who: %v", w)
	}

	wt := r.Repo.Worktree("ann")
	wt.Edit("lib.toy", "return 1", "return 100")
	landed, _ := call(t, a, "dibs_land", map[string]any{"commit": wt.Commit("Change alpha")})
	if landed["landed"] != true || landed["receipt"] != float64(1) {
		t.Fatalf("land: %v", landed)
	}
	wt.Edit("lib.toy", "return 100", "return 101")
	rejected, _ := call(t, a, "dibs_land", map[string]any{"commit": wt.Commit("Without dibs")})
	if rejected["landed"] != false || rejected["rejection"].(map[string]any)["reason"] != "unclaimed" {
		t.Fatalf("rejection: %v", rejected)
	}
	call(t, b, "dibs_call", map[string]any{"entities": []string{testrig.Beta}, "intent": "beta"})
	if rel, _ := call(t, b, "dibs_release", map[string]any{"entities": []string{testrig.Beta}}); len(rel["released"].([]any)) != 1 {
		t.Fatalf("release: %v", rel)
	}
}

// A push moves the trunk without the gate. The map tool must show the new
// trunk, as GET /v1/map does.
func TestMapFollowsATrunkMovedOutsideTheGate(t *testing.T) {
	r := testrig.New(t, nil, nil)
	server := httptest.NewServer(api.New(r.Coord, api.Options{Events: r.Log, MCP: mcpapi.Handler(r.Coord, "test")}))
	t.Cleanup(server.Close)
	wt := r.Repo.Worktree("pusher")
	wt.Edit("lib.toy", "return 1", "return 7")
	pushed := wt.Commit("Change alpha outside the gate")
	r.Repo.Git("update-ref", "refs/heads/main", pushed, r.Repo.Trunk())

	m, _ := call(t, connect(t, server.URL, ""), "dibs_map", map[string]any{})
	if m["trunk"] != pushed || m["index_rev"] != pushed {
		t.Fatalf("the map shows trunk %v (index %v), want %s", m["trunk"], m["index_rev"], pushed)
	}
}
