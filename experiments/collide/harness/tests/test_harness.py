"""Unit tests for the pieces of the harness that need no lab, no simon and no
model: the stream meter, prices, the event merge, blocked time, the fake
agent's pairing, and the plain Git merge on a tiny repository.

Run with: uv run --no-project python -m unittest discover -s tests
"""

from __future__ import annotations

import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from collide import events, gitops, prices, prompt  # noqa: E402
from collide.cell import ABLATION, ARMS, Agent, blocked_time  # noqa: E402
from collide.fake_agent import PRIMARY, target_for  # noqa: E402
from collide.stream import Meter  # noqa: E402


def assistant(mid: str, inp: int, out: int, cache_read: int = 0, cache_write: int = 0) -> str:
    return json.dumps({"type": "assistant", "message": {"id": mid, "model": "claude-sonnet-5-5", "content": [],
                       "usage": {"input_tokens": inp, "output_tokens": out, "cache_read_input_tokens": cache_read,
                                 "cache_creation_input_tokens": cache_write}}})


class MeterTest(unittest.TestCase):
    def test_counts_each_message_once(self):
        m = Meter()
        m.feed(json.dumps({"type": "system", "subtype": "init", "model": "claude-sonnet-5-5"}))
        # Claude Code prints one line per content block, all with the same id and usage.
        m.feed(assistant("msg_1", 100, 10))
        m.feed(assistant("msg_1", 100, 10))
        m.feed(assistant("msg_2", 50, 5, cache_read=1000))
        c = m.snapshot()
        self.assertEqual((c.input_tokens, c.output_tokens, c.cache_read_tokens, c.turns), (150, 15, 1000, 2))

    def test_result_line_keeps_the_turns_and_records_the_reported_cost(self):
        m = Meter()
        m.feed(assistant("msg_1", 100, 10))
        m.feed(json.dumps({"type": "result", "is_error": False, "result": "done", "total_cost_usd": 0.0123,
                           "usage": {"input_tokens": 120, "output_tokens": 12}}))
        c = m.snapshot()
        # Every agent is costed from its turns, the same way whether or not
        # it lived to write a result line; the reported cost is kept beside.
        self.assertEqual((c.input_tokens, c.output_tokens), (100, 10))
        self.assertEqual(c.reported_micro_usd, 12300)
        self.assertEqual(c.micro_usd()[1], "estimated")

    def test_estimate_without_result_line(self):
        m = Meter()
        m.feed(json.dumps({"type": "system", "subtype": "init", "model": "claude-sonnet-5-5"}))
        m.feed(assistant("msg_1", 1_000_000, 0))
        value, source = m.snapshot().micro_usd()
        self.assertEqual(source, "estimated")
        self.assertEqual(value, prices.micro_usd("claude-sonnet-5-5", 1_000_000, 0, 0, 0))

    def test_counts_denials_and_skips_junk(self):
        m = Meter()
        m.feed("not json")
        m.feed("")
        m.feed(json.dumps({"type": "user", "message": {"content": [
            {"type": "tool_result", "content": "Edit stopped by dibs: ann holds f"}]}}))
        self.assertEqual(m.snapshot().denials, 1)
        self.assertEqual(m.bad_lines, 1)


class PricesTest(unittest.TestCase):
    def test_known_models(self):
        for name in ("sonnet", "claude-sonnet-5-5", "opus", "haiku", "claude-fable-5-2"):
            self.assertIsNotNone(prices.price_for(name), name)
        self.assertIsNone(prices.price_for("some-other-model"))
        self.assertIsNone(prices.micro_usd("some-other-model", 1, 1, 0, 0))

    def test_per_million_tokens_is_micro_dollars_per_token(self):
        p = prices.price_for("sonnet")
        self.assertEqual(prices.micro_usd("sonnet", 10, 0, 0, 0), round(10 * p.input))


class EventsTest(unittest.TestCase):
    def test_merge_orders_by_time_and_renumbers(self):
        harness = [
            {"seq": 1, "ts": "2026-01-01T00:00:00.000Z", "type": "run.start", "data": {}},
            {"seq": 2, "ts": "2026-01-01T00:00:05.000Z", "type": "merge.clean", "agent": "a0", "data": {}},
            {"seq": 3, "ts": "2026-01-01T00:00:09.000Z", "type": "run.end", "data": {}},
        ]
        simon = [
            {"seq": 1, "ts": "2026-01-01T00:00:01.000Z", "type": "run.start", "data": {"arm": "dibs"}},
            {"seq": 2, "ts": "2026-01-01T00:00:05.000Z", "type": "claim.granted", "agent": "a0", "data": {}},
            {"seq": 3, "ts": "2026-01-01T00:00:20.000Z", "type": "run.end", "data": {}},
        ]
        merged = events.merge(harness, simon)
        self.assertEqual([e["type"] for e in merged], ["run.start", "claim.granted", "merge.clean", "run.end"])
        self.assertEqual([e["seq"] for e in merged], [1, 2, 3, 4])
        self.assertEqual(merged[0]["data"], {})  # the harness's run.start, not simon's

    def test_log_and_read_round_trip(self):
        with tempfile.TemporaryDirectory() as d:
            log = events.Log(Path(d) / "e.jsonl")
            log.emit("run.start", arm="none")
            log.emit("merge.conflict", "a1", files=["x.c"])
            log.close()
            got = events.read(Path(d) / "e.jsonl")
        self.assertEqual([(e["seq"], e["type"], e.get("agent")) for e in got], [(1, "run.start", None), (2, "merge.conflict", "a1")])
        self.assertGreater(events.ts_seconds(got[0]["ts"]), 0)

    def test_blocked_time(self):
        evs = [
            {"type": "claim.denied", "agent": "a1", "ts": "2026-01-01T00:00:00.000Z"},
            {"type": "edit.blocked", "agent": "a1", "ts": "2026-01-01T00:00:01.000Z"},
            {"type": "claim.granted", "agent": "a1", "ts": "2026-01-01T00:00:03.500Z"},
            {"type": "claim.denied", "agent": "a2", "ts": "2026-01-01T00:00:00.000Z"},
        ]
        a2 = Agent(name="a2", index=2)
        a2.ended = events.ts_seconds("2026-01-01T00:00:02.000Z")
        got = blocked_time(evs, {"a2": a2})
        self.assertEqual(got["a1"], {"blocked_ms": 3500, "denials": 2})
        self.assertEqual(got["a2"], {"blocked_ms": 2000, "denials": 1})


class DesignTest(unittest.TestCase):
    def test_pairs_collide_on_purpose(self):
        self.assertEqual(target_for(0), target_for(1))
        self.assertEqual(target_for(4), target_for(5))
        self.assertEqual(len({target_for(i) for i in range(8)}), 6)
        self.assertTrue(all(target_for(i) in PRIMARY for i in range(16)))

    def test_every_arm_has_a_prompt_and_an_ablation(self):
        for arm in ARMS:
            text = prompt.build(arm, 4, 12, "/lab")
            self.assertIn("12", text)
            self.assertIn(arm, ABLATION)
            for word in ("delve", "leverage", "seamless", "\u2014", "\u2013"):
                self.assertNotIn(word, text)
        self.assertNotIn("dibs", prompt.build("none", 4, 12, "/lab").lower())


def run(cwd: Path, *args: str) -> str:
    return subprocess.run(args, cwd=cwd, check=True, capture_output=True, text=True).stdout.strip()


class PlainMergeTest(unittest.TestCase):
    """plain_merge against a bare trunk with a check that fails when a file
    contains the word BROKEN."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        root = Path(self.tmp.name)
        seed = root / "seed"
        seed.mkdir()
        run(seed, "git", "init", "-q", "-b", "trunk")
        (seed / "a.c").write_text("one\ntwo\nthree\n")
        (seed / "b.c").write_text("alpha\n")
        run(seed, "git", "add", "-A")
        run(seed, "git", "-c", "user.name=t", "-c", "user.email=t@x.invalid", "commit", "-q", "-m", "base")
        self.lab_root = root / "lab"
        self.lab_root.mkdir()
        run(root, "git", "clone", "-q", "--bare", str(seed), str(self.lab_root / "trunk.git"))
        scripts = root / "scripts"
        scripts.mkdir()
        check = scripts / "check.sh"
        check.write_text('#!/bin/sh\nfor t; do :; done\nif grep -q BROKEN "$t"/*.c; then echo \'{"ok":false,"reason":"broken"}\'; exit 1; fi\necho \'{"ok":true}\'\n')
        check.chmod(0o755)
        self.lab = gitops.Lab(self.lab_root, scripts)
        self.trunk_git = self.lab_root / "trunk.git"

    def tearDown(self):
        self.tmp.cleanup()

    def tree(self, name: str) -> Path:
        path = self.lab_root / "wt" / name
        run(self.trunk_git, "git", "worktree", "add", "-q", "-b", f"agent/{name}", str(path), "trunk")
        return path

    def edit(self, tree: Path, file: str, old: str, new: str) -> None:
        p = tree / file
        p.write_text(p.read_text().replace(old, new))
        self.assertTrue(gitops.commit_all(tree, tree.name, f"edit by {tree.name}"))

    def test_clean_conflict_and_revert(self):
        merger = self.tree("merge")
        log = Path(self.tmp.name) / "merge.log"
        a, b, c, d = (self.tree(n) for n in ("a", "b", "c", "d"))
        self.edit(a, "a.c", "two", "TWO")
        self.edit(b, "a.c", "two", "zwei")  # same line as a
        self.edit(c, "b.c", "alpha", "alpha BROKEN")
        # d changes nothing

        r = gitops.plain_merge(self.lab, merger, "trunk", "agent/a", True, log)
        self.assertEqual(r.status, "clean")
        self.assertEqual(self.lab.branch_commit("trunk"), r.trunk_after)

        r = gitops.plain_merge(self.lab, merger, "trunk", "agent/b", True, log)
        self.assertEqual((r.status, r.files), ("conflict", ["a.c"]))
        self.assertEqual(self.lab.branch_commit("trunk"), r.trunk_before)

        before = self.lab.branch_commit("trunk")
        r = gitops.plain_merge(self.lab, merger, "trunk", "agent/c", True, log)
        self.assertEqual(r.status, "check_failed")
        self.assertEqual(self.lab.branch_commit("trunk"), r.reverted_by)
        # The revert leaves the trunk's files as they were before the merge.
        self.assertEqual(run(self.trunk_git, "git", "diff", before, "trunk"), "")

        r = gitops.plain_merge(self.lab, merger, "trunk", "agent/d", True, log)
        self.assertEqual(r.status, "no_change")

    def test_commit_all_aborts_an_unfinished_merge(self):
        a, b = self.tree("a"), self.tree("b")
        self.edit(a, "a.c", "two", "TWO")
        self.edit(b, "a.c", "two", "zwei")
        subprocess.run(["git", "merge", "-q", "agent/a"], cwd=b, capture_output=True)
        self.assertEqual(gitops.abort_unfinished_merge(b), ["a.c"])
        self.assertFalse(gitops.dirty(b))
        self.assertNotIn("<<<<<<<", (b / "a.c").read_text())

    def test_line_merge_replay_ignores_the_lab_merge_driver(self):
        from collide import linemerge

        # A lab whose merge driver always fails, like a driver Git must not
        # be asked about in the line replay.
        (self.trunk_git / "info").mkdir(exist_ok=True)
        (self.trunk_git / "info" / "attributes").write_text("* merge=dibs\n")
        run(self.trunk_git, "git", "config", "merge.dibs.driver", "false")
        a, b, c = self.tree("a"), self.tree("b"), self.tree("c")
        self.edit(a, "a.c", "one", "ONE")
        self.edit(b, "a.c", "three", "THREE")  # same file, another line
        self.edit(c, "a.c", "one", "uno")  # same line as a
        base = self.lab.branch_commit("trunk")
        order = [(n, run(t, "git", "rev-parse", "HEAD").strip()) for n, t in (("a", a), ("b", b), ("c", c))]
        with tempfile.TemporaryDirectory() as tmp:
            entity = linemerge.scratch(self.trunk_git, Path(tmp), True)
            line = linemerge.scratch(self.trunk_git, Path(tmp), False)
            statuses = lambda repo: [s["status"] for s in linemerge.replay(repo, base, order)]
            self.assertEqual(statuses(entity), ["clean", "conflict", "conflict"])
            self.assertEqual(statuses(line), ["clean", "clean", "conflict"])


if __name__ == "__main__":
    unittest.main()


class VsPreregTest(unittest.TestCase):
    PREREG = json.loads((Path(__file__).resolve().parents[4] / "results" / "model" / "prereg.json").read_text())

    @staticmethod
    def row(arm, n, conflicts=0, mc=0, rejected=0, broken=0, wasted=0.1, blocked=0, speed=(1.0, (0.95, 1.05))):
        return {"run_id": f"{arm}-{n}", "arm": arm, "agents": n, "simulated": False, "aborted": None,
                "conflicts": conflicts, "rejected_landings": rejected, "rejected_by_reason": {"merge_conflict": mc},
                "trunk_broken": broken, "wasted_share": wasted, "blocked_ms_total": blocked,
                "speedup": speed[0], "speedup_ci95": list(speed[1])}

    def test_only_n4_is_inconclusive(self):
        from collide.vs_prereg import compare
        rows = [self.row(a, 4) for a in ARMS]
        doc = compare(self.PREREG, rows)
        self.assertEqual(doc["summary"]["failed"], 0)
        self.assertEqual(doc["team_sizes_run"], [4])
        self.assertTrue(all(p["verdict"] == "inconclusive" for p in doc["predictions"]), doc["summary"])

    def test_counts_against_fires(self):
        from collide.vs_prereg import compare
        rows = [self.row(a, 4, conflicts=1) for a in ARMS] + [
            self.row("none", 8, conflicts=0), self.row("claims", 8, conflicts=2),
            self.row("gate", 8, conflicts=1, broken=1), self.row("both", 8)]
        doc = compare(self.PREREG, rows)
        by = {p["metric"]: p for p in doc["predictions"]}
        self.assertEqual(by["conflicts"]["verdict"], "failed")
        self.assertEqual(by["trunk broken"]["verdict"], "failed")

    def test_predicted_pattern_holds(self):
        from collide.vs_prereg import compare
        rows = [self.row("none", 4, conflicts=1, wasted=0.1), self.row("gate", 4, mc=1, rejected=1, wasted=0.1),
                self.row("claims", 4, blocked=1000, wasted=0.05), self.row("both", 4, blocked=1000, rejected=1, wasted=0.04),
                self.row("none", 8, conflicts=3, broken=1, wasted=0.3), self.row("gate", 8, conflicts=3, mc=3, rejected=4, wasted=0.3),
                self.row("claims", 8, blocked=5000, wasted=0.1), self.row("both", 8, blocked=5000, rejected=2, wasted=0.08)]
        doc = compare(self.PREREG, rows)
        by = {p["metric"]: p["verdict"] for p in doc["predictions"]}
        self.assertEqual(by["conflicts"], "held")
        self.assertEqual(by["wasted spend"], "held")
        self.assertEqual(by["blocked time"], "held")
        self.assertEqual(by["final trunk speedup"], "held")
