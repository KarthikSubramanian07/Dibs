"""collide: run one experiment cell and record it under runs/collide/<run-id>/."""

from __future__ import annotations

import argparse
import json
import shutil
import sys
import time
from pathlib import Path

from collide.cell import ARMS, REPO, Cell, Config


def default_bin(*candidates: Path) -> Path | None:
    for c in candidates:
        if c.is_file():
            return c
    return None


def main(argv: list[str] | None = None) -> int:
    argv = list(sys.argv[1:] if argv is None else argv)
    ap = argparse.ArgumentParser(prog="collide", description=__doc__)
    sub = ap.add_subparsers(dest="cmd", required=True)
    run = sub.add_parser("run", help="run one cell")
    run.add_argument("--arm", choices=ARMS, required=True)
    run.add_argument("--agents", "-n", type=int, default=4)
    run.add_argument("--model", default="sonnet", help="passed to `claude --model` (default sonnet)")
    run.add_argument("--budget-min", type=float, default=12.0, help="time budget per agent in minutes (default 12)")
    run.add_argument("--seed", type=int, default=1)
    run.add_argument("--run-id", help="default: <arm>-n<N>-<model>-s<seed>-<UTC time>")
    run.add_argument("--dry-run", action="store_true", help="scripted fake agents, no model calls")
    run.add_argument("--lab", type=Path, default=REPO / "runs" / "lab")
    run.add_argument("--out", type=Path, default=REPO / "runs" / "collide")
    run.add_argument("--check", choices=("quick", "full", "none"), default="quick",
                     help="check on each merge or landing (default quick: scope, build, golden)")
    run.add_argument("--dibs", type=Path, help="dibs binary (default target/release/dibs, then target/debug/dibs)")
    run.add_argument("--simon", type=Path, help="simon binary (default simon/simon)")
    run.add_argument("--claude", default="claude", help="Claude Code executable")
    run.add_argument("--bench-runs", type=int, default=3, help="bench.sh runs on the final trunk, 0 to skip")
    run.add_argument("--no-final-check", action="store_true", help="skip the full check of the final trunk")
    run.add_argument("--keep-worktrees", action="store_true")
    run.add_argument("--effort", default="high", choices=("low", "medium", "high", "xhigh", "max"),
                     help="passed to `claude --effort` (default high)")
    run.add_argument("--max-usd-per-agent", type=float, help="passed to `claude --max-budget-usd` as a spending cap")
    run.add_argument("--no-stop-hook", action="store_true", help="do not send agents back to work when they stop early")
    run.add_argument("--pace", type=float, default=1.0, help="dry run only: seconds per fake agent step")
    run.add_argument("--breaker", type=int, default=3, help="dry run only: index of the fake agent that breaks the build, -1 for none")
    args = ap.parse_args(argv)

    dibs = args.dibs or default_bin(REPO / "target" / "release" / "dibs", REPO / "target" / "debug" / "dibs")
    simon = args.simon or default_bin(REPO / "simon" / "simon")
    if not dibs:
        ap.error("no dibs binary; build it with `cargo build -j 4 -p dibs-cli` or pass --dibs")
    if args.arm != "none" and not simon:
        ap.error("no simon binary; build it with `cd simon && go build -o simon ./cmd/simon` or pass --simon")
    if not (args.lab / "lab.json").is_file():
        ap.error(f"no lab at {args.lab}; run experiments/collide/lab/setup.sh first")
    if not args.dry_run and not shutil.which(args.claude):
        ap.error(f"{args.claude} not found on PATH")

    model = args.model
    run_id = args.run_id or "{}-n{}-{}-s{}-{}{}".format(
        args.arm, args.agents, model.replace("/", "_"), args.seed, time.strftime("%Y%m%dT%H%M%SZ", time.gmtime()),
        "-dry" if args.dry_run else "")
    cfg = Config(
        arm=args.arm, agents=args.agents, model=model, budget_s=int(args.budget_min * 60), seed=args.seed,
        run_id=run_id, out_root=args.out.resolve(), lab=args.lab.resolve(),
        lab_scripts=(REPO / "experiments" / "collide" / "lab").resolve(), dibs=dibs.resolve(),
        simon=(simon.resolve() if simon else Path("simon")), claude=args.claude, dry_run=args.dry_run,
        check=args.check, bench_runs=args.bench_runs, final_check=not args.no_final_check,
        keep_worktrees=args.keep_worktrees, max_usd_per_agent=args.max_usd_per_agent, effort=args.effort, pace=args.pace, breaker=args.breaker,
        stop_hook=not args.no_stop_hook,
        command=["collide", *argv],
    )
    summary = Cell(cfg).run()
    brief = {k: summary[k] for k in ("run_id", "arm", "agents", "simulated", "landed_changes", "failed_attempts",
                                     "failed_by_reason", "claim_denials", "edits_blocked", "blocked_ms_total",
                                     "micro_usd_spent", "micro_usd_wasted", "wasted_share",
                                     "micro_usd_per_landed_change", "agents_with_unlanded_work_at_end",
                                     "wall_ms", "final_trunk")}
    brief["final_check_ok"] = (summary.get("final_check") or {}).get("ok")
    brief["out"] = str(cfg.out_root / run_id)
    print(json.dumps(brief, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
