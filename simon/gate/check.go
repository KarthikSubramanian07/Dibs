package gate

import (
	"context"
	"errors"
	"os/exec"
	"strings"
	"sync"
	"syscall"
	"time"
	"unicode/utf8"

	"lukechampine.com/blake3"

	"github.com/KarthikSubramanian07/Dibs/simon/gitx"
	"github.com/KarthikSubramanian07/Dibs/simon/receipt"
)

// checkResult is the outcome of one run of the project's check.
type checkResult struct {
	passed   bool
	timedOut bool
	logHash  string // BLAKE3 of everything the check printed
	tail     string // the end of the log
	detail   string // why it did not pass, when neither exit nor log says
	exit     int
}

// runCheck runs the check command with `sh -c` in dir. Standard output and
// standard error are combined into one log. The whole log is hashed for the
// receipt, and only its tail is kept in memory.
func runCheck(ctx context.Context, dir, command string, timeout time.Duration, tailBytes int) (checkResult, error) {
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()

	log := &logSink{hash: blake3.New(32, nil), tail: tailBuffer{max: tailBytes}}
	cmd := exec.CommandContext(ctx, "sh", "-c", command)
	cmd.Dir = dir
	cmd.Env = gitx.Env()
	cmd.Stdout, cmd.Stderr = log, log
	// The check gets its own process group, so that a timeout stops the
	// whole tree (make, compilers, test binaries) and not just the shell.
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	cmd.Cancel = func() error {
		return syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL)
	}
	// A process that the check left in the background may keep the output
	// pipe open. Do not wait for it forever.
	cmd.WaitDelay = 5 * time.Second

	err := cmd.Run()
	if cmd.Process != nil {
		// The check is over, and so is everything it started.
		_ = syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL)
	}
	var sum [32]byte
	log.hash.Sum(sum[:0])
	res := checkResult{logHash: receipt.HashString(sum), tail: log.tail.String()}

	var exit *exec.ExitError
	switch {
	case err == nil:
		res.passed = true
	case errors.Is(err, exec.ErrWaitDelay):
		// The command itself succeeded but left a process holding the
		// pipe. The log may be incomplete, so this is not a pass.
		res.exit = -1
		res.detail = "the check exited but left a background process running that holds its output open"
	case ctx.Err() == context.DeadlineExceeded:
		res.timedOut = true
		res.exit = -1
	case errors.As(err, &exit):
		res.exit = exit.ExitCode()
	default:
		return res, err
	}
	return res, nil
}

// logSink hashes the log and keeps its tail. exec serializes writes when
// stdout and stderr are the same writer, and the mutex covers the read at
// the end.
type logSink struct {
	mu   sync.Mutex
	hash *blake3.Hasher
	tail tailBuffer
}

func (s *logSink) Write(p []byte) (int, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.hash.Write(p)
	s.tail.write(p)
	return len(p), nil
}

// tailBuffer keeps the last max bytes written to it.
type tailBuffer struct {
	max  int
	data []byte
	cut  bool
}

func (b *tailBuffer) write(p []byte) {
	b.data = append(b.data, p...)
	if over := len(b.data) - b.max; over > 0 {
		b.data = append(b.data[:0], b.data[over:]...)
		b.cut = true
	}
}

// String returns the tail as valid UTF-8, starting at a line boundary when
// the beginning was cut off.
func (b *tailBuffer) String() string {
	text := string(b.data)
	if b.cut {
		if nl := strings.IndexByte(text, '\n'); nl >= 0 && nl < len(text)-1 {
			text = text[nl+1:]
		}
	}
	return strings.ToValidUTF8(text, string(utf8.RuneError))
}
