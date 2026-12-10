package house

import (
	"context"
	"errors"
	"math/rand/v2"
	"time"

	"github.com/KarthikSubramanian07/Dibs/simon/claims"
	"github.com/KarthikSubramanian07/Dibs/simon/coord"
	"github.com/KarthikSubramanian07/Dibs/simon/core"
)

// BotModel is the model name every house bot joins with.
const BotModel = "scripted house bot (no model)"

// BotNames are the house bots, in the order they join.
var BotNames = []string{"house-ada", "house-lin", "house-kay", "house-oz", "house-bea", "house-sol"}

// intents are what the bots say they are doing. They are scripts: the
// change they land is always the same counter.
var intents = []string{
	"tidy the error message",
	"handle an empty shelf",
	"round prices the same way everywhere",
	"make the report shorter",
	"guard against negative counts",
	"name the magic numbers",
}

// Bot is a scripted agent. It loops: call dibs on a function (sometimes one
// that is taken, to show a denial and its suggestions), work for a while,
// report the edit, land it through the gate, rest.
type Bot struct {
	Name  string
	c     *coord.Coordinator
	bench *Bench
	rng   *rand.Rand
	// Pace scales every pause. Zero pauses not at all, for tests.
	Pace float64
	// Contest is the chance of asking for a function someone else holds.
	Contest float64
}

// NewBot joins a scripted agent to the coordinator.
func NewBot(c *coord.Coordinator, bench *Bench, name string, seed uint64) (*Bot, error) {
	if _, err := c.JoinScripted(name, BotModel); err != nil {
		return nil, err
	}
	return &Bot{Name: name, c: c, bench: bench, rng: rand.New(rand.NewPCG(seed, 0xd1b5)), Pace: 1, Contest: 0.3}, nil
}

// Run loops until ctx is done.
func (b *Bot) Run(ctx context.Context) {
	b.pause(ctx, 0, 4*time.Second)
	for ctx.Err() == nil {
		_ = b.Step(ctx)
	}
}

// pause waits a random time in [lo, hi) scaled by Pace, or until ctx ends.
func (b *Bot) pause(ctx context.Context, lo, hi time.Duration) bool {
	d := time.Duration(float64(lo+time.Duration(b.rng.Int64N(int64(hi-lo)+1))) * b.Pace)
	if d <= 0 {
		return ctx.Err() == nil
	}
	t := time.NewTimer(d)
	defer t.Stop()
	select {
	case <-t.C:
		return true
	case <-ctx.Done():
		return false
	}
}

// errNothingFree ends a step when every function is taken.
var errNothingFree = errors.New("every function is taken")

// Step is one round of the loop. It returns the reason a round ended early.
func (b *Bot) Step(ctx context.Context) error {
	defer b.pause(ctx, 3*time.Second, 8*time.Second)
	m := b.c.Map("")
	if m.IndexRev != m.Trunk {
		return errors.New("the index is behind the trunk")
	}
	var free, taken []string
	for _, e := range m.Entities {
		if !Editable(e.Kind) {
			continue
		}
		switch {
		case e.Holder == nil:
			free = append(free, e.ID)
		case e.Holder.Agent != b.Name:
			taken = append(taken, e.ID)
		}
	}
	var target string
	switch {
	case len(taken) > 0 && b.rng.Float64() < b.Contest:
		target = taken[b.rng.IntN(len(taken))]
	case len(free) > 0:
		target = free[b.rng.IntN(len(free))]
	default:
		return errNothingFree
	}
	intent := intents[b.rng.IntN(len(intents))]
	res, err := b.c.Claim(ctx, b.Name, []string{target}, intent, false, 0)
	if err != nil {
		return err
	}
	if res.Outcome == claims.Denied {
		// Take the first suggestion: a denial is a pointer to free work,
		// not a wait.
		target = ""
		for _, id := range res.Suggestions {
			if e, ok := find(m, id); ok && Editable(e.Kind) {
				target = id
				break
			}
		}
		if target == "" {
			return errNothingFree
		}
		if res, err = b.c.Claim(ctx, b.Name, []string{target}, intent, false, 0); err != nil {
			return err
		}
		if res.Outcome != claims.Granted {
			return errNothingFree
		}
	}
	// A landing releases the claim. Anything that ends the round early
	// gives it back here.
	defer func() { _, _ = b.c.Release(b.Name, []string{target}) }()
	if !b.pause(ctx, 4*time.Second, 9*time.Second) {
		return ctx.Err()
	}
	m = b.c.Map("")
	e, ok := find(m, target)
	if !ok || m.IndexRev != m.Trunk {
		return errors.New("the function is gone from the index")
	}
	if _, err := b.c.Edit(b.Name, e.Path, e.ID, 1, 0); err != nil {
		return err
	}
	commit, err := b.bench.Change(ctx, b.Name, e, m.Trunk)
	if err != nil {
		return err
	}
	if !b.pause(ctx, time.Second, 2*time.Second) {
		return ctx.Err()
	}
	_, err = b.c.Land(ctx, b.Name, commit, false)
	return err
}

// Editable says whether the house knows how to change an entity of a kind:
// functions and methods, which have a body to put the counter line in, and
// variables, which take the counter as a comment on their last line.
func Editable(kind string) bool {
	return kind == "fn" || kind == "method" || kind == "var"
}

func find(m coord.Map, id string) (core.Entity, bool) {
	for _, e := range m.Entities {
		if e.ID == id {
			return e.Entity, true
		}
	}
	return core.Entity{}, false
}
