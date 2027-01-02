package api_test

import (
	"compress/gzip"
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

// The files of a build are compressed for clients that take it, and only the
// ones named after their content may be kept without asking again.
func TestStaticCompressionAndCaching(t *testing.T) {
	dir := t.TempDir()
	script := strings.Repeat("console.log('dibs');\n", 200)
	page := "<!doctype html><title>dibs</title>" + strings.Repeat("<p>text</p>", 200)
	for name, content := range map[string]string{
		"index.html":                 page,
		"index.md":                   strings.Repeat("# dibs\n", 300),
		"assets/index-Bx7H-Dv_.js":   script,
		"assets/index.js":            script,
		"assets/small-Bx7HaDvk.css":  "a{}",
		"assets/photo-Bx7HaDvk.png":  strings.Repeat("png", 1000),
		"data/runs/one/events.jsonl": strings.Repeat("{}\n", 1000),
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
	request := func(path string, header map[string]string) (*http.Response, string) {
		t.Helper()
		req, err := http.NewRequest("GET", s.url+path, nil)
		if err != nil {
			t.Fatal(err)
		}
		// Naming the encodings keeps the transport from adding its own.
		req.Header.Set("Accept-Encoding", "identity")
		for k, v := range header {
			req.Header.Set(k, v)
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

	const immutable, ask = "public, max-age=31536000, immutable", "no-cache"
	const hashed = "/assets/index-Bx7H-Dv_.js"
	for _, c := range []struct {
		path, accept, encoding, cache string
		vary                          string
	}{
		{hashed, "gzip, deflate, br, zstd", "gzip", immutable, "Accept-Encoding"},
		{hashed, "br, *;q=0.1", "gzip", immutable, "Accept-Encoding"},
		{hashed, "gzip;q=0, *", "", immutable, "Accept-Encoding"},
		{hashed, "identity", "", immutable, "Accept-Encoding"},
		{"/assets/index.js", "gzip", "gzip", ask, "Accept-Encoding"},
		{"/assets/small-Bx7HaDvk.css", "gzip", "", immutable, ""},
		{"/assets/photo-Bx7HaDvk.png", "gzip", "", immutable, ""},
		{"/data/runs/one/events.jsonl", "gzip", "gzip", ask, "Accept-Encoding"},
		{"/", "gzip", "gzip", ask, "Accept, Accept-Encoding"},
	} {
		res, body := request(c.path, map[string]string{"Accept-Encoding": c.accept})
		plain, want := request(c.path, nil)
		if res.Header.Get("Content-Encoding") == "gzip" {
			if res.ContentLength != int64(len(body)) || len(body) >= len(want) {
				t.Errorf("GET %s: %d bytes of %d, Content-Length %d", c.path, len(body), len(want), res.ContentLength)
			}
			zr, err := gzip.NewReader(strings.NewReader(body))
			if err != nil {
				t.Fatal(err)
			}
			data, err := io.ReadAll(zr)
			if err != nil {
				t.Fatal(err)
			}
			body = string(data)
		}
		if res.StatusCode != 200 || body != want {
			t.Errorf("GET %s, Accept-Encoding %q: %d, %d bytes, want %d", c.path, c.accept, res.StatusCode, len(body), len(want))
		}
		if got := res.Header.Get("Content-Encoding"); got != c.encoding {
			t.Errorf("GET %s, Accept-Encoding %q: Content-Encoding %q, want %q", c.path, c.accept, got, c.encoding)
		}
		if got := res.Header.Get("Cache-Control"); got != c.cache {
			t.Errorf("GET %s: Cache-Control %q, want %q", c.path, got, c.cache)
		}
		if got := strings.Join(res.Header.Values("Vary"), ", "); got != c.vary {
			t.Errorf("GET %s: Vary %q, want %q", c.path, got, c.vary)
		}
		if a, b := res.Header.Get("Content-Type"), plain.Header.Get("Content-Type"); a != b {
			t.Errorf("GET %s: Content-Type %q compressed, %q not", c.path, a, b)
		}
		// The two forms are different bytes and need different tags.
		if a, b := res.Header.Get("ETag"), plain.Header.Get("ETag"); a == "" || (a == b) != (c.encoding == "") {
			t.Errorf("GET %s: ETag %s compressed, %s not", c.path, a, b)
		}
		if res, body := request(c.path, map[string]string{"Accept-Encoding": c.accept, "If-None-Match": res.Header.Get("ETag")}); res.StatusCode != 304 || body != "" {
			t.Errorf("GET %s again: %d, %d bytes", c.path, res.StatusCode, len(body))
		}
	}

	// A range counts bytes of the file, not of its compressed form.
	if res, body := request(hashed, map[string]string{"Accept-Encoding": "gzip", "Range": "bytes=0-6"}); res.StatusCode != 206 || body != "console" {
		t.Errorf("range: %d %q", res.StatusCode, body)
	}
	// A file that changed is compressed again.
	if err := os.WriteFile(filepath.Join(dir, "assets/index.js"), []byte(script+"new"), 0o644); err != nil {
		t.Fatal(err)
	}
	if _, body := get(t, s, "GET", "/assets/index.js", ""); body != script+"new" {
		t.Errorf("after a change: %d bytes, want %d", len(body), len(script)+3)
	}
	// An address that is gone is not kept as if it were the asset.
	if res, _ := request("/assets/index-AAAAAAAA.js", nil); res.StatusCode != 404 || res.Header.Get("Cache-Control") != "" {
		t.Errorf("missing asset: %d, Cache-Control %q", res.StatusCode, res.Header.Get("Cache-Control"))
	}
}
