// Package events is the ordered event stream of PROTOCOL section 8.
//
// Every event gets the next sequence number, is appended to events.jsonl and
// is kept in a bounded in-memory ring. Live subscribers and replays read the
// same encoded bytes, so a recorded run and a live run cannot differ.
package events

import (
	"bufio"
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"sync"
	"time"
)

// Event types that simon emits, as listed in the protocol.
const (
	RunStart      = "run.start"
	RunEnd        = "run.end"
	AgentJoin     = "agent.join"
	AgentLeave    = "agent.leave"
	ClaimGranted  = "claim.granted"
	ClaimDenied   = "claim.denied"
	ClaimQueued   = "claim.queued"
	ClaimReleased = "claim.released"
	ClaimExpired  = "claim.expired"
	ClaimHeadsUp  = "claim.headsup"
	Edit          = "edit"
	EditBlocked   = "edit.blocked"
	LandSubmitted = "land.submitted"
	LandRejected  = "land.rejected"
	LandLanded    = "land.landed"
	ReceiptIssued = "receipt.issued"
	CostSample    = "cost.sample"
	BudgetUpdate  = "budget.update"
)

// IndexError is not in the protocol table. simon emits it when it cannot
// rebuild the entity index after a landing and keeps serving the old one.
const IndexError = "index.error"

// TrunkMoved says the trunk moved without the gate: a push, or a plain
// merge made by an experiment harness. Data: trunk_before and trunk.
const TrunkMoved = "trunk.moved"

// timestampStyle is the `ts` format: UTC with milliseconds.
const timestampStyle = "2006-01-02T15:04:05.000Z"

// Event is one record of the stream.
type Event struct {
	Seq      uint64   `json:"seq"`
	TS       string   `json:"ts"`
	Type     string   `json:"type"`
	Agent    string   `json:"agent,omitempty"`
	Entities []string `json:"entities,omitempty"`
	Data     any      `json:"data"`
	// Scripted marks every event of an agent that is a script and not a
	// model, such as the house bots of a public demo.
	Scripted bool `json:"scripted,omitempty"`
}

// Record is an event in its encoded form: one line of JSON without the
// newline.
type Record struct {
	Seq  uint64
	JSON []byte
}

// Log is the event log. It is safe for concurrent use. Append is cheap and
// never blocks on a subscriber, so it can be called while holding other
// locks. That is what lets the claim table emit events in exactly the order
// its state changes.
type Log struct {
	mu   sync.Mutex
	now  func() time.Time
	path string
	file *os.File
	seq  uint64

	ring  []Record // circular, oldest at head
	head  int
	count int

	subs     map[chan struct{}]struct{}
	writeErr error
	scripted map[string]bool
}

// NewMemory returns a log that keeps only the ring.
func NewMemory(ringSize int, now func() time.Time) *Log {
	if ringSize < 1 {
		ringSize = 1
	}
	return &Log{now: now, ring: make([]Record, ringSize), subs: map[chan struct{}]struct{}{}, scripted: map[string]bool{}}
}

// Open returns a log that also appends to the file at path. If the file
// already has events, numbering continues after the last one.
func Open(path string, ringSize int, now func() time.Time) (*Log, error) {
	last, err := lastSeq(path)
	if err != nil {
		return nil, fmt.Errorf("event log %s: %w", path, err)
	}
	f, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_APPEND, 0o644)
	if err != nil {
		return nil, err
	}
	l := NewMemory(ringSize, now)
	l.path, l.file, l.seq = path, f, last
	return l, nil
}

func lastSeq(path string) (uint64, error) {
	var last uint64
	err := scanFile(path, func(rec Record) bool {
		last = rec.Seq
		return true
	})
	if errors.Is(err, os.ErrNotExist) {
		return 0, nil
	}
	return last, err
}

// scanFile calls visit for every event in the file until visit returns false.
func scanFile(path string, visit func(Record) bool) error {
	f, err := os.Open(path)
	if err != nil {
		return err
	}
	defer f.Close()
	br := bufio.NewReader(f)
	for {
		line, err := br.ReadBytes('\n')
		if err != nil && err != io.EOF {
			return err
		}
		// A line without a newline is a write still in flight (or cut
		// short by a crash). It is not an event yet.
		if err == io.EOF {
			return nil
		}
		line = bytes.TrimRight(line, "\r\n")
		if len(line) == 0 {
			continue
		}
		var head struct {
			Seq uint64 `json:"seq"`
		}
		if err := json.Unmarshal(line, &head); err != nil {
			return fmt.Errorf("bad event line: %w", err)
		}
		if !visit(Record{Seq: head.Seq, JSON: bytes.Clone(line)}) {
			return nil
		}
	}
}

// Append records an event and returns it with its sequence number and time.
func (l *Log) Append(typ, agent string, entities []string, data any) Event {
	if data == nil {
		data = struct{}{}
	}
	l.mu.Lock()
	defer l.mu.Unlock()

	l.seq++
	ev := Event{
		Seq:      l.seq,
		TS:       l.now().UTC().Format(timestampStyle),
		Type:     typ,
		Agent:    agent,
		Entities: entities,
		Data:     data,
		Scripted: agent != "" && l.scripted[agent],
	}
	line, err := encode(ev)
	if err != nil {
		// Event data comes from this program's own types, so this is a
		// bug. Keep the stream gapless and say what went wrong.
		ev.Data = map[string]string{"encode_error": err.Error()}
		line, _ = encode(ev)
	}
	if l.file != nil && l.writeErr == nil {
		if _, err := l.file.Write(append(bytes.Clone(line), '\n')); err != nil {
			l.writeErr = err
		}
	}
	l.push(Record{Seq: ev.Seq, JSON: line})
	for ch := range l.subs {
		select {
		case ch <- struct{}{}:
		default:
		}
	}
	return ev
}

func encode(ev Event) ([]byte, error) {
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(ev); err != nil {
		return nil, err
	}
	return bytes.TrimRight(buf.Bytes(), "\n"), nil
}

func (l *Log) push(rec Record) {
	if l.count < len(l.ring) {
		l.ring[(l.head+l.count)%len(l.ring)] = rec
		l.count++
		return
	}
	l.ring[l.head] = rec
	l.head = (l.head + 1) % len(l.ring)
}

// MarkScripted labels every later event of the agent as scripted.
func (l *Log) MarkScripted(agent string) {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.scripted[agent] = true
}

// Seq returns the sequence number of the newest event.
func (l *Log) Seq() uint64 {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.seq
}

// Err reports the first failure to write the file, if any. The in-memory
// stream keeps working after such a failure.
func (l *Log) Err() error {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.writeErr
}

// Since returns up to max events with a sequence number greater than after,
// oldest first. Events that have left the ring are read back from the file.
// A memory-only log can no longer return them, so the result may start later
// than after+1.
func (l *Log) Since(after uint64, max int) ([]Record, error) {
	l.mu.Lock()
	out, covered := l.fromRing(after, max)
	path := l.path
	l.mu.Unlock()
	if covered || path == "" {
		return out, nil
	}

	// The reader is behind the ring. The file has everything.
	out = out[:0]
	err := scanFile(path, func(rec Record) bool {
		if rec.Seq > after {
			out = append(out, rec)
		}
		return len(out) < max
	})
	return out, err
}

// fromRing copies the events after `after` out of the ring. covered is false
// when the ring no longer holds the event right after `after`.
func (l *Log) fromRing(after uint64, max int) (out []Record, covered bool) {
	if after >= l.seq {
		return nil, true
	}
	oldest := l.seq - uint64(l.count) + 1
	covered = after+1 >= oldest
	skip := 0
	if covered {
		skip = int(after + 1 - oldest)
	}
	for i := skip; i < l.count && len(out) < max; i++ {
		out = append(out, l.ring[(l.head+i)%len(l.ring)])
	}
	return out, covered
}

// Subscribe returns a channel that receives a value some time after each
// Append. Wake-ups are coalesced: a reader that gets one should call Since
// until it returns nothing. Call cancel to stop.
func (l *Log) Subscribe() (wake <-chan struct{}, cancel func()) {
	ch := make(chan struct{}, 1)
	l.mu.Lock()
	l.subs[ch] = struct{}{}
	l.mu.Unlock()
	return ch, func() {
		l.mu.Lock()
		delete(l.subs, ch)
		l.mu.Unlock()
	}
}

// Close closes the file. Appends after Close stay in memory only.
func (l *Log) Close() error {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.file == nil {
		return nil
	}
	err := l.file.Close()
	l.file = nil
	return err
}
