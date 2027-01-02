package receipt

import (
	"bytes"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func testSigner(t *testing.T, fill byte) *Signer {
	t.Helper()
	s, err := NewSigner(bytes.Repeat([]byte{fill}, 32))
	if err != nil {
		t.Fatal(err)
	}
	return s
}

func sampleDraft(n int) Draft {
	return Draft{
		Time:        time.Date(2026, 12, 10, 8, 15, 30+n, 999, time.UTC),
		Agent:       "agent-3",
		Intent:      "Skip the rebuild when a < b && \"quoted\"\n",
		TrunkBefore: strings.Repeat("a", 40),
		TrunkAfter:  strings.Repeat("b", 40),
		Entities:    []EntityChange{{ID: "xdiff/xprepare.c#fn:xdl_cleanup_records", Change: "body"}},
		Check:       Check{Cmd: "make check-xdiff", Passed: true, DurationMS: 18422, LogHash: HashString(Sum([]byte("log")))},
		Cost: Cost{Model: "model-x", InputTokens: 182340, OutputTokens: 9120,
			CacheReadTokens: 1650200, MicroUSD: 412000, WallMS: 301000},
		RejectedBefore: uint64(n),
	}
}

func TestSealAndVerify(t *testing.T) {
	signer := testSigner(t, 1)
	ledger := NewMemoryLedger(signer)
	rec, err := ledger.Issue(sampleDraft(0))
	if err != nil {
		t.Fatal(err)
	}
	if rec.V != 1 || rec.Seq != 1 || rec.Prev != ZeroHash {
		t.Fatalf("first receipt: v=%d seq=%d prev=%s", rec.V, rec.Seq, rec.Prev)
	}
	if rec.TS != "2026-12-10T08:15:30Z" {
		t.Fatalf("ts = %q, want whole seconds in UTC", rec.TS)
	}
	if rec.KeyID != signer.KeyID() {
		t.Fatalf("key_id = %s, want %s", rec.KeyID, signer.KeyID())
	}
	doc, err := Marshal(rec)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Contains(doc, []byte(`a < b && `)) {
		t.Fatalf("ledger line does not keep <, > and & as written: %s", doc)
	}
	got, err := Verify(doc, signer.PublicKey())
	if err != nil {
		t.Fatalf("Verify: %v", err)
	}
	if got.Hash != rec.Hash || got.Sig != rec.Sig {
		t.Fatal("verified receipt differs from the issued one")
	}

	// The hash covers the canonical form without hash and sig.
	input, err := HashInput(doc)
	if err != nil {
		t.Fatal(err)
	}
	if bytes.Contains(input, []byte(`"hash"`)) || bytes.Contains(input, []byte(`"sig"`)) {
		t.Fatalf("hash input still has hash or sig: %s", input)
	}
	if HashString(Sum(input)) != rec.Hash {
		t.Fatal("hash is not the BLAKE3 of the canonical form")
	}
	if !strings.HasPrefix(string(input), `{"agent":"agent-3","check":{"cmd":"make check-xdiff","duration_ms":18422,"log_hash":"b3:`) {
		t.Fatalf("canonical form has unexpected layout: %s", input)
	}
}

func TestVerifyDetectsTampering(t *testing.T) {
	signer := testSigner(t, 1)
	rec, err := NewMemoryLedger(signer).Issue(sampleDraft(0))
	if err != nil {
		t.Fatal(err)
	}
	doc, _ := Marshal(rec)

	edits := []struct {
		name string
		edit func(m map[string]any)
		want error
	}{
		{"agent", func(m map[string]any) { m["agent"] = "agent-4" }, ErrBadHash},
		{"seq", func(m map[string]any) { m["seq"] = 2 }, ErrBadHash},
		{"prev", func(m map[string]any) { m["prev"] = HashString(Sum([]byte("x"))) }, ErrBadHash},
		{"check result", func(m map[string]any) { m["check"].(map[string]any)["passed"] = false }, ErrBadHash},
		{"cost", func(m map[string]any) { m["cost"].(map[string]any)["micro_usd"] = 1 }, ErrBadHash},
		{"entity", func(m map[string]any) { m["entities"] = []any{} }, ErrBadHash},
		{"added member", func(m map[string]any) { m["note"] = "extra" }, ErrMalformed},
		{"removed member", func(m map[string]any) { delete(m, "cost") }, ErrMalformed},
		{"removed nested member", func(m map[string]any) { delete(m["check"].(map[string]any), "cmd") }, ErrMalformed},
		{"null member", func(m map[string]any) { m["intent"] = nil }, ErrMalformed},
		{"member name in another case", func(m map[string]any) { m["Agent"] = m["agent"]; delete(m, "agent") }, ErrMalformed},
		{"version", func(m map[string]any) { m["v"] = 2 }, ErrMalformed},
		{"float", func(m map[string]any) { m["seq"] = 1.5 }, ErrMalformed},
		{"unknown change", func(m map[string]any) { m["entities"] = []any{map[string]any{"id": "a#fn:b", "change": "moved"}} }, ErrMalformed},
		{"uppercase hash", func(m map[string]any) { m["hash"] = "b3:" + strings.ToUpper(m["hash"].(string)[3:]) }, ErrMalformed},
		{"sig without padding", func(m map[string]any) { m["sig"] = strings.TrimRight(m["sig"].(string), "=") }, ErrBadSignature},
		{"hash", func(m map[string]any) { m["hash"] = HashString(Sum([]byte("y"))) }, ErrBadHash},
		{"sig", func(m map[string]any) { m["sig"] = strings.Repeat("A", 86) + "==" }, ErrBadSignature},
		{"sig garbage", func(m map[string]any) { m["sig"] = "not base64" }, ErrBadSignature},
	}
	for _, tc := range edits {
		t.Run(tc.name, func(t *testing.T) {
			var m map[string]any
			dec := json.NewDecoder(bytes.NewReader(doc))
			dec.UseNumber()
			if err := dec.Decode(&m); err != nil {
				t.Fatal(err)
			}
			tc.edit(m)
			tampered, _ := json.Marshal(m)
			if _, err := Verify(tampered, signer.PublicKey()); !errors.Is(err, tc.want) {
				t.Fatalf("Verify after changing %s: %v, want %v", tc.name, err, tc.want)
			}
		})
	}

	other := testSigner(t, 2)
	if _, err := Verify(doc, other.PublicKey()); !errors.Is(err, ErrBadSignature) {
		t.Fatalf("Verify with the wrong key: %v, want ErrBadSignature", err)
	}
}

// TestSignatureIsDeterministic pins the output for a fixed seed and draft.
// The expected values were produced by this implementation. Agreement with
// the Rust verifier is covered by the shared vectors, not by this test.
func TestSignatureIsDeterministic(t *testing.T) {
	a, err := NewMemoryLedger(testSigner(t, 1)).Issue(sampleDraft(0))
	if err != nil {
		t.Fatal(err)
	}
	b, err := NewMemoryLedger(testSigner(t, 1)).Issue(sampleDraft(0))
	if err != nil {
		t.Fatal(err)
	}
	if a.Hash != b.Hash || a.Sig != b.Sig {
		t.Fatal("the same seed and draft gave two different receipts")
	}
	if len(a.Sig) != 88 || !strings.HasSuffix(a.Sig, "==") {
		t.Fatalf("sig %q is not padded standard base64 of 64 bytes", a.Sig)
	}
}

func TestChain(t *testing.T) {
	signer := testSigner(t, 1)
	ledger := NewMemoryLedger(signer)
	for i := range 5 {
		if _, err := ledger.Issue(sampleDraft(i)); err != nil {
			t.Fatal(err)
		}
	}
	lines := ledger.Raw(0)
	recs, err := VerifyChain(lines, signer.PublicKey())
	if err != nil {
		t.Fatalf("VerifyChain: %v", err)
	}
	for i, r := range recs {
		if r.Seq != uint64(i+1) {
			t.Fatalf("receipt %d has seq %d", i, r.Seq)
		}
		if i > 0 && r.Prev != recs[i-1].Hash {
			t.Fatalf("receipt %d does not link to its predecessor", r.Seq)
		}
	}

	dropped := append(append([][]byte{}, lines[:2]...), lines[3:]...)
	if _, err := VerifyChain(dropped, signer.PublicKey()); !errors.Is(err, ErrBadChain) {
		t.Fatalf("dropped receipt: %v, want ErrBadChain", err)
	}
	swapped := append([][]byte{}, lines...)
	swapped[1], swapped[2] = swapped[2], swapped[1]
	if _, err := VerifyChain(swapped, signer.PublicKey()); !errors.Is(err, ErrBadChain) {
		t.Fatalf("reordered receipts: %v, want ErrBadChain", err)
	}
	if _, err := VerifyChain(lines[1:], signer.PublicKey()); !errors.Is(err, ErrBadChain) {
		t.Fatalf("missing first receipt: %v, want ErrBadChain", err)
	}

	if got := ledger.After(3); len(got) != 2 || got[0].Seq != 4 {
		t.Fatalf("After(3) = %d receipts starting at %d", len(got), got[0].Seq)
	}
	if got := ledger.After(99); len(got) != 0 {
		t.Fatalf("After(99) = %d receipts, want none", len(got))
	}
}

func TestLedgerFile(t *testing.T) {
	signer := testSigner(t, 1)
	path := filepath.Join(t.TempDir(), "receipts.jsonl")

	ledger, err := OpenLedger(path, signer)
	if err != nil {
		t.Fatal(err)
	}
	for i := range 3 {
		if _, err := ledger.Issue(sampleDraft(i)); err != nil {
			t.Fatal(err)
		}
	}
	if err := ledger.Close(); err != nil {
		t.Fatal(err)
	}

	reopened, err := OpenLedger(path, signer)
	if err != nil {
		t.Fatalf("reopen: %v", err)
	}
	next, err := reopened.Issue(sampleDraft(3))
	if err != nil {
		t.Fatal(err)
	}
	if next.Seq != 4 {
		t.Fatalf("seq after reopen = %d, want 4", next.Seq)
	}
	reopened.Close()

	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	lines := bytes.Split(bytes.TrimSpace(data), []byte("\n"))
	if _, err := VerifyChain(lines, signer.PublicKey()); err != nil {
		t.Fatalf("file on disk does not verify: %v", err)
	}

	// A ledger written with another key still opens, and the chain goes on.
	rotated, err := OpenLedger(path, testSigner(t, 2))
	if err != nil {
		t.Fatalf("open with a new key: %v", err)
	}
	if rec, err := rotated.Issue(sampleDraft(4)); err != nil || rec.Seq != 5 {
		t.Fatalf("issue after key change: seq %d, %v", rec.Seq, err)
	}
	rotated.Close()

	t.Run("tampered line", func(t *testing.T) {
		bad := filepath.Join(t.TempDir(), "receipts.jsonl")
		changed := bytes.Replace(data, []byte(`"agent":"agent-3"`), []byte(`"agent":"agent-9"`), 1)
		if err := os.WriteFile(bad, changed, 0o644); err != nil {
			t.Fatal(err)
		}
		if _, err := OpenLedger(bad, signer); !errors.Is(err, ErrBadHash) {
			t.Fatalf("open tampered ledger: %v, want ErrBadHash", err)
		}
	})
	t.Run("cut short", func(t *testing.T) {
		bad := filepath.Join(t.TempDir(), "receipts.jsonl")
		if err := os.WriteFile(bad, data[:len(data)-10], 0o644); err != nil {
			t.Fatal(err)
		}
		if _, err := OpenLedger(bad, signer); !errors.Is(err, ErrBadChain) {
			t.Fatalf("open truncated ledger: %v, want ErrBadChain", err)
		}
	})
	t.Run("missing line", func(t *testing.T) {
		bad := filepath.Join(t.TempDir(), "receipts.jsonl")
		rest := bytes.Join(lines[1:], []byte("\n"))
		if err := os.WriteFile(bad, append(rest, '\n'), 0o644); err != nil {
			t.Fatal(err)
		}
		if _, err := OpenLedger(bad, signer); !errors.Is(err, ErrBadChain) {
			t.Fatalf("open ledger without its first receipt: %v, want ErrBadChain", err)
		}
	})
}

// flakyFile is a ledger file on a disk that fills up.
type flakyFile struct {
	*os.File
	failWrite, failSync, failTruncate bool
}

func (f *flakyFile) Write(p []byte) (int, error) {
	if f.failWrite {
		n, _ := f.File.Write(p[:len(p)/2])
		return n, errors.New("no space left on device")
	}
	return f.File.Write(p)
}

func (f *flakyFile) Sync() error {
	if f.failSync {
		return errors.New("input/output error")
	}
	return f.File.Sync()
}

func (f *flakyFile) Truncate(size int64) error {
	if f.failTruncate {
		return errors.New("input/output error")
	}
	return f.File.Truncate(size)
}

// A receipt that could not be stored leaves nothing behind in the file, so
// the next one and the next start are not harmed by it.
func TestLedgerAfterAFailedWrite(t *testing.T) {
	for name, fail := range map[string]flakyFile{
		"write": {failWrite: true},
		"sync":  {failSync: true},
	} {
		t.Run(name, func(t *testing.T) {
			signer := testSigner(t, 1)
			path := filepath.Join(t.TempDir(), "receipts.jsonl")
			ledger, err := OpenLedger(path, signer)
			if err != nil {
				t.Fatal(err)
			}
			if _, err := ledger.Issue(sampleDraft(0)); err != nil {
				t.Fatal(err)
			}
			disk := ledger.file.(*os.File)
			fail.File = disk
			ledger.file = &fail
			if _, err := ledger.Issue(sampleDraft(1)); err == nil {
				t.Fatal("a receipt that was not stored was issued")
			}
			ledger.file = disk
			if rec, err := ledger.Issue(sampleDraft(2)); err != nil || rec.Seq != 2 {
				t.Fatalf("issue after the failure: seq %d, %v", rec.Seq, err)
			}
			ledger.Close()
			again, err := OpenLedger(path, signer)
			if err != nil {
				t.Fatalf("reopen: %v", err)
			}
			defer again.Close()
			if n := len(again.After(0)); n != 2 {
				t.Fatalf("%d receipts after reopening, want 2", n)
			}
		})
	}

	// If the file cannot be repaired either, no more receipts are made: the
	// gate asks for one before it moves the trunk.
	ledger, err := OpenLedger(filepath.Join(t.TempDir(), "receipts.jsonl"), testSigner(t, 1))
	if err != nil {
		t.Fatal(err)
	}
	defer ledger.Close()
	disk := ledger.file.(*os.File)
	ledger.file = &flakyFile{File: disk, failWrite: true, failTruncate: true}
	if _, err := ledger.Issue(sampleDraft(0)); err == nil {
		t.Fatal("a receipt that was not stored was issued")
	}
	ledger.file = disk
	if _, err := ledger.Prepare(sampleDraft(0)); err == nil {
		t.Fatal("prepared a receipt for a broken ledger file")
	}
}

func TestKeyFile(t *testing.T) {
	path := filepath.Join(t.TempDir(), "signing.key")
	first, err := LoadOrCreateKey(path)
	if err != nil {
		t.Fatal(err)
	}
	info, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	if info.Mode().Perm() != 0o600 {
		t.Fatalf("key file mode = %04o, want 0600", info.Mode().Perm())
	}
	second, err := LoadOrCreateKey(path)
	if err != nil {
		t.Fatal(err)
	}
	if first.KeyID() != second.KeyID() {
		t.Fatal("reloading the key file gave a different key")
	}

	if err := os.Chmod(path, 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := LoadOrCreateKey(path); err == nil {
		t.Fatal("a world-readable key file should be refused")
	}

	other, err := LoadOrCreateKey(filepath.Join(t.TempDir(), "signing.key"))
	if err != nil {
		t.Fatal(err)
	}
	if other.KeyID() == first.KeyID() {
		t.Fatal("two new key files hold the same key")
	}
}

func TestParseSeed(t *testing.T) {
	hexSeed := strings.Repeat("01", 32)
	want := testSigner(t, 1).KeyID()
	for _, text := range []string{
		hexSeed,
		"  " + hexSeed + "\n",
		"AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE=",
		"AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE",
	} {
		seed, err := ParseSeed(text)
		if err != nil {
			t.Fatalf("ParseSeed(%q): %v", text, err)
		}
		s, err := NewSigner(seed)
		if err != nil || s.KeyID() != want {
			t.Fatalf("ParseSeed(%q) gave the wrong key (%v)", text, err)
		}
	}
	for _, text := range []string{"", "abcd", strings.Repeat("01", 31), "not a seed at all, not even close"} {
		if _, err := ParseSeed(text); err == nil {
			t.Errorf("ParseSeed(%q) should fail", text)
		} else if strings.Contains(err.Error(), text) && text != "" {
			t.Errorf("ParseSeed error repeats the secret: %v", err)
		}
	}
	if _, err := NewSigner([]byte("short")); err == nil {
		t.Error("NewSigner should reject a short seed")
	}
}
