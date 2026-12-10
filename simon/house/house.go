package house

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/KarthikSubramanian07/Dibs/simon/coord"
	"github.com/KarthikSubramanian07/Dibs/simon/entity"
)

// Limits are the house rules for visitors.
type Limits struct {
	// RequestsPerSecond and Burst bound the /v1 requests of one client
	// address. Zero rate means no limit.
	RequestsPerSecond float64 `json:"requests_per_second"`
	Burst             int     `json:"burst"`
	// MaxVisitors is how many visitors may be joined at once.
	MaxVisitors int `json:"max_visitors"`
	// MaxStreamsPerClient bounds open event streams per client address.
	MaxStreamsPerClient int `json:"max_streams_per_client"`
	// VisitorIdle is how long a visitor may stay silent before the house
	// makes it leave, which releases its claims.
	VisitorIdle time.Duration `json:"-"`
	// VisitorLandEvery is the least time between two landings of one
	// visitor.
	VisitorLandEvery time.Duration `json:"-"`
	// TrustProxy reads the client address from X-Forwarded-For.
	TrustProxy bool `json:"-"`
}

// DefaultLimits suit a small public demo.
var DefaultLimits = Limits{
	RequestsPerSecond: 5, Burst: 30, MaxVisitors: 40, MaxStreamsPerClient: 4,
	VisitorIdle: 10 * time.Minute, VisitorLandEvery: 10 * time.Second, TrustProxy: true,
}

// House is the HTTP handler of house mode. It answers the house's own
// routes and applies the house rules, and hands everything else to the
// coordinator's API, which also serves the web app.
type House struct {
	c      *coord.Coordinator
	api    http.Handler
	bench  *Bench
	runs   []*Run
	byID   map[string]*Run
	bots   []string
	limits Limits
	limit  *limiter
	logger *slog.Logger

	mu       sync.Mutex
	lastLand map[string]time.Time
}

// New builds the handler. bots are the names of the scripted agents.
func New(c *coord.Coordinator, api http.Handler, bench *Bench, runs []*Run, bots []string, limits Limits, logger *slog.Logger) *House {
	h := &House{
		c: c, api: api, bench: bench, runs: runs, byID: map[string]*Run{}, bots: bots,
		limits: limits, limit: newLimiter(limits.RequestsPerSecond, limits.Burst), logger: logger,
		lastLand: map[string]time.Time{},
	}
	for _, r := range runs {
		h.byID[r.ID] = r
	}
	return h
}

// Reap makes idle visitors leave, until ctx is done.
func (h *House) Reap(ctx context.Context, every time.Duration) {
	t := time.NewTicker(every)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case now := <-t.C:
			h.ReapNow(now)
		}
	}
}

// ReapNow makes visitors that were idle for VisitorIdle leave.
func (h *House) ReapNow(now time.Time) {
	for _, name := range h.c.Idle(now.Add(-h.limits.VisitorIdle)) {
		if _, err := h.c.Leave(name); err == nil && h.logger != nil {
			h.logger.Info("idle visitor removed", "agent", name)
		}
	}
	h.limit.prune(now.Add(-10 * time.Minute))
	h.mu.Lock()
	for name, at := range h.lastLand {
		if at.Before(now.Add(-time.Hour)) {
			delete(h.lastLand, name)
		}
	}
	h.mu.Unlock()
}

func fail(w http.ResponseWriter, status int, code, message string) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(map[string]any{"error": map[string]any{"code": code, "message": message}})
}

func reply(w http.ResponseWriter, body any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Access-Control-Allow-Origin", "*")
	enc := json.NewEncoder(w)
	enc.SetEscapeHTML(false)
	_ = enc.Encode(body)
}

// ServeHTTP applies the house rules and routes a request.
func (h *House) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	p := r.URL.Path
	if !strings.HasPrefix(p, "/v1/") && p != "/mcp" {
		h.api.ServeHTTP(w, r) // the web app
		return
	}
	client := clientAddress(r, h.limits.TrustProxy)
	if ok, wait := h.limit.allow(client, time.Now()); !ok {
		w.Header().Set("Retry-After", strconv.Itoa(int(wait.Seconds())+1))
		fail(w, http.StatusTooManyRequests, "rate_limited", "too many requests from this address, slow down")
		return
	}
	switch {
	case p == "/v1/house" && r.Method == http.MethodGet:
		h.info(w)
	case p == "/v1/runs" && r.Method == http.MethodGet:
		h.listRuns(w)
	case strings.HasPrefix(p, "/v1/runs/") && r.Method == http.MethodGet:
		h.run(w, r, strings.TrimPrefix(p, "/v1/runs/"))
	case p == "/v1/house/land" && r.Method == http.MethodPost:
		h.land(w, r)
	case p == "/v1/agents" && r.Method == http.MethodPost:
		h.join(w, r)
	case (p == "/v1/lands" || p == "/v1/cost") && r.Method == http.MethodPost:
		fail(w, http.StatusForbidden, "house_rule", "visitors do not send commits or costs to the house; use POST /v1/house/land and the house writes the change")
	case p == "/v1/events" && r.Method == http.MethodGet:
		if !h.limit.openStream(client, h.limits.MaxStreamsPerClient) {
			fail(w, http.StatusTooManyRequests, "rate_limited", "too many open event streams from this address")
			return
		}
		defer h.limit.closeStream(client)
		h.api.ServeHTTP(w, r)
	default:
		h.api.ServeHTTP(w, r)
	}
}

// join applies the house rules to a join: the names of the bots are
// reserved, and the house holds a limited number of visitors.
func (h *House) join(w http.ResponseWriter, r *http.Request) {
	body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, 1<<16))
	if err != nil {
		fail(w, http.StatusRequestEntityTooLarge, "bad_request", "the request body is too large")
		return
	}
	var req struct {
		Name string `json:"name"`
	}
	_ = json.Unmarshal(body, &req)
	if strings.HasPrefix(strings.ToLower(req.Name), "house-") {
		fail(w, http.StatusForbidden, "house_rule", `names that start with "house-" belong to the scripted house bots`)
		return
	}
	visitors := 0
	for _, a := range h.c.Agents() {
		if !a.Scripted {
			visitors++
		}
	}
	if h.limits.MaxVisitors > 0 && visitors >= h.limits.MaxVisitors {
		w.Header().Set("Retry-After", "60")
		fail(w, http.StatusServiceUnavailable, "house_full", "the house is full, try again in a few minutes")
		return
	}
	r.Body = io.NopCloser(bytes.NewReader(body))
	r.ContentLength = int64(len(body))
	h.api.ServeHTTP(w, r)
}

// land writes a change for a visitor and takes it through the gate. The
// visitor names a function or variable it holds dibs on; the house counts
// up the _revision counter in it (see Bump), commits that as the visitor
// and lands it.
// The answer is the answer of POST /v1/lands.
func (h *House) land(w http.ResponseWriter, r *http.Request) {
	token, _ := strings.CutPrefix(r.Header.Get("Authorization"), "Bearer ")
	agent, ok := h.c.Authenticate(strings.TrimSpace(token))
	if !ok {
		fail(w, http.StatusUnauthorized, "unauthorized", "send the bearer token from POST /v1/agents")
		return
	}
	var req struct {
		Entity string `json:"entity"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1<<16)).Decode(&req); err != nil || req.Entity == "" {
		fail(w, http.StatusBadRequest, "bad_request", `send {"entity": "<a function or variable you hold dibs on>"}`)
		return
	}
	if entity.IsFile(req.Entity) {
		fail(w, http.StatusBadRequest, "bad_request", "name a function or a variable, not a whole file")
		return
	}
	who, err := h.c.Who(req.Entity)
	if err != nil {
		fail(w, http.StatusBadRequest, "bad_request", err.Error())
		return
	}
	if who.Holder == nil || who.Holder.Agent != agent {
		fail(w, http.StatusConflict, "no_dibs", "call dibs on "+req.Entity+" first; the gate lands only what you hold")
		return
	}

	m := h.c.Map("")
	e, found := find(m, req.Entity)
	if !found || m.IndexRev != m.Trunk {
		fail(w, http.StatusConflict, "not_in_index", req.Entity+" is not in the index of the trunk")
		return
	}
	if !Editable(e.Kind) {
		fail(w, http.StatusBadRequest, "bad_request", "the house only writes changes to functions, methods and variables")
		return
	}
	now := time.Now()
	h.mu.Lock()
	if last, ok := h.lastLand[agent]; ok && now.Sub(last) < h.limits.VisitorLandEvery {
		h.mu.Unlock()
		w.Header().Set("Retry-After", strconv.Itoa(int((h.limits.VisitorLandEvery-now.Sub(last)).Seconds())+1))
		fail(w, http.StatusTooManyRequests, "rate_limited", "one landing every "+h.limits.VisitorLandEvery.String()+" per visitor")
		return
	}
	h.lastLand[agent] = now
	h.mu.Unlock()
	if _, err := h.c.Edit(agent, e.Path, e.ID, 1, 0); err != nil {
		fail(w, http.StatusInternalServerError, "internal", err.Error())
		return
	}
	commit, err := h.bench.Change(r.Context(), agent, e, m.Trunk)
	if err != nil {
		fail(w, http.StatusInternalServerError, "internal", "the house could not write the change: "+err.Error())
		return
	}
	// The landing itself goes through the ordinary route, so the answer
	// has exactly the shape of POST /v1/lands.
	inner, _ := json.Marshal(map[string]any{"commit": commit})
	sub := r.Clone(r.Context())
	sub.URL.Path = "/v1/lands"
	sub.Body = io.NopCloser(bytes.NewReader(inner))
	sub.ContentLength = int64(len(inner))
	h.api.ServeHTTP(w, sub)
}

// Info is the answer of GET /v1/house.
type Info struct {
	Mode            string   `json:"mode"`
	ResetsOnRestart bool     `json:"resets_on_restart"`
	Bots            []string `json:"scripted_bots"`
	BotModel        string   `json:"bot_model"`
	Sandbox         struct {
		Repo   string   `json:"repo"`
		Branch string   `json:"branch"`
		Files  []string `json:"files"`
	} `json:"sandbox"`
	Limits struct {
		Limits
		VisitorIdleMS      int64 `json:"visitor_idle_ms"`
		VisitorLandEveryMS int64 `json:"visitor_land_every_ms"`
		LeaseMS            int64 `json:"lease_ms"`
	} `json:"limits"`
	VisitorsCan []string `json:"visitors_can"`
	Runs        int      `json:"runs"`
}

func (h *House) info(w http.ResponseWriter) {
	var in Info
	in.Mode, in.ResetsOnRestart, in.Bots, in.BotModel, in.Runs = "house", true, append([]string{}, h.bots...), BotModel, len(h.runs)
	in.Sandbox.Repo, in.Sandbox.Branch = "sandbox", h.c.Config().Branch
	for path := range SandboxFiles {
		in.Sandbox.Files = append(in.Sandbox.Files, path)
	}
	sort.Strings(in.Sandbox.Files)
	in.Limits.Limits = h.limits
	in.Limits.VisitorIdleMS = h.limits.VisitorIdle.Milliseconds()
	in.Limits.VisitorLandEveryMS = h.limits.VisitorLandEvery.Milliseconds()
	in.Limits.LeaseMS = h.c.Config().LeaseMS
	in.VisitorsCan = []string{
		"POST /v1/agents to join (names starting with house- are reserved)",
		"POST /v1/claims and DELETE /v1/claims to call and release dibs",
		"GET /v1/map, /v1/who, /v1/events, /v1/stats, /v1/receipts to watch",
		"POST /v1/edits to report an edit",
		"POST /v1/house/land {entity} to have the house write a change to a function or variable you hold and land it",
	}
	reply(w, in)
}

func (h *House) listRuns(w http.ResponseWriter) {
	runs := make([]*Run, len(h.runs))
	copy(runs, h.runs)
	reply(w, map[string]any{"runs": runs})
}

func (h *House) run(w http.ResponseWriter, r *http.Request, rest string) {
	id, sub, _ := strings.Cut(rest, "/")
	run := h.byID[id]
	if run == nil {
		fail(w, http.StatusNotFound, "not_found", "no recorded run "+id)
		return
	}
	switch sub {
	case "":
		reply(w, struct {
			*Run
			Stats any `json:"stats"`
		}{run, run.Stats})
	case "events":
		w.Header().Set("Content-Type", "application/x-ndjson; charset=utf-8")
		w.Header().Set("Access-Control-Allow-Origin", "*")
		w.Header().Set("Cache-Control", "public, max-age=300")
		http.ServeFile(w, r, run.path)
	default:
		fail(w, http.StatusNotFound, "not_found", "no such route: "+r.URL.Path)
	}
}
