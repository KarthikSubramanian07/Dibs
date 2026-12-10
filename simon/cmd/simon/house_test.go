package main

import (
	"context"
	"io"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestHouseStartsServesAndCleansUp(t *testing.T) {
	writeStub(t)
	web := t.TempDir()
	if err := os.WriteFile(filepath.Join(web, "index.html"), []byte("<!doctype html><title>dibs</title>"), 0o644); err != nil {
		t.Fatal(err)
	}
	tmp := t.TempDir()
	t.Setenv("TMPDIR", tmp)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	log := &syncBuffer{}
	ready := make(chan net.Addr, 1)
	done := make(chan error, 1)
	go func() {
		done <- runHouse(ctx, []string{"--listen", "127.0.0.1:0", "--web", web, "--bots", "2", "--log-format", "json"}, log, func(a net.Addr) { ready <- a })
	}()
	var url string
	select {
	case a := <-ready:
		url = "http://" + a.String()
	case err := <-done:
		t.Fatalf("house did not start: %v\n%s", err, log)
	case <-time.After(60 * time.Second):
		t.Fatal("house did not start in a minute")
	}
	get := func(path string) (int, string) {
		res, err := http.Get(url + path)
		if err != nil {
			t.Fatal(err)
		}
		defer res.Body.Close()
		body, _ := io.ReadAll(res.Body)
		return res.StatusCode, string(body)
	}
	if status, body := get("/v1/healthz"); status != 200 || !strings.Contains(body, `"mode":"house"`) || strings.Contains(body, tmp) {
		t.Fatalf("healthz: %d %s", status, body)
	}
	if status, body := get("/v1/house"); status != 200 || !strings.Contains(body, `"house-ada"`) || !strings.Contains(body, `"house-lin"`) {
		t.Fatalf("house: %d %s", status, body)
	}
	if status, body := get("/map"); status != 200 || !strings.Contains(body, "<title>dibs</title>") {
		t.Fatalf("a client route did not get index.html: %d %s", status, body)
	}
	if status, _ := get("/runs/some-run"); status != 404 {
		t.Fatalf("a path that is neither a route nor a file: %d, want 404", status)
	}
	if status, body := get("/v1/runs"); status != 200 || !strings.Contains(body, `"runs":[]`) {
		t.Fatalf("runs: %d %s", status, body)
	}
	cancel()
	select {
	case err := <-done:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(60 * time.Second):
		t.Fatal("house did not stop in a minute")
	}
	left, _ := filepath.Glob(filepath.Join(tmp, "simon-house-*"))
	if len(left) != 0 {
		t.Fatalf("the sandbox was not deleted: %v", left)
	}
}
