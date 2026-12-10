"""Tests for collect.py: python3 -m unittest experiments/replay/fleet/test_collect.py"""

import importlib.util
import json
import math
import sys
import tempfile
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location("collect", HERE / "collect.py")
collect = importlib.util.module_from_spec(spec)
spec.loader.exec_module(collect)


def brute(q: float, theta: float) -> int:
    n = 1
    while 1 - (1 - q) ** ((n + 1) * n / 2) <= theta:
        n += 1
    return n


class Capacity(unittest.TestCase):
    def test_matches_brute_force(self):
        for q in (0.0005, 0.003, 0.0102, 0.059, 0.0924, 0.24, 0.4, 0.75, 0.999):
            for theta in (0.5, 0.1):
                self.assertEqual(collect.capacity(q, theta), brute(q, theta), (q, theta))

    def test_edges(self):
        self.assertIsNone(collect.capacity(0.0, 0.5))
        self.assertEqual(collect.capacity(1.0, 0.5), 1)

    def test_matches_model_when_available(self):
        sys.path.insert(0, str(HERE.parents[2] / "model"))
        try:
            from dibs_model import capacity as model
        except ImportError:
            self.skipTest("model dependencies not installed")
        for q in (0.001, 0.05, 0.09, 0.3):
            for theta in (0.5, 0.1):
                self.assertEqual(collect.capacity(q, theta), model.capacity(q, theta))


def fake_artifact(root: Path, repo: str, status: str, p2: float = 0.1, extract: str = "complete"):
    slug = repo.replace("/", "__")
    d = root / f"fleet-{slug}"
    d.mkdir(parents=True)
    fleet = {"repo": repo, "slug": slug, "status": status, "head": "a" * 40,
             "merges_two_parent": 1000, "merges_extracted": 1000 if extract == "complete" else 400,
             "extract": extract, "settings": {"max_merges": 0}, "run_url": "local"}
    (d / "fleet.json").write_text(json.dumps(fleet))
    if status != "ok":
        return
    pt = {"n": 2, "trials": 500, "collided": int(500 * p2), "p": p2, "lo": p2 / 2, "hi": min(1, p2 * 2)}
    grain = {"collisions": [pt], "pair_adjacent": pt, "unit_touches": {"a.c": 10, "b.c": 3},
             "units": 2, "effective_units": 1.5, "mean_footprint": 1.0}
    report = {"schema": "dibs-replay/v1", "repo": repo.split("/")[1], "synthetic": False,
              "provenance": {"command": "x", "dibs_commit": "b" * 40},
              "collide": {"topics": 400, "topics_mainline": 400, "span": ["2001", "2002"],
                          "granularities": {"file": grain, "function": grain}}}
    (d / "report.json").write_text(json.dumps(report))
    (d / "corpus-counts.json").write_text(json.dumps({"records": 1000, "mainline": 400,
                                                      "git_clean": 990, "git_conflicted": 10}))


class Collect(unittest.TestCase):
    def test_end_to_end(self):
        with tempfile.TemporaryDirectory() as tmp:
            src, out = Path(tmp) / "a", Path(tmp) / "out"
            fake_artifact(src, "o/full", "ok")
            fake_artifact(src, "o/part", "ok", p2=0.3, extract="partial: time budget")
            fake_artifact(src, "o/few", "dropped")
            sys.argv = ["collect.py", "--from", str(src), "--out", str(out)]
            collect.main()
            summary = json.loads((out / "summary.json").read_text())
            heads = {h["repo"]: h for h in json.loads((out / "headcount.json").read_text())["repositories"]}
            self.assertEqual(len(summary["repositories"]), 2)
            for entry in summary["repositories"]:
                self.assertIn("collide", entry)
                self.assertFalse(entry["synthetic"])
                self.assertNotIn("unit_touches", entry["collide"]["granularities"]["file"])
            self.assertTrue(heads["o/full"]["whole_history"])
            self.assertIsNone(heads["o/full"]["sample_note"])
            self.assertFalse(heads["o/part"]["whole_history"])
            self.assertIn("Not the full history", heads["o/part"]["sample_note"])
            self.assertEqual(heads["o/full"]["file"]["headcount_50"], collect.capacity(0.1, 0.5))
            self.assertEqual(heads["o/full"]["file"]["hottest"][0]["unit"], "a.c")
            self.assertEqual(summary["total"]["repos_dropped"], 1)
            readme = (out / "README.md").read_text()
            self.assertNotIn("o/few", readme)
            self.assertNotIn("o/few", (out / "summary.json").read_text())
            self.assertFalse((out / "o__few.json").exists())
            self.assertNotIn("—", readme)
            self.assertTrue(math.isfinite(summary["total"]["git_conflicted_pct"]))


if __name__ == "__main__":
    unittest.main()
