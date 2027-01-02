package receipt

import (
	"bufio"
	"bytes"
	"fmt"
	"io"
	"os"
	"sync"
)

// Ledger is the append-only list of receipts. It assigns sequence numbers,
// links each receipt to the one before and signs it. With a file behind it,
// every receipt is written and synced before Issue returns, so a receipt
// that a client has seen is on disk.
type Ledger struct {
	mu       sync.Mutex
	signer   *Signer
	file     file
	size     int64 // of the file, up to the end of the last receipt
	broken   error // the file ends in something that is not a receipt
	receipts []Receipt
	lines    [][]byte
}

// file is what the ledger needs from its *os.File.
type file interface {
	io.Writer
	Sync() error
	Truncate(size int64) error
	Close() error
}

// NewMemoryLedger returns a ledger that keeps receipts in memory only.
func NewMemoryLedger(signer *Signer) *Ledger {
	return &Ledger{signer: signer}
}

// OpenLedger opens or creates a ledger file with one receipt per line and
// verifies what is already in it. Receipts signed with the current key get a
// full signature check. Receipts signed with an older key are checked for
// hash and chain only, because the ledger does not keep old public keys.
func OpenLedger(path string, signer *Signer) (*Ledger, error) {
	f, err := os.OpenFile(path, os.O_RDWR|os.O_CREATE|os.O_APPEND, 0o644)
	if err != nil {
		return nil, err
	}
	l := &Ledger{signer: signer, file: f}
	if err := l.load(f); err != nil {
		f.Close()
		return nil, fmt.Errorf("ledger %s: %w", path, err)
	}
	if l.size, err = f.Seek(0, io.SeekEnd); err != nil {
		f.Close()
		return nil, err
	}
	return l, nil
}

func (l *Ledger) load(r io.Reader) error {
	br := bufio.NewReader(r)
	prev := ZeroHash
	for {
		line, err := br.ReadBytes('\n')
		if err != nil && err != io.EOF {
			return err
		}
		atEOF := err == io.EOF
		line = bytes.TrimSpace(line)
		if len(line) > 0 {
			if atEOF {
				// A line without its newline is a write that was cut
				// short. Refusing to start is safer than guessing.
				return fmt.Errorf("%w: last line is incomplete", ErrBadChain)
			}
			rec, err := l.verifyStored(line)
			if err != nil {
				return err
			}
			if err := checkLink(rec, uint64(len(l.receipts)+1), prev); err != nil {
				return err
			}
			prev = rec.Hash
			l.receipts = append(l.receipts, rec)
			l.lines = append(l.lines, bytes.Clone(line))
		}
		if atEOF {
			return nil
		}
	}
}

func (l *Ledger) verifyStored(line []byte) (Receipt, error) {
	rec, sum, err := checkHash(line)
	if err != nil {
		return Receipt{}, err
	}
	if rec.KeyID != l.signer.KeyID() {
		return rec, nil
	}
	if !validSignature(rec.Sig, sum, l.signer.PublicKey()) {
		return Receipt{}, fmt.Errorf("%w: receipt %d", ErrBadSignature, rec.Seq)
	}
	return rec, nil
}

// Issue turns a draft into the next receipt of the chain and stores it.
func (l *Ledger) Issue(d Draft) (Receipt, error) {
	rec, err := l.Prepare(d)
	if err != nil {
		return Receipt{}, err
	}
	return rec, l.Append(rec)
}

// Prepare builds and signs the receipt that would come next, without
// storing it. The gate prepares the receipt before it moves the trunk, so
// that a landing whose receipt cannot be made never happens, and appends it
// right after.
func (l *Ledger) Prepare(d Draft) (Receipt, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.broken != nil {
		return Receipt{}, l.broken
	}

	prev := ZeroHash
	if n := len(l.receipts); n > 0 {
		prev = l.receipts[n-1].Hash
	}
	entities := d.Entities
	if entities == nil {
		entities = []EntityChange{}
	}
	return l.signer.Seal(Receipt{
		V:              Version,
		Seq:            uint64(len(l.receipts) + 1),
		Prev:           prev,
		TS:             d.Time.UTC().Format(TimeLayout),
		Agent:          d.Agent,
		Intent:         d.Intent,
		TrunkBefore:    d.TrunkBefore,
		TrunkAfter:     d.TrunkAfter,
		Entities:       entities,
		Check:          d.Check,
		Cost:           d.Cost,
		RejectedBefore: d.RejectedBefore,
	})
}

// Append stores a prepared receipt. It must still be the next one in the
// chain.
func (l *Ledger) Append(rec Receipt) error {
	l.mu.Lock()
	defer l.mu.Unlock()

	prev := ZeroHash
	if n := len(l.receipts); n > 0 {
		prev = l.receipts[n-1].Hash
	}
	if err := checkLink(rec, uint64(len(l.receipts)+1), prev); err != nil {
		return err
	}
	line, err := Marshal(rec)
	if err != nil {
		return err
	}
	if l.file != nil {
		if err := l.store(append(bytes.Clone(line), '\n')); err != nil {
			return fmt.Errorf("store receipt %d: %w", rec.Seq, err)
		}
	}
	l.receipts = append(l.receipts, rec)
	l.lines = append(l.lines, line)
	return nil
}

// store appends one line to the file and syncs it. If that fails, the file
// is cut back to the receipts it had, so that a later receipt does not
// follow half a line.
func (l *Ledger) store(line []byte) error {
	if l.broken != nil {
		return l.broken
	}
	_, err := l.file.Write(line)
	if err == nil {
		err = l.file.Sync()
	}
	if err == nil {
		l.size += int64(len(line))
		return nil
	}
	if cut := l.file.Truncate(l.size); cut != nil {
		l.broken = fmt.Errorf("the ledger file may end in an incomplete receipt and could not be repaired: %w", cut)
	}
	return err
}

// After returns the receipts with a sequence number greater than seq.
func (l *Ledger) After(seq uint64) []Receipt {
	l.mu.Lock()
	defer l.mu.Unlock()
	if seq >= uint64(len(l.receipts)) {
		return []Receipt{}
	}
	return append([]Receipt{}, l.receipts[seq:]...)
}

// Raw returns the stored JSON of the receipts after seq, exactly as signed.
// Serving these bytes instead of re-encoding keeps members that a newer
// writer added and this version does not know.
func (l *Ledger) Raw(seq uint64) [][]byte {
	l.mu.Lock()
	defer l.mu.Unlock()
	if seq >= uint64(len(l.lines)) {
		return [][]byte{}
	}
	return append([][]byte{}, l.lines[seq:]...)
}

// Last returns the newest receipt, if there is one.
func (l *Ledger) Last() (Receipt, bool) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if len(l.receipts) == 0 {
		return Receipt{}, false
	}
	return l.receipts[len(l.receipts)-1], true
}

// Signer returns the key this ledger signs with.
func (l *Ledger) Signer() *Signer { return l.signer }

// Close releases the ledger file.
func (l *Ledger) Close() error {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.file == nil {
		return nil
	}
	err := l.file.Close()
	l.file = nil
	return err
}
