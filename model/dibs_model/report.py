"""Regenerate ``results/model/``: fits, a checkable prediction, figures, provenance.

    uv run python -m dibs_model.report                 # everything, into ../results/model
    uv run python -m dibs_model.report --offline       # skip re-reading the chart data online
    uv run python -m dibs_model.report --replay PATH   # take overlaps from another replay file

The prediction needs the measured pair overlap of Git at file and at function
level, which the replay experiment writes to ``results/replay/summary.json``.
Without that file the prediction is reported as pending, with a table that is
conditional on assumed reductions and says so.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import platform
import subprocess
import sys
import urllib.request
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

import matplotlib
import numpy as np
import scipy

from . import __version__
from . import capacity as cap
from . import frontier as fr

REPO_ROOT = Path(__file__).resolve().parents[2]
OUT_DIR = REPO_ROOT / "results" / "model"
REPLAY_SUMMARY = REPO_ROOT / "results" / "replay" / "summary.json"
PREDICTION_SIZES = (8, 16, 32)
CONDITIONAL_RATIOS = (1.0, 0.75, 0.5, 0.33, 0.25)


def _git(*args: str) -> str | None:
    try:
        return subprocess.run(
            ["git", *args], cwd=REPO_ROOT, capture_output=True, text=True, check=True
        ).stdout.strip()
    except (OSError, subprocess.CalledProcessError):
        return None


def _rel(path: Path) -> str:
    path = path.resolve()
    return str(path.relative_to(REPO_ROOT)) if path.is_relative_to(REPO_ROOT) else str(path)


def provenance(argv: list[str], data_path: Path) -> dict[str, Any]:
    dirty = _git("status", "--porcelain", "--", "model")
    return {
        "generated_by": "model/dibs_model/report.py",
        "command": "uv run python -m dibs_model.report " + " ".join(argv),
        "working_directory": "model/",
        "date_utc": datetime.now(UTC).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "repo_commit": _git("rev-parse", "HEAD"),
        "model_dir_uncommitted_changes": bool(dirty) if dirty is not None else None,
        "dibs_model_version": __version__,
        "python": platform.python_version(),
        "numpy": np.__version__,
        "scipy": scipy.__version__,
        "matplotlib": matplotlib.__version__,
        "data": {
            "path": _rel(data_path),
            "sha256": hashlib.sha256(data_path.read_bytes()).hexdigest(),
            "source": fr.SOURCE,
        },
    }


def check_source(curves: list[fr.Curve], offline: bool) -> dict[str, Any]:
    """Compare the CSV with the chart bundle that the article ships, fetched now."""
    if offline:
        return {"checked": False, "reason": "--offline"}
    url = fr.SOURCE["chart_data_url"]
    try:
        req = urllib.request.Request(url, headers={"User-Agent": "dibs-model"})
        with urllib.request.urlopen(req, timeout=20) as resp:
            body = resp.read()
    except OSError as exc:
        return {"checked": False, "reason": f"fetch failed: {exc}"}
    problems = fr.verify_against_chart(curves, body.decode("utf-8"))
    return {
        "checked": True,
        "url": url,
        "fetched_utc": datetime.now(UTC).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "sha256": hashlib.sha256(body).hexdigest(),
        "values_compared": 8 * len(curves),
        "mismatches": problems,
        "matches": not problems,
    }


# --------------------------------------------------------------------------
# Overlaps from a replay file
# --------------------------------------------------------------------------


def overlaps_from_replay(path: Path, repo: str) -> dict[str, Any]:
    """Pair overlap of one repository at file and function level.

    Headline: two changes next to each other on the mainline (the ``n = 2``
    window), the closest the history gets to two agents working at once.
    Sensitivity: two changes drawn at random from the whole history
    (``pair_random``), when the file has it.
    """
    found = [r for r in cap.read_overlaps(path) if r.repo.lower() == repo.lower()]
    if not found:
        names = [r.repo for r in cap.read_overlaps(path)]
        raise SystemExit(f"{path}: no repository named {repo!r} (found {names})")
    r = found[0]
    out: dict[str, Any] = {
        "path": _rel(path),
        "synthetic": r.synthetic,
        "provenance": r.provenance,
        "repo": r.repo,
        "revision": r.revision,
        "changes": r.changes,
    }
    for grain in ("file", "function"):
        g = r.grains.get(grain)
        if g is None or g.adjacent is None:
            raise SystemExit(f"{path}: {r.repo} has no n=2 point at {grain} level")
        out[grain] = g.adjacent
        if g.random is not None:
            out[f"random_{grain}"] = g.random
    return out


def default_replay(repo: str) -> Path:
    """The replay summary when it exists, else the repository's collision file."""
    for p in (REPLAY_SUMMARY, REPLAY_SUMMARY.parent / f"{repo}.collide.json"):
        if p.exists():
            return p
    return REPLAY_SUMMARY


def prediction_block(
    curves: list[fr.Curve], noise_var: float, replay: Path | None, repo: str, draws: int
) -> dict[str, Any]:
    git_curves = [c for c in curves if c.task == "git"]
    source = replay or default_replay(repo)
    block: dict[str, Any] = {
        "label": "MODEL PREDICTION, not a measurement",
        "question": "Speedup of the Git task at 8, 16 and 32 agents under file-level "
        "versus function-level ownership, given the measured pair overlap at each level.",
        "assumptions": [
            "Replit's published Git curves are the file-level regime: the fitted coherence "
            "kappa equals phi r c_file / 2.",
            "Function-level ownership changes only the pair collision probability: kappa "
            "is multiplied by R = c_function / c_file. The redo cost per collision (r) and "
            "the share of it that blocks the team (phi) do not change.",
            "Cautious reading: contention sigma is unchanged (none of it is collision redo). "
            "Generous reading: sigma is also multiplied by R (all of it is). A speedup curve "
            "cannot tell these apart.",
            "The y axis is a median artifact speedup, not a rate of work. The law is applied "
            "to it descriptively.",
        ],
    }
    if not source.exists():
        block["status"] = "pending: no replay summary yet"
        block["expected_input"] = _rel(source)
        block["conditional_on_assumed_R"] = {
            "label": "CONDITIONAL on an assumed R, not measured. Cautious reading.",
            "curves": {
                c.id: fr.conditional_prediction(c, CONDITIONAL_RATIOS, PREDICTION_SIZES)
                for c in git_curves
            },
        }
        return block
    ov = overlaps_from_replay(source, repo)
    block["status"] = "synthetic input, for tests only" if ov["synthetic"] else "computed"
    block["synthetic"] = ov["synthetic"]
    block["input"] = {k: (v.__dict__ if isinstance(v, fr.Overlap) else v) for k, v in ov.items()}
    block["curves"] = [
        fr.ownership_prediction(
            c, ov["file"], ov["function"], noise_var, PREDICTION_SIZES, draws=draws
        )
        for c in git_curves
    ]
    if "random_file" in ov and "random_function" in ov:
        block["sensitivity_random_pairs"] = {
            "label": "Same prediction, pair overlap of random pairs from the whole history.",
            "curves": [
                fr.ownership_prediction(
                    c,
                    ov["random_file"],
                    ov["random_function"],
                    noise_var,
                    PREDICTION_SIZES,
                    draws=draws,
                )
                for c in git_curves
            ],
        }
    return block


# --------------------------------------------------------------------------
# Summary
# --------------------------------------------------------------------------


def identification_counts(fits: dict[str, Any]) -> dict[str, Any]:
    out: dict[str, Any] = {}
    for law, params in (("amdahl", ("single", "sigma")), ("usl", ("single", "sigma", "kappa"))):
        for p in params:
            tally: dict[str, int] = {}
            for c in fits["curves"]:
                v = c["laws"][law]["intervals"][p]["verdict"]
                tally[v] = tally.get(v, 0) + 1
            out[f"{law}.{p}"] = tally
    tally = {}
    for v in fits["joint"]["intervals"].values():
        tally[v["verdict"]] = tally.get(v["verdict"], 0) + 1
    out["collision.beta_and_gamma"] = tally
    return out


def cost_highlights(rows: list[dict[str, Any]]) -> dict[str, Any]:
    def pick(curve: str, n: int) -> dict[str, Any]:
        return next(r for r in rows if r["curve"] == curve and r["agents"] == n)

    keys = ("speedup", "cost_usd", "dollars_per_unit_gain")
    out: dict[str, Any] = {}
    for curve in ("git/opus", "numpy/opus", "numpy/astra62"):
        solo, team = pick(curve, 1), pick(curve, 32)
        out[curve] = {
            "solo": {k: solo[k] for k in keys},
            "32_agents": {k: team[k] for k in (*keys, "marginal_dollars_per_unit_gain")},
            "speedup_over_solo": team["speedup_over_solo"],
            "cost_over_solo": team["cost_over_solo"],
        }
    cheapest = {}
    for task in fr.TASKS:
        priced = [r for r in rows if r["task"] == task and r["dollars_per_unit_gain"]]
        best = min(priced, key=lambda r: r["dollars_per_unit_gain"])
        cheapest[task] = {k: best[k] for k in ("model", "agents", *keys)}
    out["cheapest_dollars_per_unit_gain_by_task"] = cheapest
    teams = [r for r in rows if r["agents"] > 1]
    solo_price = {r["curve"]: r["dollars_per_unit_gain"] for r in rows if r["agents"] == 1}
    out["team_configurations"] = len(teams)
    out["team_configurations_that_beat_solo"] = sum(r["speedup_over_solo"] > 1 for r in teams)
    out["team_configurations_cheaper_per_unit_gain_than_solo"] = sum(
        r["dollars_per_unit_gain"] is not None
        and (solo_price[r["curve"]] is None or r["dollars_per_unit_gain"] < solo_price[r["curve"]])
        for r in teams
    )
    return out


def build(argv: list[str]) -> int:
    ap = argparse.ArgumentParser(prog="python -m dibs_model.report")
    ap.add_argument("--out", type=Path, default=OUT_DIR)
    ap.add_argument("--offline", action="store_true")
    ap.add_argument("--replay", type=Path, default=None)
    ap.add_argument("--repo", default="git")
    ap.add_argument("--draws", type=int, default=1000)
    ap.add_argument("--no-figures", action="store_true")
    ap.add_argument(
        "--figures-only",
        action="store_true",
        help="redraw the figures from the fits.json and prediction.json already in --out",
    )
    args = ap.parse_args(argv)

    if args.figures_only:
        from . import figures

        fits_doc = json.loads((args.out / "fits.json").read_text(encoding="utf-8"))
        pred = json.loads((args.out / "prediction.json").read_text(encoding="utf-8"))
        figures.render_all(fits_doc, pred, args.out / "figures")
        print(f"redrew {args.out / 'figures'}", file=sys.stderr)
        return 0

    curves = fr.load_frontier()
    prov = provenance(argv, fr.FRONTIER_PATH)
    prov["source_check"] = check_source(curves, args.offline)
    if prov["source_check"].get("checked") and not prov["source_check"]["matches"]:
        print(
            "the CSV does not match the chart data:",
            prov["source_check"]["mismatches"],
            file=sys.stderr,
        )
        return 1

    print("fitting 24 curves...", file=sys.stderr)
    fits = fr.fit_all(curves)
    print("held-out prediction of N=32...", file=sys.stderr)
    held = fr.held_out(curves)
    costs = fr.cost_table(curves)
    print("ownership prediction...", file=sys.stderr)
    pred = prediction_block(
        curves, fits["noise_by_task"]["usl"]["git"]["var_log"], args.replay, args.repo, args.draws
    )

    args.out.mkdir(parents=True, exist_ok=True)
    fits_doc = {
        "schema": "dibs-model/frontier-fits/v1",
        "note": "Fits of three laws to the 24 published curves. Every number here is computed "
        "from the published points by the command in provenance. Nothing is measured by "
        "this project except where a field says so.",
        "provenance": prov,
        "laws": {
            "amdahl": "S(n) = s1 n / (1 + sigma (n - 1)); per curve",
            "usl": "S(n) = s1 n / (1 + sigma (n - 1) + kappa n (n - 1)); per curve",
            "collision": "USL shape with kappa[task, model] = beta[model] * gamma[task], "
            "gamma[git] = 1; s1 and sigma per curve; one joint fit over all 24 curves",
        },
        "error_model": "Least squares on log S. Intervals: 95 percent profile likelihood. "
        "Per-curve fits use the log noise variance pooled over the six curves of the same "
        "task under the same law (noise_by_task); the joint fit uses the variance pooled "
        "over all 24 curves (noise.collision).",
        **fits,
        "held_out": held,
        "cost": costs,
    }
    (args.out / "fits.json").write_text(json.dumps(fits_doc, indent=1, allow_nan=False) + "\n")
    (args.out / "prediction.json").write_text(
        json.dumps({"provenance": prov, **pred}, indent=1, allow_nan=False) + "\n"
    )

    joint_iv = fits["joint"]["intervals"]
    summary = {
        "schema": "dibs-model/summary/v1",
        "provenance": prov,
        "data": {
            "points": 96,
            "curves": len(curves),
            "tasks": list(fr.TASKS),
            "models": sorted({c.model for c in curves}),
            "team_sizes": list(fr.SIZES),
            "runs_per_point": 1,
        },
        "comparison": fits["comparison"],
        "held_out_N32": held["summary"],
        "identification": identification_counts(fits),
        "collision_law": {
            "beta": {
                k: {"estimate": v, **{x: joint_iv[f"beta:{k}"][x] for x in ("lo", "hi", "verdict")}}
                for k, v in fits["joint"]["beta"].items()
            },
            "gamma": {
                k: (
                    {"estimate": 1.0, "verdict": "fixed (reference)"}
                    if k == "git"
                    else {
                        "estimate": v,
                        **{x: joint_iv[f"gamma:{k}"][x] for x in ("lo", "hi", "verdict")},
                    }
                )
                for k, v in fits["joint"]["gamma"].items()
            },
        },
        "cost": cost_highlights(costs),
        "prediction": {k: v for k, v in pred.items() if k != "curves"}
        | (
            {"git/opus": next(c for c in pred["curves"] if c["curve"] == "git/opus")}
            if "curves" in pred
            else {}
        ),
    }
    (args.out / "summary.json").write_text(json.dumps(summary, indent=1, allow_nan=False) + "\n")

    if not args.no_figures:
        from . import figures

        figures.render_all(fits_doc, pred, args.out / "figures")
    print(f"wrote {args.out}", file=sys.stderr)
    return 0


def main() -> int:
    return build(sys.argv[1:])


if __name__ == "__main__":
    raise SystemExit(main())
