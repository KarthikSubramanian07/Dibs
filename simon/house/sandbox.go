// Package house is simon's public demo mode: one process that serves the
// built web app, recorded runs, and a live sandbox where visitors call dibs
// on real functions next to scripted house bots.
//
// Visitors never send code. They join, call dibs, release, and ask the
// house to land a change; the house writes that change itself (a counter
// in the function body or on the variable's line), commits it and takes it
// through the real gate. Everything lives in a temporary directory and is gone on restart.
package house

import (
	"context"
	"fmt"
	"os"
	"path/filepath"

	"github.com/KarthikSubramanian07/Dibs/simon/gitx"
)

// SandboxFiles is the code in the sandbox repository: a small pantry
// service in Python, with calls between functions so that the coupling
// graph has edges to show.
var SandboxFiles = map[string]string{
	"pantry/stock.py": `"""Stock levels of the pantry."""

LOW_WATER = 3


def count(shelf, item):
    return shelf.get(item, 0)


def add(shelf, item, n):
    shelf[item] = count(shelf, item) + n
    return shelf[item]


def take(shelf, item, n):
    have = count(shelf, item)
    if n > have:
        raise ValueError("not enough " + item)
    shelf[item] = have - n
    return shelf[item]


def is_low(shelf, item):
    return count(shelf, item) <= LOW_WATER
`,
	"pantry/prices.py": `"""Prices, in cents."""

PRICES = {"flour": 250, "rice": 180, "beans": 120, "oil": 640}


def price(item):
    return PRICES.get(item, 0)


def total(order):
    return sum(price(item) * n for item, n in order.items())


def discount(order, percent):
    return total(order) * (100 - percent) // 100


def format_cents(cents):
    return "$" + str(cents // 100) + "." + str(cents % 100).zfill(2)
`,
	"pantry/orders.py": `"""Orders against the shelf."""

from pantry.stock import take, is_low
from pantry.prices import total, format_cents


def fill(shelf, order):
    for item, n in order.items():
        take(shelf, item, n)
    return receipt_line(order)


def receipt_line(order):
    return "order of " + str(len(order)) + " items, " + format_cents(total(order))


def reorder_list(shelf, items):
    return [item for item in items if is_low(shelf, item)]
`,
	"pantry/report.py": `"""A daily report."""

from pantry.stock import count
from pantry.prices import price, format_cents


def shelf_value(shelf):
    return sum(price(item) * count(shelf, item) for item in shelf)


def summary(shelf):
    return "shelf worth " + format_cents(shelf_value(shelf))


def headline(shelf):
    return summary(shelf).upper()
`,
	"README.md": "# sandbox\n\nA pantry service that the Dibs house bots and visitors edit together.\nIt is created fresh every time the house starts.\n",
}

// NewSandbox creates the sandbox repository in dir with one commit on
// main and returns it. Its own work tree is left on a detached HEAD, so
// that nothing falls behind when the gate moves main.
func NewSandbox(ctx context.Context, dir string) (gitx.Repo, error) {
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return gitx.Repo{}, err
	}
	for path, content := range SandboxFiles {
		full := filepath.Join(dir, filepath.FromSlash(path))
		if err := os.MkdirAll(filepath.Dir(full), 0o755); err != nil {
			return gitx.Repo{}, err
		}
		if err := os.WriteFile(full, []byte(content), 0o644); err != nil {
			return gitx.Repo{}, err
		}
	}
	repo := gitx.Repo{Dir: dir}
	env := commitEnv("house")
	for _, args := range [][]string{
		{"init", "--quiet", "--initial-branch=main"},
		{"add", "--all"},
		{"-c", "commit.gpgsign=false", "commit", "--quiet", "-m", "Start the pantry"},
		{"checkout", "--quiet", "--detach"},
	} {
		if _, err := repo.RunIn(ctx, dir, env, args...); err != nil {
			return gitx.Repo{}, fmt.Errorf("sandbox: git %s: %w", args[0], err)
		}
	}
	return repo, nil
}

// commitEnv names the author of house commits.
func commitEnv(name string) []string {
	return []string{
		"GIT_AUTHOR_NAME=" + name, "GIT_AUTHOR_EMAIL=" + name + "@house.invalid",
		"GIT_COMMITTER_NAME=" + name, "GIT_COMMITTER_EMAIL=" + name + "@house.invalid",
	}
}
