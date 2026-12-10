package core

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"strings"
	"time"
)

// Exec is the Core backed by the `dibs` binary.
type Exec struct {
	// Bin is the path of the dibs binary.
	Bin string
	// Repo is the repository the commands run in.
	Repo string
	// Timeout bounds one command. Zero means one minute.
	Timeout time.Duration
}

// FindBin locates the dibs binary: the DIBS_BIN environment variable if it
// is set, otherwise `dibs` on PATH.
func FindBin() (string, error) {
	if bin := os.Getenv("DIBS_BIN"); bin != "" {
		if _, err := os.Stat(bin); err != nil {
			return "", fmt.Errorf("DIBS_BIN: %w", err)
		}
		return bin, nil
	}
	bin, err := exec.LookPath("dibs")
	if err != nil {
		return "", errors.New("dibs binary not found: set DIBS_BIN or put dibs on PATH")
	}
	return bin, nil
}

// Index runs `dibs index --rev REV --json`.
func (e *Exec) Index(ctx context.Context, rev string) (*Index, error) {
	out, err := e.run(ctx, "index", "--rev", rev, "--json")
	if err != nil {
		return nil, err
	}
	return decodeIndex(out, rev)
}

// Footprint runs `dibs footprint --base BASE --head HEAD --json`.
func (e *Exec) Footprint(ctx context.Context, base, head string) ([]Change, error) {
	out, err := e.run(ctx, "footprint", "--base", base, "--head", head, "--json")
	if err != nil {
		return nil, err
	}
	return decodeFootprint(out)
}

func (e *Exec) run(ctx context.Context, args ...string) ([]byte, error) {
	timeout := e.Timeout
	if timeout == 0 {
		timeout = time.Minute
	}
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()

	cmd := exec.CommandContext(ctx, e.Bin, args...)
	cmd.Dir = e.Repo
	var stdout, stderr bytes.Buffer
	cmd.Stdout, cmd.Stderr = &stdout, &stderr
	if err := cmd.Run(); err != nil {
		if ctx.Err() != nil {
			err = ctx.Err()
		}
		return nil, fmt.Errorf("dibs %s: %w: %s", args[0], err, lastLines(stderr.String(), 5))
	}
	return stdout.Bytes(), nil
}

// lastLines keeps error messages short when a child process is chatty.
func lastLines(text string, n int) string {
	lines := strings.Split(strings.TrimSpace(text), "\n")
	if len(lines) > n {
		lines = lines[len(lines)-n:]
	}
	return strings.Join(lines, " | ")
}
