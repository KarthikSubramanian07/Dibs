package api

import (
	"bytes"
	"compress/gzip"
	"fmt"
	"io/fs"
	"mime"
	"net/http"
	"path"
	"regexp"
	"strconv"
	"strings"
	"time"
)

// Files of the web app outside these bounds are sent as they are: small ones
// gain nothing from compression, and large ones would sit in memory.
const (
	minGzip = 1 << 10
	maxGzip = 8 << 20
)

// gzipTypes are the extensions worth compressing. Images and fonts already
// are.
var gzipTypes = map[string]bool{
	".html": true, ".js": true, ".css": true, ".json": true, ".jsonl": true, ".md": true,
	".txt": true, ".svg": true, ".xml": true, ".wasm": true, ".webmanifest": true,
}

// hashedAsset matches the files that Vite names after their content, such as
// assets/index-Bx7H-Dvk.css.
var hashedAsset = regexp.MustCompile(`^assets/.+-[A-Za-z0-9_-]{8}\.[a-z0-9]+$`)

// gzipped is the compressed form of one file as it was at modTime.
type gzipped struct {
	modTime time.Time
	size    int64
	ctype   string
	data    []byte
}

// file answers with one file of the web app, compressed when that helps and
// the client takes it, and says how long it may be cached: a hashed asset
// forever, anything else only after asking whether it changed.
func (s *Server) file(w http.ResponseWriter, r *http.Request, root fs.FS, name string) {
	info, err := fs.Stat(root, name)
	if err != nil {
		http.ServeFileFS(w, r, root, name)
		return
	}
	h := w.Header()
	if hashedAsset.MatchString(name) {
		h.Set("Cache-Control", "public, max-age=31536000, immutable")
	} else {
		h.Set("Cache-Control", "no-cache")
	}
	tag := fmt.Sprintf("%x-%x", info.ModTime().UnixNano(), info.Size())
	if gzipTypes[path.Ext(name)] && info.Size() >= minGzip && info.Size() <= maxGzip {
		h.Add("Vary", "Accept-Encoding")
		// A range is a range of the file itself. ServeFileFS redirects
		// /index.html to /.
		if acceptsGzip(r.Header.Values("Accept-Encoding")) && r.Header.Get("Range") == "" && !strings.HasSuffix(r.URL.Path, "/index.html") {
			if z, err := s.gzip(root, name, info); err == nil {
				if h.Get("Content-Type") == "" {
					h.Set("Content-Type", z.ctype)
				}
				h.Set("Content-Encoding", "gzip")
				h.Set("Content-Length", strconv.Itoa(len(z.data)))
				h.Set("ETag", `"`+tag+`-gz"`)
				http.ServeContent(w, r, name, z.modTime, bytes.NewReader(z.data))
				return
			}
		}
	}
	h.Set("ETag", `"`+tag+`"`)
	http.ServeFileFS(w, r, root, name)
}

// gzip compresses a file, once for each version of it.
func (s *Server) gzip(root fs.FS, name string, info fs.FileInfo) (*gzipped, error) {
	if v, ok := s.zipped.Load(name); ok {
		if z := v.(*gzipped); z.modTime.Equal(info.ModTime()) && z.size == info.Size() {
			return z, nil
		}
	}
	data, err := fs.ReadFile(root, name)
	if err != nil {
		return nil, err
	}
	ctype := mime.TypeByExtension(path.Ext(name))
	if ctype == "" {
		ctype = http.DetectContentType(data)
	}
	var buf bytes.Buffer
	zw, err := gzip.NewWriterLevel(&buf, gzip.BestCompression)
	if err != nil {
		return nil, err
	}
	if _, err := zw.Write(data); err != nil {
		return nil, err
	}
	if err := zw.Close(); err != nil {
		return nil, err
	}
	z := &gzipped{modTime: info.ModTime(), size: info.Size(), ctype: ctype, data: buf.Bytes()}
	s.zipped.Store(name, z)
	return z, nil
}

// acceptsGzip reads an Accept-Encoding header. An entry for gzip counts
// before one for *, and q=0 means no.
func acceptsGzip(header []string) bool {
	any := false
	for _, entry := range strings.Split(strings.Join(header, ","), ",") {
		coding, params, _ := strings.Cut(entry, ";")
		coding = strings.ToLower(strings.TrimSpace(coding))
		if coding != "gzip" && coding != "*" {
			continue
		}
		ok := true
		if key, value, found := strings.Cut(params, "="); found && strings.EqualFold(strings.TrimSpace(key), "q") {
			q, err := strconv.ParseFloat(strings.TrimSpace(value), 64)
			ok = err == nil && q > 0
		}
		if coding == "gzip" {
			return ok
		}
		any = ok
	}
	return any
}
