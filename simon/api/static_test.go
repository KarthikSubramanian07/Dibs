package api_test

import (
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/KarthikSubramanian07/Dibs/simon/api"
)

// get sends a GET (or HEAD) with an Accept header and returns the response
// with its body read.
func get(t *testing.T, s *service, method, path, accept string) (*http.Response, string) {
	t.Helper()
	req, err := http.NewRequest(method, s.url+path, nil)
	if err != nil {
		t.Fatal(err)
	}
	if accept != "" {
		req.Header.Set("Accept", accept)
	}
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	body, err := io.ReadAll(res.Body)
	if err != nil {
		t.Fatal(err)
	}
	return res, string(body)
}

// A build with a Markdown copy of each page: the same address answers with
// HTML or Markdown by the Accept header, always with Vary: Accept.
func TestStaticMarkdownNegotiation(t *testing.T) {
	dir := t.TempDir()
	for name, content := range map[string]string{
		"index.html":       "<!doctype html><title>dibs</title>",
		"index.md":         "# dibs home",
		"map/index.html":   "<!doctype html><title>the map</title>",
		"map.md":           "# The map",
		"about/index.html": "<!doctype html><title>about</title>",
		"404.html":         "<!doctype html><title>Not found</title>",
		"404.md":           "# Not found\n\nSee /llms.txt and /sitemap.xml.",
		"llms.txt":         "# dibs",
		"assets/app.js":    "console.log('dibs')",
	} {
		full := filepath.Join(dir, name)
		if err := os.MkdirAll(filepath.Dir(full), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(full, []byte(content), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	s := serve(t, api.Options{Static: dir})

	for _, c := range []struct {
		path, accept string
		status       int
		ctype, body  string
	}{
		{"/", "text/markdown", 200, "text/markdown; charset=utf-8", "# dibs home"},
		{"/", "text/markdown, text/html, */*", 200, "text/markdown; charset=utf-8", "# dibs home"},
		{"/", "text/html", 200, "text/html; charset=utf-8", "<title>dibs</title>"},
		{"/", "", 200, "text/html; charset=utf-8", "<title>dibs</title>"},
		{"/", "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8", 200, "text/html; charset=utf-8", "<title>dibs</title>"},
		{"/", "text/markdown;q=0.5, text/html", 200, "text/html; charset=utf-8", "<title>dibs</title>"},
		{"/", "text/plain", 200, "text/plain; charset=utf-8", "# dibs home"},
		{"/map", "text/markdown", 200, "text/markdown; charset=utf-8", "# The map"},
		{"/map/", "text/markdown", 200, "text/markdown; charset=utf-8", "# The map"},
		{"/map", "text/html", 200, "text/html; charset=utf-8", "<title>the map</title>"},
		// A route the build gave no Markdown copy still answers HTML.
		{"/about", "text/markdown, text/html;q=0.5", 200, "text/html; charset=utf-8", "<title>about</title>"},
		{"/about", "text/markdown", 406, "text/plain; charset=utf-8", "text/html"},
		{"/", "application/json", 406, "text/plain; charset=utf-8", "text/markdown"},
		// Unknown addresses stay 404, in the format asked for.
		{"/no-such-page", "text/markdown", 404, "text/markdown; charset=utf-8", "/llms.txt"},
		{"/no-such-page", "", 404, "text/html; charset=utf-8", "<title>Not found</title>"},
		{"/no-such-page", "application/json", 404, "text/html; charset=utf-8", "<title>Not found</title>"},
	} {
		res, body := get(t, s, "GET", c.path, c.accept)
		if res.StatusCode != c.status || res.Header.Get("Content-Type") != c.ctype || !strings.Contains(body, c.body) {
			t.Errorf("GET %s, Accept %q: %d %q %q", c.path, c.accept, res.StatusCode, res.Header.Get("Content-Type"), body)
		}
		if vary := res.Header.Values("Vary"); len(vary) != 1 || vary[0] != "Accept" {
			t.Errorf("GET %s, Accept %q: Vary %q", c.path, c.accept, vary)
		}
	}

	// The HTML names its Markdown copy.
	if res, _ := get(t, s, "GET", "/map", "text/html"); res.Header.Get("Link") != `</map.md>; rel="alternate"; type="text/markdown", </llms.txt>; rel="describedby"` {
		t.Errorf("Link on /map: %q", res.Header.Get("Link"))
	}
	if res, _ := get(t, s, "GET", "/", ""); res.Header.Get("Link") != `</index.md>; rel="alternate"; type="text/markdown", </llms.txt>; rel="describedby"` {
		t.Errorf("Link on /: %q", res.Header.Get("Link"))
	}
	if res, _ := get(t, s, "GET", "/", "text/markdown"); res.Header.Get("Link") != `</llms.txt>; rel="describedby"` {
		t.Errorf("Link on the Markdown of /: %q", res.Header.Get("Link"))
	}
	// The Markdown copies and llms.txt are files of their own, with fixed types.
	if res, body := get(t, s, "GET", "/map.md", ""); res.StatusCode != 200 || res.Header.Get("Content-Type") != "text/markdown; charset=utf-8" || body != "# The map" {
		t.Errorf("GET /map.md: %d %q %q", res.StatusCode, res.Header.Get("Content-Type"), body)
	}
	if res, _ := get(t, s, "GET", "/llms.txt", "text/markdown"); res.StatusCode != 200 || res.Header.Get("Content-Type") != "text/plain; charset=utf-8" {
		t.Errorf("GET /llms.txt: %d %q", res.StatusCode, res.Header.Get("Content-Type"))
	}
	// Other files ignore Accept.
	if res, body := get(t, s, "GET", "/assets/app.js", "text/markdown"); res.StatusCode != 200 || body != "console.log('dibs')" || res.Header.Get("Vary") != "" {
		t.Errorf("GET /assets/app.js: %d %q vary %q", res.StatusCode, body, res.Header.Get("Vary"))
	}
	// HEAD answers the same headers with no body.
	if res, body := get(t, s, "HEAD", "/", "text/markdown"); res.StatusCode != 200 || res.Header.Get("Content-Type") != "text/markdown; charset=utf-8" || body != "" {
		t.Errorf("HEAD /: %d %q %q", res.StatusCode, res.Header.Get("Content-Type"), body)
	}
	if res, body := get(t, s, "HEAD", "/nope", "text/markdown"); res.StatusCode != 404 || body != "" {
		t.Errorf("HEAD /nope: %d %q", res.StatusCode, body)
	}
	// The API is untouched: JSON whatever the Accept header says.
	for _, accept := range []string{"text/markdown", "text/html", ""} {
		res, body := get(t, s, "GET", "/v1/healthz", accept)
		if res.StatusCode != 200 || !strings.HasPrefix(res.Header.Get("Content-Type"), "application/json") || res.Header.Get("Vary") != "" || !strings.Contains(body, `"ok"`) {
			t.Errorf("GET /v1/healthz, Accept %q: %d %q %q", accept, res.StatusCode, res.Header.Get("Content-Type"), body)
		}
		if res, _ := get(t, s, "GET", "/v1/nope", accept); res.StatusCode != 404 || !strings.HasPrefix(res.Header.Get("Content-Type"), "application/json") {
			t.Errorf("GET /v1/nope, Accept %q: %d %q", accept, res.StatusCode, res.Header.Get("Content-Type"))
		}
	}
}
