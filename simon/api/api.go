// Package api is the HTTP face of simon: the routes of PROTOCOL section 9
// over a coord.Coordinator.
//
// Every response is JSON. Errors have one shape,
//
//	{"error": {"code": "...", "message": "...", ...}}
//
// where code is stable and meant for programs, message is meant for people
// and further members carry the details of that error.
package api

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"log/slog"
	"net/http"
	"os"
	"path"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/KarthikSubramanian07/Dibs/simon/claims"
	"github.com/KarthikSubramanian07/Dibs/simon/coord"
	"github.com/KarthikSubramanian07/Dibs/simon/events"
	"github.com/KarthikSubramanian07/Dibs/simon/gate"
	"github.com/KarthikSubramanian07/Dibs/simon/receipt"
)

// maxBody bounds a request body. The largest legitimate one is a claim for
// a few hundred entities.
const maxBody = 1 << 20

// Options configures the HTTP layer.
type Options struct {
	// Events is the log that GET /v1/events streams.
	Events *events.Log
	// Heartbeat is how often an idle event stream sends a comment line to
	// keep proxies from closing it. Zero means 15 seconds.
	Heartbeat time.Duration
	// Static is a directory with a built web app to serve at /. Files
	// are served as they are, the routes in ClientRoutes get index.html,
	// and any other path gets 404.html with status 404. Empty means no
	// web app.
	Static string
	// Logger receives one line for every request the server itself failed
	// on. Nil means none.
	Logger *slog.Logger
	// MCP serves /mcp, the Model Context Protocol endpoint. Nil answers
	// 501, which is what house mode does: visitors do not land commits.
	MCP http.Handler
	// Version and Commit identify the build in /v1/healthz. Mode is
	// "standard" or "house".
	Version string
	Commit  string
	Mode    string
}

// Healthz is the answer of GET /v1/healthz: the coordinator's health and
// setup, and which build of simon is answering.
type Healthz struct {
	coord.Health
	Version string `json:"version"`
	Commit  string `json:"commit"`
	Mode    string `json:"mode"`
	Started string `json:"started"`
	// UptimeMS is the time since the server started, by the wall clock.
	UptimeMS int64 `json:"uptime_ms"`
}

// Server is the HTTP handler.
type Server struct {
	c      *coord.Coordinator
	opts   Options
	routes []route

	closeOnce sync.Once
	closed    chan struct{}
	started   time.Time

	zipped sync.Map // file name to *gzipped
}

type handler func(w http.ResponseWriter, r *http.Request, agent string)

type route struct {
	method string
	path   string // a trailing "/{agent}" matches one path segment
	auth   bool
	handle handler
}

// New returns the handler for a coordinator.
func New(c *coord.Coordinator, opts Options) *Server {
	if opts.Heartbeat <= 0 {
		opts.Heartbeat = 15 * time.Second
	}
	if opts.Version == "" {
		opts.Version = "dev"
	}
	if opts.Commit == "" {
		opts.Commit = "unknown"
	}
	if opts.Mode == "" {
		opts.Mode = "standard"
	}
	s := &Server{c: c, opts: opts, closed: make(chan struct{}), started: time.Now()}
	s.routes = []route{
		{http.MethodPost, "/v1/agents", false, s.join},
		{http.MethodDelete, "/v1/agents/{agent}", true, s.leave},
		{http.MethodGet, "/v1/map", false, s.seatingChart},
		{http.MethodGet, "/v1/who", false, s.who},
		{http.MethodPost, "/v1/claims", true, s.claim},
		{http.MethodDelete, "/v1/claims", true, s.release},
		{http.MethodPost, "/v1/lands", true, s.land},
		{http.MethodPost, "/v1/cost", true, s.cost},
		{http.MethodPost, "/v1/edits", true, s.edit},
		{http.MethodGet, "/v1/receipts", false, s.receipts},
		{http.MethodGet, "/v1/pubkey", false, s.pubkey},
		{http.MethodGet, "/v1/events", false, s.stream},
		{http.MethodGet, "/v1/healthz", false, s.healthz},
		{http.MethodGet, "/v1/stats", false, s.stats},
		{http.MethodGet, "/v1/budget", false, s.budget},
		// The seam for the Model Context Protocol endpoint. Its tools are
		// the methods of coord.Coordinator, the same ones the handlers in
		// this file call. Until it is written the route answers 501.
		{http.MethodPost, "/mcp", false, s.mcp},
	}
	return s
}

// Close ends every open event stream and long poll, so that a graceful
// shutdown of the HTTP server does not wait for them.
func (s *Server) Close() {
	s.closeOnce.Do(func() { close(s.closed) })
}

// ServeHTTP routes a request.
func (s *Server) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if r.URL.Path != "/mcp" && r.URL.Path != "/v1" && !strings.HasPrefix(r.URL.Path, "/v1/") {
		s.static(w, r)
		return
	}
	if r.URL.Path == "/mcp" && s.opts.MCP != nil {
		// The tools sweep and authenticate on their own. A GET is a
		// stream that stays open; it ends with the server, like the event
		// streams, so that a graceful shutdown does not wait for it.
		if r.Method == http.MethodGet {
			ctx, cancel := s.untilClosed(r)
			defer cancel()
			r = r.WithContext(ctx)
		}
		s.opts.MCP.ServeHTTP(w, r)
		return
	}
	// Leases are judged against the clock on every request. A host that
	// pauses the process between requests runs no ticker in the meantime,
	// so the first request after a pause is where an expiry is noticed,
	// and it has to be noticed before anything is read or decided.
	s.c.Sweep()
	var allowed []string
	for _, rt := range s.routes {
		param, ok := match(rt.path, r.URL.Path)
		if !ok {
			continue
		}
		if rt.method != r.Method {
			allowed = append(allowed, rt.method)
			continue
		}
		if rt.method == http.MethodGet {
			// The dashboard may be served from another origin. Reads
			// are public, so any origin may make them.
			w.Header().Set("Access-Control-Allow-Origin", "*")
		}
		agent := ""
		if rt.auth {
			var authed bool
			if agent, authed = s.authenticate(r); !authed {
				w.Header().Set("WWW-Authenticate", `Bearer realm="simon"`)
				s.fail(w, r, http.StatusUnauthorized, "unauthorized", "send the bearer token from POST /v1/agents", nil)
				return
			}
			if param != "" && param != agent {
				s.fail(w, r, http.StatusForbidden, "forbidden", "the token belongs to another agent", nil)
				return
			}
		}
		rt.handle(w, r, agent)
		return
	}
	if len(allowed) > 0 {
		w.Header().Set("Allow", strings.Join(allowed, ", "))
		s.fail(w, r, http.StatusMethodNotAllowed, "method_not_allowed", r.Method+" is not supported on "+r.URL.Path, nil)
		return
	}
	s.fail(w, r, http.StatusNotFound, "not_found", "no such route: "+r.URL.Path, nil)
}

// match compares a request path with a route pattern and returns the value
// of the pattern's parameter, if it has one.
func match(pattern, urlPath string) (param string, ok bool) {
	prefix, found := strings.CutSuffix(pattern, "{agent}")
	if !found {
		return "", pattern == urlPath
	}
	param, ok = strings.CutPrefix(urlPath, prefix)
	return param, ok && param != "" && !strings.Contains(param, "/")
}

func (s *Server) authenticate(r *http.Request) (string, bool) {
	token, ok := strings.CutPrefix(r.Header.Get("Authorization"), "Bearer ")
	if !ok || token == "" {
		return "", false
	}
	return s.c.Authenticate(strings.TrimSpace(token))
}

// reply writes a JSON response.
func reply(w http.ResponseWriter, status int, body any) {
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(body); err != nil {
		http.Error(w, `{"error":{"code":"internal","message":"could not encode the response"}}`, http.StatusInternalServerError)
		return
	}
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_, _ = w.Write(buf.Bytes())
}

// fail writes an error in the one shape every error has.
func (s *Server) fail(w http.ResponseWriter, r *http.Request, status int, code, message string, details map[string]any) {
	body := map[string]any{"code": code, "message": message}
	for k, v := range details {
		body[k] = v
	}
	// 501 is an honest answer about a route that is not built, not a
	// failure of the server.
	if s.opts.Logger != nil && status >= 500 && status != http.StatusNotImplemented {
		s.opts.Logger.Error("request failed", "method", r.Method, "path", r.URL.Path, "status", status, "error", message)
	}
	reply(w, status, map[string]any{"error": body})
}

// failWith maps an error from the coordinator to a response.
func (s *Server) failWith(w http.ResponseWriter, r *http.Request, err error) {
	var refused *coord.Error
	switch {
	case errors.As(err, &refused):
		status := http.StatusBadRequest
		switch refused.Code {
		case coord.AgentExists, coord.LandingInProgress, coord.RequestWithdrawn:
			status = http.StatusConflict
		}
		s.fail(w, r, status, refused.Code, refused.Message, nil)
	default:
		s.fail(w, r, http.StatusInternalServerError, "internal", err.Error(), nil)
	}
}

// decode reads a JSON request body. Unknown members are ignored, so that a
// newer client can talk to an older server.
func (s *Server) decode(w http.ResponseWriter, r *http.Request, into any) bool {
	data, err := io.ReadAll(http.MaxBytesReader(w, r.Body, maxBody))
	if err != nil {
		s.fail(w, r, http.StatusRequestEntityTooLarge, "bad_request", "the request body is too large or could not be read", nil)
		return false
	}
	if len(bytes.TrimSpace(data)) == 0 {
		data = []byte("{}")
	}
	if err := json.Unmarshal(data, into); err != nil {
		s.fail(w, r, http.StatusBadRequest, "bad_request", "the request body is not the expected JSON: "+err.Error(), nil)
		return false
	}
	return true
}

func (s *Server) join(w http.ResponseWriter, r *http.Request, _ string) {
	var req struct {
		Name  string `json:"name"`
		Model string `json:"model"`
	}
	if !s.decode(w, r, &req) {
		return
	}
	joined, err := s.c.Join(req.Name, req.Model)
	if err != nil {
		s.failWith(w, r, err)
		return
	}
	reply(w, http.StatusOK, joined)
}

func (s *Server) leave(w http.ResponseWriter, r *http.Request, agent string) {
	released, err := s.c.Leave(agent)
	if err != nil {
		s.failWith(w, r, err)
		return
	}
	reply(w, http.StatusOK, map[string]any{"left": agent, "released": list(released)})
}

func (s *Server) seatingChart(w http.ResponseWriter, r *http.Request, _ string) {
	q := r.URL.Query()
	held := false
	switch q.Get("held") {
	case "", "0", "false":
	case "1", "true":
		held = true
	default:
		s.fail(w, r, http.StatusBadRequest, "bad_request", "held is 1 or 0", nil)
		return
	}
	s.c.Follow(r.Context())
	reply(w, http.StatusOK, s.c.MapOf(coord.MapQuery{Path: q.Get("path"), Name: q.Get("name"), Held: held}))
}

func (s *Server) who(w http.ResponseWriter, r *http.Request, _ string) {
	who, err := s.c.Who(r.URL.Query().Get("entity"))
	if err != nil {
		s.failWith(w, r, err)
		return
	}
	reply(w, http.StatusOK, who)
}

func (s *Server) claim(w http.ResponseWriter, r *http.Request, agent string) {
	var req struct {
		Entities []string `json:"entities"`
		Intent   string   `json:"intent"`
		Wait     bool     `json:"wait"`
		// WaitMS is an extension to the protocol: with wait, hold the
		// request open for up to this long in case the claim comes
		// through, and answer 200 instead of 202 if it does.
		WaitMS int64 `json:"wait_ms"`
	}
	if !s.decode(w, r, &req) {
		return
	}
	ctx, cancel := s.untilClosed(r)
	defer cancel()
	res, err := s.c.Claim(ctx, agent, req.Entities, req.Intent, req.Wait, time.Duration(max(req.WaitMS, 0))*time.Millisecond)
	if err != nil {
		s.failWith(w, r, err)
		return
	}
	switch res.Outcome {
	case claims.Granted:
		reply(w, http.StatusOK, map[string]any{
			"granted": true, "agent": agent, "entities": res.Entities,
			"trunk": res.Trunk, "index_rev": res.IndexRev,
			"lease_ms": res.LeaseMS, "expires": res.Expires, "headsup": res.HeadsUp,
		})
	case claims.Queued:
		reply(w, http.StatusAccepted, map[string]any{
			"queued": true, "agent": agent, "position": res.Position,
			"holders": res.Holders, "lease_ms": res.LeaseMS,
		})
	default:
		message := "another agent has dibs on what you asked for"
		if res.Reason == coord.BudgetExhausted {
			message = "the run has spent its budget, no new claims"
		}
		s.fail(w, r, http.StatusConflict, "claim_denied", message, map[string]any{
			"reason": res.Reason, "holders": res.Holders, "suggestions": res.Suggestions,
		})
	}
}

func (s *Server) release(w http.ResponseWriter, r *http.Request, agent string) {
	var req struct {
		Entities []string `json:"entities"`
	}
	if !s.decode(w, r, &req) {
		return
	}
	released, err := s.c.Release(agent, req.Entities)
	if err != nil {
		s.failWith(w, r, err)
		return
	}
	reply(w, http.StatusOK, map[string]any{"released": released})
}

func (s *Server) land(w http.ResponseWriter, r *http.Request, agent string) {
	var req struct {
		Commit string `json:"commit"`
		Keep   bool   `json:"keep"`
	}
	if !s.decode(w, r, &req) {
		return
	}
	landed, err := s.c.Land(r.Context(), agent, req.Commit, req.Keep)
	var rejection *gate.Rejection
	switch {
	case err == nil:
		reply(w, http.StatusOK, map[string]any{
			"landed": true, "trunk": landed.Receipt.TrunkAfter,
			"receipt": landed.Receipt, "released": list(landed.Released),
			"queue_wait_ms": landed.QueueWaitMS, "check_ms": landed.CheckMS, "gate_ms": landed.GateMS,
		})
	case errors.As(err, &rejection):
		details := map[string]any{"reason": rejection.Reason, "commit": rejection.Commit}
		if rejection.Entities != nil {
			details["entities"] = rejection.Entities
		}
		if rejection.Files != nil {
			details["files"] = rejection.Files
		}
		if rejection.Detail != "" {
			details["detail"] = rejection.Detail
		}
		details["queue_wait_ms"], details["gate_ms"] = rejection.QueueWaitMS, rejection.GateMS
		if rejection.CheckMS != nil {
			details["check_ms"] = *rejection.CheckMS
		}
		if rejection.Reason == gate.CheckFailed {
			details["log_tail"] = rejection.LogTail
			details["timed_out"] = rejection.TimedOut
		}
		s.fail(w, r, http.StatusUnprocessableEntity, "land_rejected", rejection.Error(), details)
	case errors.Is(err, gate.ErrBadCommit):
		s.fail(w, r, http.StatusBadRequest, "bad_commit", err.Error(), nil)
	case errors.Is(err, gate.ErrNothingToLand):
		s.fail(w, r, http.StatusBadRequest, "nothing_to_land", err.Error(), nil)
	case errors.Is(err, gate.ErrTrunkMoved):
		s.fail(w, r, http.StatusConflict, "trunk_moved", err.Error(), nil)
	case r.Context().Err() != nil:
		// The client left while waiting its turn. Nobody reads this.
		s.fail(w, r, http.StatusRequestTimeout, "cancelled", "the request was cancelled while waiting for the gate", nil)
	default:
		s.failWith(w, r, err)
	}
}

func (s *Server) cost(w http.ResponseWriter, r *http.Request, agent string) {
	var counters receipt.Cost
	if !s.decode(w, r, &counters) {
		return
	}
	if err := s.c.Cost(agent, counters); err != nil {
		s.failWith(w, r, err)
		return
	}
	reply(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) edit(w http.ResponseWriter, r *http.Request, agent string) {
	var req struct {
		Path    string `json:"path"`
		Entity  string `json:"entity"`
		Added   int    `json:"added"`
		Removed int    `json:"removed"`
	}
	if !s.decode(w, r, &req) {
		return
	}
	edited, err := s.c.Edit(agent, req.Path, req.Entity, req.Added, req.Removed)
	if err != nil {
		s.failWith(w, r, err)
		return
	}
	if edited.Allowed {
		reply(w, http.StatusOK, edited)
		return
	}
	s.fail(w, r, http.StatusConflict, "edit_blocked", "the agent has no dibs on "+edited.Entity, map[string]any{
		"entity": edited.Entity, "holder": edited.Holder,
	})
}

func (s *Server) receipts(w http.ResponseWriter, r *http.Request, _ string) {
	after, ok := s.after(w, r)
	if !ok {
		return
	}
	lines := s.c.Receipts(after)
	if r.URL.Query().Get("format") == "jsonl" {
		// One receipt per line, the form `dibs receipt verify` reads.
		w.Header().Set("Content-Type", "application/jsonl; charset=utf-8")
		for _, line := range lines {
			_, _ = w.Write(append(line, '\n'))
		}
		return
	}
	// The stored bytes are passed through untouched. A receipt is checked
	// against its exact text, so nothing here may re-encode it.
	raw := make([]json.RawMessage, len(lines))
	for i, line := range lines {
		raw[i] = line
	}
	reply(w, http.StatusOK, map[string]any{"receipts": raw})
}

func (s *Server) pubkey(w http.ResponseWriter, _ *http.Request, _ string) {
	reply(w, http.StatusOK, s.c.PublicKey())
}

func (s *Server) healthz(w http.ResponseWriter, r *http.Request, _ string) {
	s.c.Follow(r.Context())
	reply(w, http.StatusOK, Healthz{
		Health: s.c.Health(), Version: s.opts.Version, Commit: s.opts.Commit, Mode: s.opts.Mode,
		Started:  s.started.UTC().Format("2006-01-02T15:04:05.000Z"),
		UptimeMS: time.Since(s.started).Milliseconds(),
	})
}

func (s *Server) stats(w http.ResponseWriter, r *http.Request, _ string) {
	sum, err := s.c.Stats()
	if err != nil {
		s.fail(w, r, http.StatusInternalServerError, "internal", err.Error(), nil)
		return
	}
	reply(w, http.StatusOK, sum)
}

func (s *Server) budget(w http.ResponseWriter, _ *http.Request, _ string) {
	reply(w, http.StatusOK, s.c.Budget())
}

func (s *Server) mcp(w http.ResponseWriter, r *http.Request, _ string) {
	s.fail(w, r, http.StatusNotImplemented, "not_implemented", "the MCP endpoint is not built yet, use the /v1 routes", nil)
}

// after reads the resume position of a request: the `after` query
// parameter, or for event streams the Last-Event-ID header that a browser
// sends when it reconnects.
func (s *Server) after(w http.ResponseWriter, r *http.Request) (uint64, bool) {
	text := r.URL.Query().Get("after")
	if text == "" {
		text = r.Header.Get("Last-Event-ID")
	}
	if text == "" {
		return 0, true
	}
	n, err := strconv.ParseUint(text, 10, 64)
	if err != nil {
		s.fail(w, r, http.StatusBadRequest, "bad_request", "after must be a sequence number", nil)
		return 0, false
	}
	return n, true
}

// stream serves the event log as server-sent events. Each event is sent as
//
//	id: <seq>
//	data: <the event as JSON>
//
// without an event name, so a browser's EventSource delivers every type to
// onmessage. The id lets EventSource resume by itself after a dropped
// connection.
func (s *Server) stream(w http.ResponseWriter, r *http.Request, _ string) {
	cursor, ok := s.after(w, r)
	if !ok {
		return
	}
	flusher := http.NewResponseController(w)
	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("Cache-Control", "no-cache")
	// Tell nginx-style proxies not to hold events back.
	w.Header().Set("X-Accel-Buffering", "no")
	w.WriteHeader(http.StatusOK)
	// A first line right away shows the client that the stream is open.
	if _, err := io.WriteString(w, ": simon events\n\n"); err != nil || flusher.Flush() != nil {
		return
	}

	wake, cancel := s.opts.Events.Subscribe()
	defer cancel()
	heartbeat := time.NewTicker(s.opts.Heartbeat)
	defer heartbeat.Stop()
	for {
		recs, err := s.opts.Events.Since(cursor, 256)
		if err != nil {
			return
		}
		for _, rec := range recs {
			if _, err := fmt.Fprintf(w, "id: %d\ndata: %s\n\n", rec.Seq, rec.JSON); err != nil {
				return
			}
			cursor = rec.Seq
		}
		if len(recs) > 0 {
			if flusher.Flush() != nil {
				return
			}
			continue
		}
		select {
		case <-wake:
		case <-heartbeat.C:
			// A reader that only listens still sees leases run out on
			// a host that has no ticker.
			s.c.Sweep()
			if _, err := io.WriteString(w, ": heartbeat\n\n"); err != nil || flusher.Flush() != nil {
				return
			}
		case <-r.Context().Done():
			return
		case <-s.closed:
			return
		}
	}
}

// static serves the built web app, or a short JSON description when there
// is none.
func (s *Server) static(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		w.Header().Set("Allow", "GET, HEAD")
		s.fail(w, r, http.StatusMethodNotAllowed, "method_not_allowed", r.Method+" is not supported on "+r.URL.Path, nil)
		return
	}
	if s.opts.Static == "" {
		if r.URL.Path != "/" {
			s.fail(w, r, http.StatusNotFound, "not_found", "no such route: "+r.URL.Path, nil)
			return
		}
		reply(w, http.StatusOK, map[string]any{
			"name": "simon", "about": "The Dibs coordinator. No web app is configured, the API is under /v1.",
			"health": "/v1/healthz", "map": "/v1/map", "events": "/v1/events", "receipts": "/v1/receipts",
		})
		return
	}
	root := os.DirFS(s.opts.Static)
	name := strings.TrimPrefix(path.Clean("/"+r.URL.Path), "/")
	if name == "" {
		name = "index.html"
	}
	info, err := fs.Stat(root, name)
	if err == nil && info.IsDir() {
		// The build writes a copy of the page shell at each route, as
		// map/index.html and so on. A directory without one is not a page.
		name = path.Join(name, "index.html")
		info, err = fs.Stat(root, name)
	}
	if err == nil && !info.IsDir() {
		if name == "index.html" || strings.HasSuffix(name, "/index.html") {
			s.page(w, r, root, name, markdownName(name))
			return
		}
		if ctype, ok := textTypes[path.Ext(name)]; ok {
			w.Header().Set("Content-Type", ctype)
		}
		s.file(w, r, root, name)
		return
	}
	if IsClientRoute(r.URL.Path) {
		route := strings.Trim(r.URL.Path, "/")
		if route == "" {
			route = "index"
		}
		s.page(w, r, root, "index.html", route+".md")
		return
	}
	s.notFound(w, r, root)
}

// textTypes fixes the type of the text files the build writes, which Go's
// own table does not list and which would otherwise depend on the host's
// mime.types.
var textTypes = map[string]string{
	".md":  "text/markdown; charset=utf-8",
	".txt": "text/plain; charset=utf-8",
}

// markdownName is the Markdown copy of a page shell: map/index.html has
// map.md, and the home page's index.html has index.md.
func markdownName(htmlName string) string {
	dir := path.Dir(htmlName)
	if dir == "." {
		return "index.md"
	}
	return dir + ".md"
}

func isFile(root fs.FS, name string) bool {
	info, err := fs.Stat(root, name)
	return err == nil && !info.IsDir()
}

// page answers a request for a page with its HTML or its Markdown,
// whichever the Accept header prefers (see negotiate.go), and 406 when it
// accepts neither. Every answer carries Vary: Accept, so caches keep the
// two apart, and a Link header names the Markdown copy and llms.txt.
func (s *Server) page(w http.ResponseWriter, r *http.Request, root fs.FS, htmlName, mdName string) {
	offers := []string{typeHTML}
	hasMarkdown := isFile(root, mdName)
	if hasMarkdown {
		offers = pageOffers
	}
	w.Header().Add("Vary", "Accept")
	// Links per https://llmstxt.org: the Markdown copy, and llms.txt, which
	// describes every page.
	var links []string
	if hasMarkdown {
		links = append(links, "</"+mdName+`>; rel="alternate"; type="text/markdown"`)
	}
	if isFile(root, "llms.txt") {
		links = append(links, `</llms.txt>; rel="describedby"`)
	}
	switch chosen := negotiate(r.Header.Values("Accept"), offers); chosen {
	case "":
		var list strings.Builder
		for _, offer := range offers {
			list.WriteString("- " + offer + "\n")
		}
		w.Header().Set("Content-Type", "text/plain; charset=utf-8")
		w.Header().Set("Cache-Control", "no-store")
		w.WriteHeader(http.StatusNotAcceptable)
		if r.Method != http.MethodHead {
			_, _ = io.WriteString(w, "406 Not Acceptable. This page is available as:\n"+list.String())
		}
	case typeHTML:
		if len(links) > 0 {
			w.Header().Set("Link", strings.Join(links, ", "))
		}
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		s.file(w, r, root, htmlName)
	default:
		if len(links) > 1 {
			w.Header().Set("Link", links[1])
		}
		w.Header().Set("Content-Type", chosen+"; charset=utf-8")
		s.file(w, r, root, mdName)
	}
}

// ClientRoutes are the paths the web app's router answers, from
// web/src/routes.ts (ROUTES and ALIASES). Only these get index.html when
// there is no file; any other path is a 404.
var ClientRoutes = []string{"/", "/map", "/chart", "/compare", "/receipts", "/results", "/model", "/about", "/contact", "/privacy"}

// IsClientRoute says whether p is a route of the web app, ignoring
// trailing slashes as the app's router does.
func IsClientRoute(p string) bool {
	p = strings.TrimRight(p, "/")
	if p == "" {
		p = "/"
	}
	for _, route := range ClientRoutes {
		if p == route {
			return true
		}
	}
	return false
}

// notFound answers 404 with the web app's own not found page when the
// build has one, as HTML (404.html) or Markdown (404.md) by the Accept
// header, and with the JSON error otherwise. An unknown address is a 404
// whatever the client accepts, so a header that rules out both still gets
// the HTML.
func (s *Server) notFound(w http.ResponseWriter, r *http.Request, root fs.FS) {
	html, htmlErr := fs.ReadFile(root, "404.html")
	markdown, markdownErr := fs.ReadFile(root, "404.md")
	if htmlErr != nil && markdownErr != nil {
		s.fail(w, r, http.StatusNotFound, "not_found", "no such page: "+r.URL.Path, nil)
		return
	}
	var offers []string
	if htmlErr == nil {
		offers = append(offers, typeHTML)
	}
	if markdownErr == nil {
		offers = append(offers, typeMarkdown, typePlain)
		w.Header().Add("Vary", "Accept")
	}
	chosen := negotiate(r.Header.Values("Accept"), offers)
	if chosen == "" {
		chosen = offers[0]
	}
	page := html
	if chosen != typeHTML {
		page = markdown
	}
	w.Header().Set("Content-Type", chosen+"; charset=utf-8")
	w.Header().Set("Content-Length", strconv.Itoa(len(page)))
	w.WriteHeader(http.StatusNotFound)
	if r.Method != http.MethodHead {
		_, _ = w.Write(page)
	}
}

// untilClosed returns a context for a long poll that ends with the request
// or with the server, whichever is first.
func (s *Server) untilClosed(r *http.Request) (context.Context, context.CancelFunc) {
	ctx, cancel := context.WithCancel(r.Context())
	go func() {
		select {
		case <-s.closed:
			cancel()
		case <-ctx.Done():
		}
	}()
	return ctx, cancel
}

func list(ids []string) []string {
	if ids == nil {
		return []string{}
	}
	return ids
}
