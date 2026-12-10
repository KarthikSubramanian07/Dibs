"""Unit tests for what run 2 of the collide experiment added to the harness:
exact token counts from partial messages, the Stop hook, the landing ledger,
Git's line merge forced over the lab's dibs merge attribute, and handing a
reverted change back to its agent.

Run with: uv run --no-project python -m unittest discover -s tests
"""

from __future__ import annotations

import json
import os
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from collide import gitops, ledger, prompt, stophook  # noqa: E402
from collide.cell import ARMS  # noqa: E402
from collide.stream import Meter, keep_on_disk  # noqa: E402


def ev(event: dict) -> str:
    return json.dumps({"type": "stream_event", "event": event})


class PartialMessagesTest(unittest.TestCase):
    def test_message_delta_gives_the_exact_output_count(self):
        m = Meter()
        m.feed(json.dumps({"type": "system", "subtype": "init", "model": "claude-sonnet-5-5"}))
        m.feed(ev({"type": "message_start", "message": {"id": "msg_1", "model": "claude-sonnet-5-5", "usage": {
            "input_tokens": 2, "cache_creation_input_tokens": 7000, "cache_read_input_tokens": 12000, "output_tokens": 4}}}))
        # The assistant line repeats the start-of-message usage; it must not
        # add a turn or lower the count.
        m.feed(json.dumps({"type": "assistant", "message": {"id": "msg_1", "model": "claude-sonnet-5-5", "content": [],
                           "usage": {"input_tokens": 2, "output_tokens": 4}}}))
        m.feed(ev({"type": "content_block_delta", "delta": {"type": "text_delta", "text": "hi"}}))
        m.feed(ev({"type": "message_delta", "usage": {"input_tokens": 2, "cache_creation_input_tokens": 7000,
                                                      "cache_read_input_tokens": 12000, "output_tokens": 79}}))
        m.feed(ev({"type": "message_start", "message": {"id": "msg_2", "usage": {"input_tokens": 2, "output_tokens": 1}}}))
        m.feed(ev({"type": "message_delta", "usage": {"output_tokens": 20}}))
        c = m.snapshot()
        self.assertEqual((c.turns, c.output_tokens, c.input_tokens, c.cache_write_tokens), (2, 99, 4, 7000))
        self.assertTrue(c.exact_output)

    def test_a_result_only_stream_takes_the_result_totals(self):
        m = Meter()
        m.feed(json.dumps({"type": "result", "total_cost_usd": 0.5, "usage": {"input_tokens": 9, "output_tokens": 3}}))
        self.assertEqual(m.snapshot().output_tokens, 3)

    def test_only_usage_events_are_kept_on_disk(self):
        self.assertTrue(keep_on_disk({"type": "assistant"}))
        self.assertTrue(keep_on_disk({"type": "stream_event", "event": {"type": "message_delta"}}))
        self.assertFalse(keep_on_disk({"type": "stream_event", "event": {"type": "content_block_delta"}}))

    def test_hook_and_stop_counts(self):
        m = Meter()
        m.feed(json.dumps({"type": "user", "message": {"content": [
            {"type": "tool_result", "content": "Edit stopped by dibs: this copy is older than the trunk"},
            {"type": "text", "text": "Stop hook feedback:\\nTime is not up"}]}}))
        c = m.snapshot()
        self.assertEqual((c.denials, c.stale_stops, c.stop_blocks), (1, 1, 1))


class StopHookTest(unittest.TestCase):
    def test_blocks_while_more_than_a_minute_is_left(self):
        out = stophook.decide(deadline=1000.0, now=1000.0 - 300)
        self.assertEqual(out["decision"], "block")
        self.assertIn("about 5 minutes are left", out["reason"])
        self.assertIsNone(stophook.decide(deadline=1000.0, now=1000.0 - 59))
        self.assertIsNone(stophook.decide(deadline=0.0, now=5.0))

    def test_one_minute_reads_well(self):
        self.assertIn("about 1 minute is left", stophook.decide(deadline=100.0, now=0.0)["reason"])

    def test_same_words_as_the_prompt_module(self):
        self.assertEqual(stophook.KEEP_GOING, prompt.KEEP_GOING)

    def test_same_non_attempts_as_the_cell(self):
        from collide import cell
        self.assertEqual(stophook.NOT_ATTEMPTS, set(cell.NOT_ATTEMPTS))

    def test_lets_go_after_two_idle_nudges_in_a_row(self):
        st, d, t = {}, 1000.0, 0.0
        out, st = stophook.step(st, 0, d, t)  # first stop: always nudged
        self.assertIsNotNone(out)
        out, st = stophook.step(st, 0, d, t)  # no attempt since: idle 1, nudged again
        self.assertIsNotNone(out)
        self.assertEqual(st["idle"], 1)
        out, st = stophook.step(st, 0, d, t)  # idle 2: let go
        self.assertIsNone(out)
        self.assertIn("released_at", st)

    def test_an_attempt_resets_the_idle_count(self):
        st, d, t = {}, 1000.0, 0.0
        _, st = stophook.step(st, 0, d, t)
        _, st = stophook.step(st, 0, d, t)
        out, st = stophook.step(st, 1, d, t)  # attempted since the last nudge
        self.assertIsNotNone(out)
        self.assertEqual((st["idle"], st["nudges"], st["attempts"]), (0, 3, 1))
        out, st = stophook.step(st, 1, d, t)
        self.assertIsNotNone(out)
        out, st = stophook.step(st, 1, d, t)
        self.assertIsNone(out)

    def test_near_the_end_no_nudge_and_no_state_change(self):
        st = {"nudges": 1, "attempts": 0, "idle": 0}
        out, new = stophook.step(st, 0, 100.0, 50.0)
        self.assertIsNone(out)
        self.assertIs(new, st)

    def test_counts_this_agents_attempts_only(self):
        with tempfile.TemporaryDirectory() as d:
            h, s = Path(d) / "h.jsonl", Path(d) / "s.jsonl"
            h.write_text("\n".join(json.dumps(e) for e in [
                {"type": "land.plain", "agent": "a0", "data": {"landed": True, "reason": "landed"}},
                {"type": "land.plain", "agent": "a0", "data": {"landed": False, "reason": "merge_conflict"}},
                {"type": "land.plain", "agent": "a0", "data": {"landed": False, "reason": "nothing_to_land"}},
                {"type": "land.plain", "agent": "a1", "data": {"landed": True, "reason": "landed"}},
            ]) + "\n{\"type\": \"land.pl")  # a line still being written
            s.write_text("\n".join(json.dumps(e) for e in [
                {"type": "land.landed", "agent": "a0", "data": {}},
                {"type": "land.rejected", "agent": "a0", "data": {"reason": "stale"}},
                {"type": "land.submitted", "agent": "a0", "data": {}},
            ]) + "\n")
            self.assertEqual(stophook.count_attempts([str(h), str(s), str(Path(d) / "missing")], "a0"), 4)

    def test_the_script_keeps_its_count_between_runs(self):
        with tempfile.TemporaryDirectory() as d:
            env = {"PATH": os.environ.get("PATH", ""), "COLLIDE_AGENT": "a0",
                   "COLLIDE_DEADLINE": str(int(time.time()) + 600),
                   "COLLIDE_EVENTS": str(Path(d) / "events.jsonl"),
                   "COLLIDE_STOP_STATE": str(Path(d) / "state.json")}
            script = str(Path(stophook.__file__))
            outs = [subprocess.run([sys.executable, "-I", script], input="{}", text=True, env=env,
                                   capture_output=True, check=True).stdout for _ in range(3)]
            self.assertEqual([bool(o.strip()) for o in outs], [True, True, False])
            self.assertEqual(json.loads(outs[0])["decision"], "block")
            self.assertEqual(json.loads((Path(d) / "state.json").read_text())["idle"], 2)


class PromptTest(unittest.TestCase):
    def test_the_task_is_the_same_in_every_arm(self):
        base = prompt.build("none", 4, 12, "/lab")
        for arm in ARMS:
            text = prompt.build(arm, 4, 12, "/lab")
            self.assertTrue(text.startswith(base), arm)
            self.assertIn("land -m", text)
            self.assertIn("sync", text)
            self.assertNotIn("one or two", text)


class LedgerTest(unittest.TestCase):
    def test_tail_redo_and_cost_per_landing(self):
        # Cost grows 10 per second from t=0 to t=100.
        series = [(float(t), 10 * t) for t in range(0, 101)]
        tries = [ledger.Attempt(20, True), ledger.Attempt(40, False, "stale"),
                 ledger.Attempt(50, False, "check_failed"), ledger.Attempt(60, True)]
        acct = ledger.account(series, tries, 0, 100)
        self.assertEqual(acct["micro_usd"], 1000)
        # Windows: redo 40..60 (the two failures overlap), tail 60..100.
        self.assertEqual(acct["micro_usd_wasted"], 200 + 400)
        self.assertEqual(acct["micro_usd_wasted_tail"], 400)
        self.assertEqual(acct["micro_usd_wasted_redo"], 200)
        self.assertEqual(acct["micro_usd_per_landing"], [200, 400])
        self.assertEqual((acct["landings"], acct["failed_attempts"]), (2, 2))

    def test_never_landing_wastes_everything(self):
        series = [(0.0, 0), (5.0, 50), (9.0, 90)]
        acct = ledger.account(series, [ledger.Attempt(6, False, "merge_conflict")], 0, 10)
        self.assertEqual((acct["micro_usd_wasted"], acct["micro_usd_wasted_tail"], acct["micro_usd_wasted_redo"]), (90, 90, 0))

    def test_failure_after_the_last_landing_is_tail(self):
        series = [(0.0, 0), (5.0, 50), (10.0, 100), (20.0, 200)]
        acct = ledger.account(series, [ledger.Attempt(5, True), ledger.Attempt(15, False, "x")], 0, 20)
        self.assertEqual((acct["micro_usd_wasted"], acct["micro_usd_wasted_redo"]), (150, 0))


def run(cwd: Path, *args: str) -> str:
    return subprocess.run(args, cwd=cwd, check=True, capture_output=True, text=True).stdout.strip()


class LineMergeTest(unittest.TestCase):
    """A trunk whose info/attributes sends every file to a `dibs` merge
    driver, as the lab's does. The driver here is `true`, which would call
    every merge clean and keep our side; the line-merge override must win."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        root = Path(self.tmp.name)
        seed = root / "seed"
        seed.mkdir()
        run(seed, "git", "init", "-q", "-b", "trunk")
        (seed / "a.c").write_text("one\ntwo\nthree\nfour\nfive\nsix\n")
        run(seed, "git", "add", "-A")
        run(seed, "git", "-c", "user.name=t", "-c", "user.email=t@x.invalid", "commit", "-q", "-m", "base")
        self.lab_root = root / "lab"
        self.lab_root.mkdir()
        self.trunk_git = self.lab_root / "trunk.git"
        run(root, "git", "clone", "-q", "--bare", str(seed), str(self.trunk_git))
        (self.trunk_git / "info").mkdir(exist_ok=True)
        (self.trunk_git / "info" / "attributes").write_text("* merge=dibs\n")
        run(self.trunk_git, "git", "config", "merge.dibs.driver", "true")
        scripts = root / "scripts"
        scripts.mkdir()
        (scripts / "check.sh").write_text('#!/bin/sh\nfor t; do :; done\nif grep -q BROKEN "$t"/*.c; then echo \'{"ok":false,"reason":"broken"}\'; exit 1; fi\necho \'{"ok":true}\'\n')
        (scripts / "check.sh").chmod(0o755)
        self.lab = gitops.Lab(self.lab_root, scripts)

    def tearDown(self):
        self.tmp.cleanup()

    def tree(self, name: str) -> Path:
        path = self.lab_root / "wt" / name
        run(self.trunk_git, "git", "worktree", "add", "-q", "-b", f"agent/{name}", str(path), "trunk")
        return path

    def edit(self, tree: Path, old: str, new: str) -> None:
        p = tree / "a.c"
        p.write_text(p.read_text().replace(old, new))
        gitops.commit_all(tree, tree.name, f"edit by {tree.name}")

    def test_same_line_conflicts_and_far_lines_merge(self):
        merger, a, b, c = (self.tree(n) for n in ("merge", "a", "b", "c"))
        log = Path(self.tmp.name) / "m.log"
        self.edit(a, "two", "TWO")
        self.edit(b, "two", "zwei")
        self.edit(c, "six", "SIX")
        self.assertEqual(gitops.plain_merge(self.lab, merger, "trunk", "agent/a", None, log).status, "clean")
        self.assertEqual(gitops.plain_merge(self.lab, merger, "trunk", "agent/b", None, log).status, "conflict")
        self.assertEqual(gitops.plain_merge(self.lab, merger, "trunk", "agent/c", None, log).status, "clean")
        text = run(self.trunk_git, "git", "show", "trunk:a.c")
        self.assertIn("TWO", text)
        self.assertIn("SIX", text)

    def test_env_override_reaches_an_agents_own_merge(self):
        a, b = self.tree("a"), self.tree("b")
        self.edit(a, "two", "TWO")
        self.edit(b, "two", "zwei")
        env = dict(**gitops.LINE_MERGE_ENV)
        proc = gitops.git(b, "-c", "user.name=b", "-c", "user.email=b@x.invalid", "merge", "--no-edit", "agent/a",
                          check=False, env=env)
        self.assertNotEqual(proc.returncode, 0)
        self.assertIn("<<<<<<<", (b / "a.c").read_text())

    def test_a_reverted_change_goes_back_to_its_agent(self):
        merger, a = self.tree("merge"), self.tree("a")
        self.edit(a, "three", "three BROKEN")
        head = run(a, "git", "rev-parse", "HEAD")
        res = gitops.plain_merge(self.lab, merger, "trunk", "agent/a", True, Path(self.tmp.name) / "m.log")
        self.assertEqual(res.status, "check_failed")
        base = run(a, "git", "merge-base", head, res.trunk_before)
        self.assertTrue(gitops.reapply_after_revert(a, base, head, res.trunk_after))
        self.assertEqual(run(a, "git", "rev-parse", "HEAD"), res.trunk_after)
        self.assertIn("BROKEN", (a / "a.c").read_text())
        # Fixed and landed again, the change reaches the trunk this time.
        p = a / "a.c"
        p.write_text(p.read_text().replace("three BROKEN", "THREE"))
        gitops.commit_all(a, "a", "fixed")
        res = gitops.plain_merge(self.lab, merger, "trunk", "agent/a", True, Path(self.tmp.name) / "m.log")
        self.assertEqual(res.status, "clean")
        self.assertIn("THREE", run(self.trunk_git, "git", "show", "trunk:a.c"))


if __name__ == "__main__":
    unittest.main()


class Run2ScoringTest(unittest.TestCase):
    def rows(self, waste: dict, per: dict) -> list[dict]:
        out = []
        for n in (4, 8):
            for arm in ARMS:
                for seed in (1, 2):
                    out.append({"run_id": f"{arm}-n{n}-s{seed}", "arm": arm, "agents": n, "seed": seed, "budget_s": 720,
                                "harness_version": 3,
                                "landed_changes": 2 * n, "landings_per_agent": 2.0, "failed_attempts": 1,
                                "failed_by_reason": {"merge_conflict": 2 if arm in ("none", "gate") else 0},
                                "trunk_broken": 0, "micro_usd_spent": 1_000_000, "wasted_share": waste[arm],
                                "micro_usd_per_landed_change": per[arm], "blocked_ms_total": 1000})
        return out

    def test_supported_and_not_supported(self):
        from collide import run2
        t = run2.Table(self.rows({"none": 0.3, "claims": 0.2, "gate": 0.3, "both": 0.1},
                                 {"none": 200_000, "claims": 150_000, "gate": 200_000, "both": 190_000}))
        self.assertEqual(run2.verdict(t, run2.evaluate(t))[0], "supported")
        t = run2.Table(self.rows({"none": 0.1, "claims": 0.3, "gate": 0.1, "both": 0.1},
                                 {"none": 200_000, "claims": 150_000, "gate": 200_000, "both": 190_000}))
        self.assertEqual(run2.verdict(t, run2.evaluate(t))[0], "not_supported")

    def test_one_seed_is_inconclusive(self):
        from collide import run2
        rows = [r for r in self.rows({a: 0.1 for a in ARMS}, {a: 1 for a in ARMS}) if r["seed"] == 1 or r["agents"] == 4]
        t = run2.Table(rows)
        self.assertEqual(run2.verdict(t, run2.evaluate(t))[0], "inconclusive")

    def test_cells_from_another_harness_are_left_out(self):
        from collide import run2
        rows = self.rows({a: 0.1 for a in ARMS}, {a: 1 for a in ARMS})
        rows[0] = {**rows[0], "harness_version": 2}
        t = run2.Table(rows)
        self.assertNotIn(rows[0]["run_id"], [r["run_id"] for r in t.rows])
        self.assertEqual(t.left_out, [{"run_id": rows[0]["run_id"], "why": "harness version 2, not 3"}])

    def test_the_none_arm_has_no_simon_but_the_same_build(self):
        from collide import run2
        b = {"repo_commit": "c", "repo_dirty": False, "dibs_sha256": "d", "simon_sha256": "s"}
        rows = [{"build": b}, {"build": {**b, "simon_sha256": None}}]
        self.assertEqual(run2.one_build(rows), [b])
        self.assertEqual(len(run2.one_build(rows + [{"build": {**b, "dibs_sha256": "e"}}])), 2)
        self.assertEqual(len(run2.one_build(rows + [{"build": {**b, "simon_sha256": "t"}}])), 3)
