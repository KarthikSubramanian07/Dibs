package receipt

import (
	"bytes"
	"crypto/ed25519"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"os"
	"testing"
)

// vectorsPath is the shared file that this package and the Rust crate
// dibs-receipt must agree on, byte for byte. See spec/vectors/README.md.
const vectorsPath = "../../spec/vectors/receipts.json"

type vectorKey struct {
	SeedHex      string `json:"seed_hex"`
	SeedB64      string `json:"seed_b64"`
	PublicKeyHex string `json:"public_key_hex"`
	PublicKeyB64 string `json:"public_key_b64"`
	KeyID        string `json:"key_id"`
}

type vectors struct {
	FormatVersion int       `json:"format_version"`
	Key           vectorKey `json:"key"`
	OtherKey      vectorKey `json:"other_key"`
	Receipts      []struct {
		Name      string          `json:"name"`
		Receipt   json.RawMessage `json:"receipt"`
		Canonical string          `json:"canonical"`
		Hash      string          `json:"hash"`
		Sig       string          `json:"sig"`
	} `json:"receipts"`
	Ledger struct {
		Count    int    `json:"count"`
		FirstSeq uint64 `json:"first_seq"`
		LastSeq  uint64 `json:"last_seq"`
		Head     string `json:"head"`
	} `json:"ledger"`
	Canonical []struct {
		Name      string `json:"name"`
		Input     string `json:"input"`
		Canonical string `json:"canonical"`
		Hash      string `json:"hash"`
	} `json:"canonical"`
	Rejected []struct {
		Name  string `json:"name"`
		Rule  string `json:"rule"`
		Input string `json:"input"`
	} `json:"rejected"`
	Negative []struct {
		Name   string   `json:"name"`
		Reader string   `json:"reader"`
		Ledger []string `json:"ledger"`
		Expect struct {
			Index int    `json:"index"`
			Code  string `json:"code"`
		} `json:"expect"`
	} `json:"negative"`
}

func loadVectors(t *testing.T) vectors {
	t.Helper()
	data, err := os.ReadFile(vectorsPath)
	if errors.Is(err, os.ErrNotExist) {
		t.Skipf("%s is not there: this module was checked out without the rest of the repository", vectorsPath)
	}
	if err != nil {
		t.Fatal(err)
	}
	var v vectors
	if err := json.Unmarshal(data, &v); err != nil {
		t.Fatal(err)
	}
	if v.FormatVersion != 1 {
		t.Fatalf("vector file format %d, this test reads format 1", v.FormatVersion)
	}
	if len(v.Receipts) == 0 || len(v.Canonical) == 0 || len(v.Rejected) == 0 || len(v.Negative) == 0 {
		t.Fatalf("vector file is missing a section: %d receipts, %d canonical, %d rejected, %d negative",
			len(v.Receipts), len(v.Canonical), len(v.Rejected), len(v.Negative))
	}
	return v
}

func vectorSigner(t *testing.T, k vectorKey) *Signer {
	t.Helper()
	seed, err := hex.DecodeString(k.SeedHex)
	if err != nil {
		t.Fatal(err)
	}
	s, err := NewSigner(seed)
	if err != nil {
		t.Fatal(err)
	}
	return s
}

func TestVectorKeys(t *testing.T) {
	v := loadVectors(t)
	for name, k := range map[string]vectorKey{"key": v.Key, "other_key": v.OtherKey} {
		s := vectorSigner(t, k)
		if got := hex.EncodeToString(s.PublicKey()); got != k.PublicKeyHex {
			t.Errorf("%s: public key %s, want %s", name, got, k.PublicKeyHex)
		}
		if got := base64.StdEncoding.EncodeToString(s.PublicKey()); got != k.PublicKeyB64 {
			t.Errorf("%s: public key %s, want %s", name, got, k.PublicKeyB64)
		}
		if s.KeyID() != k.KeyID {
			t.Errorf("%s: key id %s, want %s", name, s.KeyID(), k.KeyID)
		}
		fromB64, err := ParseSeed(k.SeedB64)
		if err != nil || !bytes.Equal(fromB64, mustHex(t, k.SeedHex)) {
			t.Errorf("%s: the base64 seed does not parse to the hex seed: %v", name, err)
		}
	}
}

func mustHex(t *testing.T, s string) []byte {
	t.Helper()
	b, err := hex.DecodeString(s)
	if err != nil {
		t.Fatal(err)
	}
	return b
}

// TestVectorReceipts reproduces every receipt vector bit for bit: the
// canonical form, the hash and the signature, both from the JSON text (the
// reading side) and from the decoded struct (the writing side).
func TestVectorReceipts(t *testing.T) {
	v := loadVectors(t)
	signer := vectorSigner(t, v.Key)
	var docs [][]byte
	for _, tc := range v.Receipts {
		t.Run(tc.Name, func(t *testing.T) {
			input, err := HashInput(tc.Receipt)
			if err != nil {
				t.Fatalf("HashInput: %v", err)
			}
			if string(input) != tc.Canonical {
				t.Fatalf("canonical form\n got %s\nwant %s", input, tc.Canonical)
			}
			sum := Sum(input)
			if HashString(sum) != tc.Hash {
				t.Fatalf("hash %s, want %s", HashString(sum), tc.Hash)
			}
			sig := base64.StdEncoding.EncodeToString(ed25519.Sign(signer.priv, sum[:]))
			if sig != tc.Sig {
				t.Fatalf("signature %s, want %s", sig, tc.Sig)
			}

			rec, err := Verify(tc.Receipt, signer.PublicKey())
			if err != nil {
				t.Fatalf("Verify: %v", err)
			}
			if rec.Hash != tc.Hash || rec.Sig != tc.Sig {
				t.Fatalf("the receipt's own hash and sig differ from the vector's")
			}

			// The writer: sealing the same content gives the same receipt.
			sealed, err := signer.Seal(rec)
			if err != nil {
				t.Fatalf("Seal: %v", err)
			}
			if sealed.Hash != tc.Hash || sealed.Sig != tc.Sig || sealed.KeyID != v.Key.KeyID {
				t.Fatalf("Seal gave hash %s sig %s", sealed.Hash, sealed.Sig)
			}
			line, err := Marshal(sealed)
			if err != nil {
				t.Fatal(err)
			}
			if again, err := HashInput(line); err != nil || string(again) != tc.Canonical {
				t.Fatalf("the ledger line of the sealed receipt has another canonical form: %v\n%s", err, again)
			}

			// The other key must not verify it.
			if _, err := Verify(tc.Receipt, vectorSigner(t, v.OtherKey).PublicKey()); !errors.Is(err, ErrBadSignature) {
				t.Fatalf("Verify under other_key: %v", err)
			}
		})
		docs = append(docs, tc.Receipt)
	}

	recs, err := VerifyChain(docs, signer.PublicKey())
	if err != nil {
		t.Fatalf("the receipts do not verify as a chain: %v", err)
	}
	last := recs[len(recs)-1]
	if len(recs) != v.Ledger.Count || recs[0].Seq != v.Ledger.FirstSeq || last.Seq != v.Ledger.LastSeq || last.Hash != v.Ledger.Head {
		t.Fatalf("chain of %d from seq %d to %d with head %s, want %+v", len(recs), recs[0].Seq, last.Seq, last.Hash, v.Ledger)
	}
}

func TestVectorCanonical(t *testing.T) {
	v := loadVectors(t)
	for _, tc := range v.Canonical {
		t.Run(tc.Name, func(t *testing.T) {
			got, err := Canonical([]byte(tc.Input))
			if err != nil {
				t.Fatalf("Canonical: %v", err)
			}
			if string(got) != tc.Canonical {
				t.Fatalf("canonical form\n got %s\nwant %s", got, tc.Canonical)
			}
			if h := HashString(Sum(got)); h != tc.Hash {
				t.Fatalf("hash %s, want %s", h, tc.Hash)
			}
		})
	}
}

func TestVectorRejected(t *testing.T) {
	v := loadVectors(t)
	for _, tc := range v.Rejected {
		t.Run(tc.Name, func(t *testing.T) {
			if got, err := Canonical([]byte(tc.Input)); err == nil {
				t.Fatalf("Canonical(%q) = %s, want it refused (rule %s)", tc.Input, got, tc.Rule)
			}
		})
	}
}

// TestVectorNegative checks that every damaged ledger is refused at the
// entry the vector names. That includes the vectors marked "strict", which
// a lenient reader may skip: this package is as strict as the Rust reader.
func TestVectorNegative(t *testing.T) {
	v := loadVectors(t)
	pub := vectorSigner(t, v.Key).PublicKey()
	for _, tc := range v.Negative {
		t.Run(tc.Name, func(t *testing.T) {
			docs := make([][]byte, len(tc.Ledger))
			for i, line := range tc.Ledger {
				docs[i] = []byte(line)
			}
			_, err := VerifyChain(docs, pub)
			var chainErr *ChainError
			if !errors.As(err, &chainErr) {
				t.Fatalf("VerifyChain: %v, want a failure at entry %d (%s)", err, tc.Expect.Index, tc.Expect.Code)
			}
			if chainErr.Index != tc.Expect.Index {
				t.Fatalf("failed at entry %d (%v), want entry %d (%s)", chainErr.Index, chainErr.Err, tc.Expect.Index, tc.Expect.Code)
			}
			// The same kind of failure as the Rust verifier reports.
			want := map[string]error{
				"malformed": ErrMalformed, "hash_mismatch": ErrBadHash,
				"key_mismatch": ErrBadSignature, "bad_signature": ErrBadSignature,
				"seq_gap": ErrBadChain, "prev_mismatch": ErrBadChain,
			}[tc.Expect.Code]
			if want == nil {
				t.Fatalf("vector uses a code this test does not know: %s", tc.Expect.Code)
			}
			if !errors.Is(err, want) {
				t.Fatalf("failed with %v, want the kind %v (%s)", chainErr.Err, want, tc.Expect.Code)
			}
		})
	}
}
