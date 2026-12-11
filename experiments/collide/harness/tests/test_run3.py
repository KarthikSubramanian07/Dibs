"""The run-3 scorer: one team size, rules from results/collide/prereg_run3.json."""

import unittest

from collide.run2 import Table as Table2
from collide.run3 import HARNESS_VERSION, evaluate, verdict


def Table(rows):
    return Table2(rows, HARNESS_VERSION)

REF = {"none_wasted_share_n8": 0.4789}


def row(arm, seed, n=16, wasted=0.3, landed=20, spend=4.0, conflicts=0, blocked_ms=0, broken=0):
    return {"run_id": f"r3-{arm}-n{n}-s{seed}", "arm": arm, "agents": n, "seed": seed, "budget_s": 720,
            "harness_version": HARNESS_VERSION, "wasted_share": wasted, "landed_changes": landed,
            "landings_per_agent": landed / n, "failed_attempts": conflicts, "failed_by_reason": {"merge_conflict": conflicts},
            "micro_usd_spent": int(spend * 1e6), "micro_usd_wasted": int(spend * wasted * 1e6),
            "micro_usd_per_landed_change": int(spend * 1e6 / landed), "blocked_ms_total": blocked_ms, "trunk_broken": broken,
            "build": {"repo_commit": "c", "dibs_sha256": "d", "simon_sha256": "s"}}


def cells(**over):
    base = {"none": dict(wasted=0.55, conflicts=8), "gate": dict(wasted=0.5, conflicts=7),
            "claims": dict(wasted=0.25, conflicts=1, landed=24, blocked_ms=16 * 720 * 1000 * 0.2),
            "both": dict(wasted=0.22, conflicts=1, landed=24, blocked_ms=16 * 720 * 1000 * 0.2)}
    for arm, change in over.items():
        base[arm].update(change)
    return [row(arm, seed, **base[arm]) for arm in base for seed in (1, 2)]


class Run3(unittest.TestCase):
    def test_supported_when_claims_waste_less_and_cost_no_more(self):
        t = Table(cells())
        preds = evaluate(t, 16, REF)
        self.assertEqual({p["id"]: p["verdict"] for p in preds},
                         {f"Q{i}": "held" for i in range(1, 9)})
        self.assertEqual(verdict(t, 16, preds)[0], "supported")

    def test_not_supported_when_claims_waste_more(self):
        t = Table(cells(both=dict(wasted=0.6)))
        v, line = verdict(t, 16, evaluate(t, 16, REF))
        self.assertEqual(v, "not_supported")
        self.assertIn("Run 3, N=16, 2 cells per arm", line)

    def test_inconclusive_with_one_cell_in_an_arm(self):
        rows = [r for r in cells() if not (r["arm"] == "gate" and r["seed"] == 2)]
        t = Table(rows)
        self.assertEqual(verdict(t, 16, evaluate(t, 16, REF))[0], "inconclusive")

    def test_waiting_and_scale_predictions_can_fail_alone(self):
        t = Table(cells(both=dict(blocked_ms=16 * 720 * 1000 * 0.5), none=dict(wasted=0.40)))
        by = {p["id"]: p["verdict"] for p in evaluate(t, 16, REF)}
        self.assertEqual(by["Q6"], "failed")
        self.assertEqual(by["Q7"], "failed")


if __name__ == "__main__":
    unittest.main()
