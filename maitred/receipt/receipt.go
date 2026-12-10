package receipt

import (
	"bytes"
	"crypto/ed25519"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"time"
)

// Version is the receipt format version this package writes.
const Version = 1

// TimeLayout is the `ts` format: UTC, whole seconds.
const TimeLayout = "2006-01-02T15:04:05Z"

// EntityChange is one footprint entry: an entity and how it changed.
type EntityChange struct {
	ID     string `json:"id"`
	Change string `json:"change"`
}

// Check records the check that the merged tree passed.
type Check struct {
	Cmd        string `json:"cmd"`
	Passed     bool   `json:"passed"`
	DurationMS uint64 `json:"duration_ms"`
	LogHash    string `json:"log_hash"`
}

// Cost is what the agent harness reported between two landings. All fields
// are integers because the canonical form has no floats. Money is in
// millionths of a dollar.
type Cost struct {
	Model           string `json:"model"`
	InputTokens     uint64 `json:"input_tokens"`
	OutputTokens    uint64 `json:"output_tokens"`
	CacheReadTokens uint64 `json:"cache_read_tokens"`
	MicroUSD        uint64 `json:"micro_usd"`
	WallMS          uint64 `json:"wall_ms"`
}

// Receipt is the signed record of one landing.
type Receipt struct {
	V              int            `json:"v"`
	Seq            uint64         `json:"seq"`
	Prev           string         `json:"prev"`
	TS             string         `json:"ts"`
	Agent          string         `json:"agent"`
	Intent         string         `json:"intent"`
	TrunkBefore    string         `json:"trunk_before"`
	TrunkAfter     string         `json:"trunk_after"`
	Entities       []EntityChange `json:"entities"`
	Check          Check          `json:"check"`
	Cost           Cost           `json:"cost"`
	RejectedBefore uint64         `json:"rejected_before"`
	KeyID          string         `json:"key_id"`
	Hash           string         `json:"hash"`
	Sig            string         `json:"sig"`
}

// Draft holds the fields of a receipt that the caller decides. The ledger
// fills in the rest: version, sequence number, chain link, key id, hash and
// signature.
type Draft struct {
	Time           time.Time
	Agent          string
	Intent         string
	TrunkBefore    string
	TrunkAfter     string
	Entities       []EntityChange
	Check          Check
	Cost           Cost
	RejectedBefore uint64
}

// Errors returned by verification.
var (
	ErrMalformed    = errors.New("not a version 1 receipt")
	ErrBadHash      = errors.New("receipt hash does not match its contents")
	ErrBadSignature = errors.New("receipt signature is not valid")
	ErrBadChain     = errors.New("receipt chain is broken")
)

// ChainError says which entry of a ledger failed verification.
type ChainError struct {
	// Index is the position of the entry in the ledger, from zero.
	Index int
	Err   error
}

func (e *ChainError) Error() string { return fmt.Sprintf("ledger entry %d: %v", e.Index, e.Err) }

func (e *ChainError) Unwrap() error { return e.Err }

// Marshal encodes a receipt as one line of JSON without HTML escaping, so
// intents that contain <, > or & read the same in the ledger as in the
// canonical form.
func Marshal(r Receipt) ([]byte, error) {
	if r.Entities == nil {
		r.Entities = []EntityChange{}
	}
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(r); err != nil {
		return nil, err
	}
	return bytes.TrimRight(buf.Bytes(), "\n"), nil
}

// HashInput returns the canonical bytes that a receipt's hash covers: the
// whole document without the `hash` and `sig` members. It works on raw JSON
// so that members this version does not know about are still covered.
func HashInput(doc []byte) ([]byte, error) {
	v, err := parse(doc)
	if err != nil {
		return nil, err
	}
	obj, ok := v.(object)
	if !ok {
		return nil, fmt.Errorf("%w: a receipt must be a JSON object", ErrNotCanonical)
	}
	delete(obj, "hash")
	delete(obj, "sig")
	var buf bytes.Buffer
	writeValue(&buf, obj)
	return buf.Bytes(), nil
}

// Signer signs receipts with one Ed25519 key.
type Signer struct {
	priv  ed25519.PrivateKey
	pub   ed25519.PublicKey
	keyID string
}

// NewSigner derives a signer from a 32 byte Ed25519 seed.
func NewSigner(seed []byte) (*Signer, error) {
	if len(seed) != ed25519.SeedSize {
		return nil, fmt.Errorf("signing seed must be %d bytes, got %d", ed25519.SeedSize, len(seed))
	}
	priv := ed25519.NewKeyFromSeed(seed)
	pub := priv.Public().(ed25519.PublicKey)
	return &Signer{priv: priv, pub: pub, keyID: KeyID(pub)}, nil
}

// KeyID names a public key by the BLAKE3 hash of its 32 raw bytes.
func KeyID(pub ed25519.PublicKey) string {
	return HashString(Sum(pub))
}

// PublicKey returns the verification key.
func (s *Signer) PublicKey() ed25519.PublicKey { return s.pub }

// KeyID returns the id that receipts signed by this signer carry.
func (s *Signer) KeyID() string { return s.keyID }

// Seal fills in `key_id`, `hash` and `sig` of a receipt whose other fields
// are final. The signature is over the 32 raw hash bytes, not over the hex
// text, so a verifier needs no agreement on text encoding.
func (s *Signer) Seal(r Receipt) (Receipt, error) {
	r.KeyID = s.keyID
	r.Hash, r.Sig = "", ""
	doc, err := Marshal(r)
	if err != nil {
		return Receipt{}, err
	}
	input, err := HashInput(doc)
	if err != nil {
		return Receipt{}, err
	}
	sum := Sum(input)
	r.Hash = HashString(sum)
	r.Sig = base64.StdEncoding.EncodeToString(ed25519.Sign(s.priv, sum[:]))
	return r, nil
}

// Verify checks one receipt document against a public key. The checks run
// in a fixed order, the same as in the Rust verifier: the document is
// exactly a version 1 receipt, `hash` is the BLAKE3 hash of the canonical
// form, `key_id` names the key, and `sig` is a valid signature over the raw
// hash bytes.
func Verify(doc []byte, pub ed25519.PublicKey) (Receipt, error) {
	r, sum, err := checkHash(doc)
	if err != nil {
		return Receipt{}, err
	}
	if r.KeyID != KeyID(pub) {
		return Receipt{}, fmt.Errorf("%w: receipt %d is signed by key %s", ErrBadSignature, r.Seq, r.KeyID)
	}
	if !validSignature(r.Sig, sum, pub) {
		return Receipt{}, fmt.Errorf("%w: receipt %d", ErrBadSignature, r.Seq)
	}
	return r, nil
}

// validSignature accepts one spelling per signature: padded standard base64
// with no stray bits.
func validSignature(sig string, sum [32]byte, pub ed25519.PublicKey) bool {
	raw, err := base64.StdEncoding.Strict().DecodeString(sig)
	return err == nil && len(raw) == ed25519.SignatureSize && ed25519.Verify(pub, sum[:], raw)
}

// checkHash decodes a receipt strictly and recomputes its hash.
func checkHash(doc []byte) (Receipt, [32]byte, error) {
	var zero [32]byte
	r, err := decodeStrict(doc)
	if err != nil {
		return Receipt{}, zero, err
	}
	input, err := HashInput(doc)
	if err != nil {
		return Receipt{}, zero, fmt.Errorf("%w: %v", ErrMalformed, err)
	}
	sum := Sum(input)
	if r.Hash != HashString(sum) {
		return Receipt{}, zero, fmt.Errorf("%w: receipt %d", ErrBadHash, r.Seq)
	}
	return r, sum, nil
}

// decodeStrict reads a document that must be exactly a version 1 receipt:
// every member present, none unknown, every value of the right type and
// spelling. A reader that verified a receipt it only partly understood
// would vouch for content it never looked at.
func decodeStrict(doc []byte) (Receipt, error) {
	canonical, err := Canonical(doc)
	if err != nil {
		return Receipt{}, fmt.Errorf("%w: %v", ErrMalformed, err)
	}
	var r Receipt
	dec := json.NewDecoder(bytes.NewReader(doc))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&r); err != nil {
		return Receipt{}, fmt.Errorf("%w: %v", ErrMalformed, err)
	}
	if r.V != Version {
		return Receipt{}, fmt.Errorf("%w: unsupported version %d", ErrMalformed, r.V)
	}
	// Writing the decoded receipt back must give the same canonical form.
	// That catches what the decoder lets through: a missing member, a
	// null, or a member name in the wrong case.
	again, err := Marshal(r)
	if err == nil {
		again, err = Canonical(again)
	}
	if err != nil || !bytes.Equal(canonical, again) {
		return Receipt{}, fmt.Errorf("%w: members do not match the format", ErrMalformed)
	}
	for name, digest := range map[string]string{"prev": r.Prev, "key_id": r.KeyID, "hash": r.Hash, "check.log_hash": r.Check.LogHash} {
		if _, err := ParseHash(digest); err != nil {
			return Receipt{}, fmt.Errorf("%w: %s: %v", ErrMalformed, name, err)
		}
	}
	for _, e := range r.Entities {
		switch e.Change {
		case "body", "sig", "add", "del":
		default:
			return Receipt{}, fmt.Errorf("%w: unknown change %q", ErrMalformed, e.Change)
		}
	}
	return r, nil
}

// VerifyChain checks a whole ledger: every receipt verifies against the key,
// sequence numbers count up from 1 and each `prev` is the hash of the
// receipt before it. A failure is a *ChainError that names the entry.
func VerifyChain(docs [][]byte, pub ed25519.PublicKey) ([]Receipt, error) {
	out := make([]Receipt, 0, len(docs))
	prev := ZeroHash
	for i, doc := range docs {
		r, err := Verify(doc, pub)
		if err == nil {
			err = checkLink(r, uint64(i+1), prev)
		}
		if err != nil {
			return nil, &ChainError{Index: i, Err: err}
		}
		prev = r.Hash
		out = append(out, r)
	}
	return out, nil
}

func checkLink(r Receipt, wantSeq uint64, wantPrev string) error {
	if r.Seq != wantSeq {
		return fmt.Errorf("%w: found seq %d where %d belongs", ErrBadChain, r.Seq, wantSeq)
	}
	if r.Prev != wantPrev {
		return fmt.Errorf("%w: receipt %d does not link to receipt %d", ErrBadChain, r.Seq, wantSeq-1)
	}
	return nil
}
