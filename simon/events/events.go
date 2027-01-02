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
	"fmt"
	"io"
	"os"
	"sort"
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
	size int64 // of the file
	// marks are the offsets of some events in the file, so that Since can
	// start near the one it needs.
	marks []mark

	ring  []Record // circular, oldest at head
	head  int
	count int

	subs     map[chan struct{}]struct{}
	writeErr error
	scripted map[string]bool
}

// mark is where the line of one event starts in the file.
type mark struct {
	seq    uint64
	offset int64
}

// markEvery is how many events apart two marks are at least.
const markEvery = 256

// NewMemory returns a log that keeps only the ring.
func NewMemory(ringSize int, now func() time.Time) *Log {
	if ringSize < 1 {
		ringSize = 1
	}
	return &Log{now: now, ring: make([]Record, ringSize), subs: map[chan struct{}]struct{}{}, scripted: map[string]bool{}}
}

// Open returns a log that also appends to the file at path. If the file
// already has events, numbering continues after the last one. A last line
// that a crash cut short is removed, so that the next event starts a line of
// its own.
func Open(path string, ringSize int, now func() time.Time) (*Log, error) {
	f, err := os.OpenFile(path, os.O_RDWR|os.O_CREATE|os.O_APPEND, 0o644)
	if err != nil {
		return nil, err
	}
	l := NewMemory(ringSize, now)
	l.path, l.file = path, f
	if err := l.load(); err != nil {
		f.Close()
		return nil, fmt.Errorf("event log %s: %w", path, err)
	}
	return l, nil
}

// load finds the last event and the marks of an existing file and repairs
// its end.
func (l *Log) load() error {
	end, tail, err := scan(l.file, func(rec Record, offset int64) bool {
		l.seq = rec.Seq
		l.addMark(rec.Seq, offset)
		return true
	})
	if err != nil {
		return err
	}
	l.size = end
	if len(tail) == 0 {
		return nil
	}
	if seq, err := seqOf(tail); err == nil && seq > l.seq {
		// The whole event was written and only its newline is missing.
		if _, err := l.file.Write([]byte{'\n'}); err != nil {
			return err
		}
		l.seq = seq
		l.addMark(seq, end)
		l.size = end + int64(len(tail)) + 1
		return nil
	}
	return l.file.Truncate(end)
}

func (l *Log) addMark(seq uint64, offset int64) {
	if n := len(l.marks); n == 0 || seq >= l.marks[n-1].seq+markEvery {
		l.marks = append(l.marks, mark{seq, offset})
	}
}

// scan calls visit for every event that r holds, with the offset of its
// line from where r starts, until visit returns false. At the end of r it
// returns the offset after the last complete line and what follows it: a
// line without a newline is a write still in flight, or cut short by a
// crash, and not an event yet.
func scan(r io.Reader, visit func(rec Record, offset int64) bool) (end int64, tail []byte, err error) {
	br := bufio.NewReader(r)
	for {
		line, err := br.ReadBytes('\n')
		if err == io.EOF {
			return end, line, nil
		}
		if err != nil {
			return end, nil, err
		}
		offset := end
		end += int64(len(line))
		line = bytes.TrimRight(line, "\r\n")
		if len(line) == 0 {
			continue
		}
		seq, err := seqOf(line)
		if err != nil {
			return end, nil, fmt.Errorf("bad event line: %w", err)
		}
		if !visit(Record{Seq: seq, JSON: line}, offset) {
			return end, nil, nil
		}
	}
}

func seqOf(line []byte) (uint64, error) {
	var head struct {
		Seq uint64 `json:"seq"`
	}
	err := json.Unmarshal(line, &head)
	return head.Seq, err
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
		n, err := l.file.Write(append(bytes.Clone(line), '\n'))
		if err != nil {
			l.writeErr = err
		} else {
			l.addMark(ev.Seq, l.size)
		}
		l.size += int64(n)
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
	var start int64
	if i := sort.Search(len(l.marks), func(i int) bool { return l.marks[i].seq > after+1 }); i > 0 {
		start = l.marks[i-1].offset
	}
	l.mu.Unlock()
	if covered || path == "" {
		return out, nil
	}

	// The reader is behind the ring. The file has everything.
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	if _, err := f.Seek(start, io.SeekStart); err != nil {
		return nil, err
	}
	out = out[:0]
	_, _, err = scan(f, func(rec Record, _ int64) bool {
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
