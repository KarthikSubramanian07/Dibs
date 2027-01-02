package events

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

// tick is a clock that moves one millisecond per reading.
func tick() func() time.Time {
	var mu sync.Mutex
	t := time.Date(2026, 12, 10, 8, 15, 30, 119_000_000, time.UTC)
	return func() time.Time {
		mu.Lock()
		defer mu.Unlock()
		t = t.Add(time.Millisecond)
		return t
	}
}

func seqs(recs []Record) []uint64 {
	out := make([]uint64, len(recs))
	for i, r := range recs {
		out[i] = r.Seq
	}
	return out
}

func wantSeqs(t *testing.T, recs []Record, from, to uint64) {
	t.Helper()
	got := seqs(recs)
	if uint64(len(got)) != to-from+1 {
		t.Fatalf("got seqs %v, want %d..%d", got, from, to)
	}
	for i, s := range got {
		if s != from+uint64(i) {
			t.Fatalf("got seqs %v, want %d..%d", got, from, to)
		}
	}
}

func TestAppendShape(t *testing.T) {
	log := NewMemory(8, tick())
	ev := log.Append(ClaimGranted, "agent-3", []string{"a.c#fn:f"}, map[string]any{"intent": "x < y", "lease_ms": 120000})
	if ev.Seq != 1 || ev.TS != "2026-12-10T08:15:30.120Z" {
		t.Fatalf("event = %+v", ev)
	}
	recs, err := log.Since(0, 10)
	if err != nil || len(recs) != 1 {
		t.Fatalf("Since: %v, %d records", err, len(recs))
	}
	want := `{"seq":1,"ts":"2026-12-10T08:15:30.120Z","type":"claim.granted","agent":"agent-3","entities":["a.c#fn:f"],"data":{"intent":"x < y","lease_ms":120000}}`
	if string(recs[0].JSON) != want {
		t.Fatalf("encoded event\n got %s\nwant %s", recs[0].JSON, want)
	}

	// Events without an agent or entities leave those members out, and
	// data is always an object.
	log.Append(RunStart, "", nil, nil)
	recs, _ = log.Since(1, 10)
	if want := `{"seq":2,"ts":"2026-12-10T08:15:30.121Z","type":"run.start","data":{}}`; string(recs[0].JSON) != want {
		t.Fatalf("encoded event\n got %s\nwant %s", recs[0].JSON, want)
	}
}

func TestSinceAndRing(t *testing.T) {
	log := NewMemory(4, tick())
	for range 3 {
		log.Append(Edit, "a", nil, nil)
	}
	recs, _ := log.Since(0, 10)
	wantSeqs(t, recs, 1, 3)
	recs, _ = log.Since(2, 10)
	wantSeqs(t, recs, 3, 3)
	if recs, _ = log.Since(3, 10); len(recs) != 0 {
		t.Fatalf("Since(newest) returned %v", seqs(recs))
	}
	if recs, _ = log.Since(99, 10); len(recs) != 0 {
		t.Fatalf("Since(future) returned %v", seqs(recs))
	}

	for range 7 {
		log.Append(Edit, "a", nil, nil)
	}
	// Ten events, ring of four: a memory log can only go back to 7.
	recs, _ = log.Since(0, 10)
	wantSeqs(t, recs, 7, 10)
	recs, _ = log.Since(8, 1)
	wantSeqs(t, recs, 9, 9)
	if log.Seq() != 10 {
		t.Fatalf("Seq = %d, want 10", log.Seq())
	}
}

func TestFileMatchesStreamAndResumes(t *testing.T) {
	path := filepath.Join(t.TempDir(), "events.jsonl")
	log, err := Open(path, 4, tick())
	if err != nil {
		t.Fatal(err)
	}
	for i := range 10 {
		log.Append(Edit, "a", nil, map[string]int{"added": i})
	}

	// Older than the ring: served from the file, in order, without gaps.
	recs, err := log.Since(0, 100)
	if err != nil {
		t.Fatal(err)
	}
	wantSeqs(t, recs, 1, 10)
	recs, _ = log.Since(2, 3)
	wantSeqs(t, recs, 3, 5)
	recs, _ = log.Since(7, 100)
	wantSeqs(t, recs, 8, 10)

	// The file holds exactly the bytes the stream serves.
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	lines := bytes.Split(bytes.TrimRight(data, "\n"), []byte("\n"))
	all, _ := log.Since(0, 100)
	if len(lines) != len(all) {
		t.Fatalf("file has %d lines, stream has %d events", len(lines), len(all))
	}
	for i := range lines {
		if !bytes.Equal(lines[i], all[i].JSON) {
			t.Fatalf("line %d differs\nfile   %s\nstream %s", i+1, lines[i], all[i].JSON)
		}
	}
	if err := log.Err(); err != nil {
		t.Fatal(err)
	}
	log.Close()

	// A restart continues the numbering and can still replay the past.
	again, err := Open(path, 4, tick())
	if err != nil {
		t.Fatal(err)
	}
	defer again.Close()
	if ev := again.Append(RunStart, "", nil, nil); ev.Seq != 11 {
		t.Fatalf("seq after reopen = %d, want 11", ev.Seq)
	}
	recs, _ = again.Since(8, 100)
	wantSeqs(t, recs, 9, 11)
}

func TestOpenIgnoresACutLine(t *testing.T) {
	path := filepath.Join(t.TempDir(), "events.jsonl")
	content := `{"seq":1,"ts":"t","type":"edit","data":{}}` + "\n" + `{"seq":2,"ts":"t","ty`
	if err := os.WriteFile(path, []byte(content), 0o644); err != nil {
		t.Fatal(err)
	}
	log, err := Open(path, 4, tick())
	if err != nil {
		t.Fatal(err)
	}
	defer log.Close()
	if log.Seq() != 1 {
		t.Fatalf("Seq = %d, want 1 (the cut line is not an event)", log.Seq())
	}
}

// TestSinceStartsAnywhereInTheFile reads from every position of a file that
// is many marks long, as it was written and after a restart.
func TestSinceStartsAnywhereInTheFile(t *testing.T) {
	const n = 3*markEvery + 10
	path := filepath.Join(t.TempDir(), "events.jsonl")
	log, err := Open(path, 1, tick())
	if err != nil {
		t.Fatal(err)
	}
	for i := range n {
		log.Append(Edit, "a", nil, map[string]string{"pad": strings.Repeat("x", i%40)})
	}
	check := func(log *Log) {
		t.Helper()
		if len(log.marks) != 4 {
			t.Fatalf("%d marks for %d events, want 4", len(log.marks), n)
		}
		for after := range uint64(n - 3) {
			recs, err := log.Since(after, 3)
			if err != nil {
				t.Fatal(err)
			}
			wantSeqs(t, recs, after+1, after+3)
		}
		// The reader does not go over what comes before the mark.
		if err := os.WriteFile(path, append([]byte("broken"), mustRead(t, path)[6:]...), 0o644); err != nil {
			t.Fatal(err)
		}
		recs, err := log.Since(2*markEvery, 1)
		if err != nil {
			t.Fatalf("read past a broken first line: %v", err)
		}
		wantSeqs(t, recs, 2*markEvery+1, 2*markEvery+1)
	}
	whole := mustRead(t, path)
	check(log)
	log.Close()

	if err := os.WriteFile(path, whole, 0o644); err != nil {
		t.Fatal(err)
	}
	again, err := Open(path, 1, tick())
	if err != nil {
		t.Fatal(err)
	}
	defer again.Close()
	check(again)
}

func mustRead(t *testing.T, path string) []byte {
	t.Helper()
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	return data
}

// TestOpenAfterACrash appends after a crash cut the last write short. The
// event must not be glued to the torn line, or the next start fails.
func TestOpenAfterACrash(t *testing.T) {
	const one, two = `{"seq":1,"ts":"t","type":"edit","data":{}}`, `{"seq":2,"ts":"t","type":"edit","data":{}}`
	for _, c := range []struct {
		name, content string
		last          uint64
	}{
		{"torn line", one + "\n" + two[:20], 1},
		{"only a torn line", one[:20], 0},
		// All of the event made it, only its newline did not. It stays.
		{"no newline", one + "\n" + two, 2},
		{"complete", one + "\n" + two + "\n", 2},
	} {
		t.Run(c.name, func(t *testing.T) {
			path := filepath.Join(t.TempDir(), "events.jsonl")
			if err := os.WriteFile(path, []byte(c.content), 0o644); err != nil {
				t.Fatal(err)
			}
			for restart := range uint64(3) {
				log, err := Open(path, 1, tick())
				if err != nil {
					t.Fatalf("start %d: %v", restart+1, err)
				}
				if log.Seq() != c.last+restart {
					t.Fatalf("start %d: Seq = %d, want %d", restart+1, log.Seq(), c.last+restart)
				}
				log.Append(RunStart, "", nil, nil)
				recs, err := log.Since(0, 100)
				if err != nil {
					t.Fatal(err)
				}
				wantSeqs(t, recs, 1, c.last+restart+1)
				log.Close()
			}
		})
	}
}

func TestSubscribeWakes(t *testing.T) {
	log := NewMemory(8, tick())
	wake, cancel := log.Subscribe()
	defer cancel()

	select {
	case <-wake:
		t.Fatal("woken before any event")
	default:
	}
	log.Append(Edit, "a", nil, nil)
	log.Append(Edit, "a", nil, nil)
	select {
	case <-wake:
	case <-time.After(2 * time.Second):
		t.Fatal("no wake-up after Append")
	}
	// Two appends, one coalesced wake-up, both events readable.
	recs, _ := log.Since(0, 10)
	wantSeqs(t, recs, 1, 2)
	select {
	case <-wake:
		t.Fatal("wake-ups were not coalesced")
	default:
	}

	cancel()
	log.Append(Edit, "a", nil, nil)
	select {
	case <-wake:
		t.Fatal("woken after cancel")
	default:
	}
}

// TestConcurrentAppend checks, under the race detector, that concurrent
// writers get distinct consecutive sequence numbers and that the file order
// is the sequence order.
func TestConcurrentAppend(t *testing.T) {
	path := filepath.Join(t.TempDir(), "events.jsonl")
	log, err := Open(path, 16, tick())
	if err != nil {
		t.Fatal(err)
	}
	const writers, each = 8, 200
	var wg sync.WaitGroup
	for w := range writers {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for i := range each {
				log.Append(Edit, "a", nil, map[string]int{"w": w, "i": i})
			}
		}()
	}
	// A reader that follows along must see every event exactly once.
	seen := make(chan uint64, 1)
	go func() {
		wake, cancel := log.Subscribe()
		defer cancel()
		var cursor uint64
		for cursor < writers*each {
			recs, err := log.Since(cursor, 64)
			if err != nil {
				t.Error(err)
				break
			}
			for _, r := range recs {
				if r.Seq != cursor+1 {
					t.Errorf("reader saw seq %d after %d", r.Seq, cursor)
				}
				cursor = r.Seq
			}
			if len(recs) == 0 {
				<-wake
			}
		}
		seen <- cursor
	}()
	wg.Wait()
	if got := <-seen; got != writers*each {
		t.Fatalf("reader stopped at %d, want %d", got, writers*each)
	}
	log.Close()

	data, _ := os.ReadFile(path)
	lines := bytes.Split(bytes.TrimRight(data, "\n"), []byte("\n"))
	if len(lines) != writers*each {
		t.Fatalf("file has %d lines, want %d", len(lines), writers*each)
	}
	for i, line := range lines {
		var ev Event
		if err := json.Unmarshal(line, &ev); err != nil {
			t.Fatalf("line %d: %v", i+1, err)
		}
		if ev.Seq != uint64(i+1) {
			t.Fatalf("line %d has seq %d", i+1, ev.Seq)
		}
	}
}
