package api

import "testing"

// The vectors of https://acceptmarkdown.com/guides/accept-parsing, plus the
// cases this server adds: text/plain gets the Markdown, and a header that
// only refuses types allows the rest. web/scripts/negotiate.test.ts checks
// the Node servers against the same table.
func TestNegotiate(t *testing.T) {
	both := []string{typeHTML, typeMarkdown, typePlain}
	markdownOnly := []string{typeMarkdown}
	chrome := "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8,application/signed-exchange;v=b3;q=0.7"
	for _, c := range []struct {
		accept []string
		offers []string
		want   string
	}{
		{[]string{"text/markdown"}, both, typeMarkdown},
		{[]string{"text/markdown, text/html;q=0.8"}, both, typeMarkdown},
		{[]string{"text/markdown, text/html, */*"}, both, typeMarkdown},
		{[]string{"text/markdown, */*"}, both, typeMarkdown},
		{[]string{"*/*, text/markdown"}, both, typeMarkdown},
		{[]string{"text/*, text/markdown"}, both, typeMarkdown},
		{[]string{"*/*, text/html"}, both, typeHTML},
		{[]string{"text/html, text/markdown"}, both, typeHTML},
		{[]string{"text/html;q=1.0, text/markdown;q=0.5"}, both, typeHTML},
		{[]string{"text/html"}, both, typeHTML},
		{[]string{"text/markdown;q=0, text/html"}, both, typeHTML},
		{[]string{"text/markdown;q=0"}, markdownOnly, ""},
		{nil, both, typeHTML},
		{[]string{""}, both, typeHTML},
		{[]string{"*/*"}, both, typeHTML},
		{[]string{chrome}, both, typeHTML},
		// Beyond the published table.
		{[]string{"text/markdown;q=0"}, both, typeHTML},
		{[]string{"text/markdown;q=0.4, text/html;q=0.3"}, both, typeMarkdown},
		{[]string{"TEXT/Markdown; Q=0.9, text/html;q=0.8"}, both, typeMarkdown},
		{[]string{"text/markdown;charset=utf-8"}, both, typeMarkdown},
		{[]string{"text/plain"}, both, typePlain},
		{[]string{"text/*"}, both, typeHTML},
		{[]string{"application/json"}, both, ""},
		{[]string{"image/png, application/pdf;q=0.9"}, both, ""},
		{[]string{"*/*;q=0"}, both, ""},
		{[]string{"text/html;q=0, */*;q=0.1"}, both, typeMarkdown},
		{[]string{"text/markdown;q=2, text/html"}, both, typeHTML},
		{[]string{"text/markdown;q=abc, text/html;q=0.5"}, both, typeHTML},
		{[]string{"nonsense"}, both, typeHTML},
		{[]string{"text/html", "text/markdown;q=0.9"}, both, typeHTML},
		{[]string{"text/html;q=0.5", "text/markdown"}, both, typeMarkdown},
		{[]string{"application/json"}, []string{typeHTML}, ""},
	} {
		if got := negotiate(c.accept, c.offers); got != c.want {
			t.Errorf("Accept %q with %v: got %q, want %q", c.accept, c.offers, got, c.want)
		}
	}
}

func TestMarkdownName(t *testing.T) {
	for in, want := range map[string]string{"index.html": "index.md", "map/index.html": "map.md", "a/b/index.html": "a/b.md"} {
		if got := markdownName(in); got != want {
			t.Errorf("markdownName(%q) = %q, want %q", in, got, want)
		}
	}
}
