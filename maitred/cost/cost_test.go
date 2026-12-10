package cost

import (
	"testing"

	"github.com/KarthikSubramanian07/Dibs/maitred/receipt"
)

// settle bills an agent and closes the period, as a landing does.
func settle(m *Meter, agent string) (receipt.Cost, uint64) {
	bill := m.Bill(agent)
	m.Paid(agent, bill)
	return bill.Cost, bill.RejectedBefore
}

func TestBillAndPaid(t *testing.T) {
	m := NewMeter()
	m.SetModel("ann", "model-a")

	// A landing before any report: zero cost, the model from the join.
	c, rejected := settle(m, "ann")
	if c != (receipt.Cost{Model: "model-a"}) || rejected != 0 {
		t.Fatalf("first settle = %+v, %d", c, rejected)
	}

	m.Report("ann", receipt.Cost{InputTokens: 100, OutputTokens: 10, CacheReadTokens: 1000, MicroUSD: 500, WallMS: 2000})
	m.Report("ann", receipt.Cost{InputTokens: 300, OutputTokens: 30, CacheReadTokens: 4000, MicroUSD: 900, WallMS: 9000})
	m.Reject("ann")
	m.Reject("ann")
	m.Reject("bob")
	c, rejected = settle(m, "ann")
	want := receipt.Cost{Model: "model-a", InputTokens: 300, OutputTokens: 30, CacheReadTokens: 4000, MicroUSD: 900, WallMS: 9000}
	if c != want || rejected != 2 {
		t.Fatalf("settle = %+v, %d", c, rejected)
	}

	// The next receipt carries only what came after the last one.
	m.Report("ann", receipt.Cost{Model: "model-b", InputTokens: 450, OutputTokens: 31, CacheReadTokens: 4000, MicroUSD: 1000, WallMS: 9500})
	c, rejected = settle(m, "ann")
	want = receipt.Cost{Model: "model-b", InputTokens: 150, OutputTokens: 1, CacheReadTokens: 0, MicroUSD: 100, WallMS: 500}
	if c != want || rejected != 0 {
		t.Fatalf("second settle = %+v, %d", c, rejected)
	}

	// Nothing new: nothing to charge.
	if c, _ = settle(m, "ann"); c != (receipt.Cost{Model: "model-b"}) {
		t.Fatalf("idle settle = %+v", c)
	}

	// A counter that restarted counts from zero again.
	m.Report("ann", receipt.Cost{InputTokens: 40, MicroUSD: 7})
	if c, _ = settle(m, "ann"); c.InputTokens != 40 || c.MicroUSD != 7 || c.Model != "model-b" {
		t.Fatalf("settle after restart = %+v", c)
	}

	// Agents do not share counters.
	if _, rejected = settle(m, "bob"); rejected != 1 {
		t.Fatalf("bob's rejections = %d", rejected)
	}
	m.Reject("bob")
	m.Forget("bob")
	if c, rejected = settle(m, "bob"); c != (receipt.Cost{}) || rejected != 0 {
		t.Fatalf("after Forget = %+v, %d", c, rejected)
	}

	// A bill that is never paid changes nothing, and a report that comes
	// in after the bill was drawn up goes onto the next receipt.
	m.Report("cy", receipt.Cost{InputTokens: 10})
	m.Reject("cy")
	unpaid := m.Bill("cy")
	if again := m.Bill("cy"); again != unpaid || unpaid.Cost.InputTokens != 10 || unpaid.RejectedBefore != 1 {
		t.Fatalf("an unpaid bill changed the meter: %+v then %+v", unpaid, again)
	}
	m.Report("cy", receipt.Cost{InputTokens: 25})
	m.Paid("cy", unpaid)
	if c, rejected = settle(m, "cy"); c.InputTokens != 15 || rejected != 0 {
		t.Fatalf("after a late report = %+v, %d", c, rejected)
	}
}
