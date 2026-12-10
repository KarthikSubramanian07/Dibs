"""Pre-registered prediction for the live agent experiment on the xdiff lab.

Written before any real cell runs. It states, for the four arms (none,
claims only, gate only, both) at N = 4 and N = 8 agents, the predicted
direction and rough size of conflicts, rejected landings, wasted spend and
blocked time, the reasoning, and which results would count against the model.

The sizes come from the collision model of Part 1 run on stated assumptions:

* Hot spots: where agents edit inside ``xdiff/`` follows Git's own history of
  those files and functions (``results/replay/git.collide.json``). A second
  scenario squares those weights, a stand-in for agents that all chase the
  same profile hot spots. The truth for an optimization task is probably
  closer to the second.
* Footprints: each agent lands one change touching ``K_FILE`` files and
  ``K_FUNCTION`` functions.
* A textual merge conflict needs two changes in one function (Git merges
  conflict on overlapping hunks). A claim conflict needs the same.

Run ``python -m dibs_model.prereg`` to write ``results/model/prereg.json``.
The command refuses to overwrite an existing file unless ``--force`` is given,
so the recorded prediction stays the one made before the experiment.
"""

from __future__ import annotations

import argparse
import json
import subprocess
import sys
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

import numpy as np

from . import collisions as col
from . import montecarlo as mc

REPO_ROOT = Path(__file__).resolve().parents[2]
SOURCE = REPO_ROOT / "results" / "replay" / "git.collide.json"
OUT_PATH = REPO_ROOT / "results" / "model" / "prereg.json"
EDITABLE = [
    "xdiff.h",
    "xdiffi.c",
    "xdiffi.h",
    "xemit.c",
    "xemit.h",
    "xhistogram.c",
    "xinclude.h",
    "xmacros.h",
    "xmerge.c",
    "xpatience.c",
    "xprepare.c",
    "xprepare.h",
    "xtypes.h",
    "xutils.c",
    "xutils.h",
]
K_FILE = 2
K_FUNCTION = 3
TEAM_SIZES = (4, 8)
SEED = 20261210
TRIALS = 20_000


def xdiff_weights(source: Path = SOURCE) -> dict[str, dict[str, int]]:
    """Touch counts of the 15 editable files and of the functions inside them."""
    doc = json.loads(source.read_text(encoding="utf-8"))
    g = doc["collide"]["granularities"]
    files = {f"xdiff/{f}" for f in EDITABLE}
    return {
        "file": {k: v for k, v in g["file"]["unit_touches"].items() if k in files},
        "function": {
            k: v for k, v in g["function"]["unit_touches"].items() if k.split("#")[0] in files
        },
    }


def scenario(touches: dict[str, int], power: float, k: int) -> dict[str, Any]:
    w = np.array(sorted(touches.values(), reverse=True), dtype=np.float64) ** power
    p = col.normalize(w)
    q = col.pair_collision(col.inclusion_probability(p, float(k), sizes="fixed"))
    rows = {}
    for n in TEAM_SIZES:
        s = mc.simulate(SEED + n, p, n, k, trials=TRIALS, sizes="fixed")
        rows[str(n)] = {
            "expected_colliding_pairs": round(float(col.expected_colliding_pairs(q, n)), 3),
            "p_some_pair_collides": round(s.any_collision.value, 3),
            "agents_losing_first_wins": round(s.lost_first_wins.value, 3),
            "share_of_agents_losing": round(s.lost_first_wins.value / n, 3),
        }
    return {
        "units": len(touches),
        "effective_units": round(col.effective_units(w), 2),
        "footprint": k,
        "pair_overlap_q": round(q, 4),
        "at": rows,
    }


def model_numbers(source: Path = SOURCE) -> dict[str, Any]:
    w = xdiff_weights(source)
    out: dict[str, Any] = {}
    for name, power in (("history", 1.0), ("hot_path", 2.0)):
        out[name] = {
            "file": scenario(w["file"], power, K_FILE),
            "function": scenario(w["function"], power, K_FUNCTION),
        }
    return out


def _range(m: dict[str, Any], grain: str, n: int, key: str) -> list[float]:
    vals = [m[s][grain]["at"][str(n)][key] for s in ("history", "hot_path")]
    return [min(vals), max(vals)]


def predictions(m: dict[str, Any]) -> list[dict[str, Any]]:
    loss4 = _range(m, "function", 4, "agents_losing_first_wins")
    loss8 = _range(m, "function", 8, "agents_losing_first_wins")
    share8 = _range(m, "function", 8, "share_of_agents_losing")
    pairs4 = _range(m, "function", 4, "expected_colliding_pairs")
    pairs8 = _range(m, "function", 8, "expected_colliding_pairs")
    ratio = (pairs8[0] + pairs8[1]) / (pairs4[0] + pairs4[1])
    return [
        {
            "metric": "conflicts",
            "definition": "plain git merges that stop on a conflict, plus gate rejections "
            "with reason merge_conflict",
            "prediction": {
                "none": f"N=4: about {loss4[0]:.1f} to {loss4[1]:.1f}; "
                f"N=8: about {loss8[0]:.1f} to {loss8[1]:.1f}",
                "gate": "about the same as none at the same N (the gate does not prevent "
                "overlap, it only refuses it at landing)",
                "claims": "at most 1 at either N; most overlaps become blocked edits instead",
                "both": "at most 1 at either N",
            },
            "direction": "claims and both have fewer conflicts than none and gate at N=8; "
            "conflicts in none rise faster than N from 4 to 8",
            "reasoning": "Conflicts come from two agents in one function. With hot spots this "
            "concentrated the model gives the first-wins losses quoted, growing with the number "
            "of pairs (6 at N=4, 28 at N=8). Claims stop the second agent before it edits.",
            "counts_against": "claims or both at N=8 with as many conflicts as none at N=8; or "
            "none at N=8 with no conflicts at all",
        },
        {
            "metric": "rejected landings",
            "definition": "land.rejected events from the gate, by reason",
            "prediction": {
                "none": "not applicable (no gate)",
                "claims": "not applicable (no gate)",
                "gate": f"merge_conflict rejections about as many as conflicts in none "
                f"(N=4: {loss4[0]:.1f} to {loss4[1]:.1f}; N=8: {loss8[0]:.1f} to "
                f"{loss8[1]:.1f}); stale and check_failed rejections on top, with no size "
                "predicted: they depend on how often agents sync and how often they break "
                "the output, which the model does not cover",
                "both": "fewer merge_conflict rejections than gate; stale and check_failed "
                "about the same as gate",
            },
            "direction": "both <= gate in merge_conflict rejections at each N; rejections "
            "grow with N in both gate arms",
            "reasoning": "Stale rejections come from the serial queue (every landing moves "
            "the trunk), which claims do not change. Claims remove only the overlap.",
            "counts_against": "both with more merge_conflict rejections than gate at N=8",
        },
        {
            "metric": "trunk broken",
            "definition": "a plain merge that went in and then failed the check",
            "prediction": {
                "none": "at least one at N=8 is likely",
                "claims": "at least one at N=8 is likely; claims do not test anything",
                "gate": "zero, by construction",
                "both": "zero, by construction",
            },
            "direction": "this is a property of the gate, not a model prediction",
            "reasoning": "The gate runs the check before the trunk moves; the TLA+ model "
            "checks that property (Green) on small configurations.",
            "counts_against": "any broken trunk in gate or both is a bug, not a miss of the model",
        },
        {
            "metric": "wasted spend",
            "definition": "spend of agents with nothing on the trunk at the end, as a share "
            "of total spend",
            "prediction": {
                "none": f"N=8: roughly {share8[0]:.0%} to {share8[1]:.0%} from conflicts "
                "alone, plus agents whose change fails the check",
                "gate": "about the same as none",
                "claims": "lower than none at N=8, but not zero: a blocked agent may find "
                "nothing else worth doing in 15 files",
                "both": "lowest of the four at N=8",
            },
            "direction": "wasted share is higher at N=8 than at N=4 in every arm",
            "reasoning": "The lab has 15 editable files and a few hot functions. At N=8 the "
            "pair count exceeds what the codebase absorbs, so some agents cannot land "
            "anything useful whatever the coordination.",
            "counts_against": "a lower wasted share at N=8 than at N=4 in none or gate",
        },
        {
            "metric": "blocked time",
            "definition": "from claim.denied or edit.blocked until that agent's next "
            "claim.granted, or until it stopped",
            "prediction": {
                "none": "zero (no claims)",
                "gate": "zero (no claims)",
                "claims": f"positive at both N; total blocked time at N=8 about {ratio:.1f} "
                "times that at N=4 (the ratio of expected overlapping pairs)",
                "both": "as claims",
            },
            "direction": "grows faster than N, roughly with the number of pairs",
            "reasoning": "A given agent is blocked when another holds what it wants, which "
            "grows with N - 1; summed over N agents it grows with N (N - 1).",
            "counts_against": "total blocked time at N=8 less than twice that at N=4 in both "
            "claims and both",
        },
        {
            "metric": "final trunk speedup",
            "definition": "bench.sh on the final trunk",
            "prediction": {
                "all arms": "N=8 not clearly faster than N=4 (inside the lab's noise floor)"
            },
            "direction": "flat in N",
            "reasoning": "Replit's published Git curves are flat in team size, and the fit "
            "puts almost all of it in the contention term sigma, which coordination does "
            "not change. Dibs is expected to change waste, not speed.",
            "counts_against": "N=8 faster than N=4 by more than the noise floor in claims or "
            "both but not in none (that would mean coordination raised throughput, which the "
            "cautious reading says it cannot do here)",
        },
    ]


def _git(*args: str) -> str | None:
    try:
        return subprocess.run(
            ["git", *args], cwd=REPO_ROOT, capture_output=True, text=True, check=True
        ).stdout.strip()
    except (OSError, subprocess.CalledProcessError):
        return None


def build(argv: list[str]) -> dict[str, Any]:
    m = model_numbers()
    return {
        "schema": "dibs-model/prereg/v1",
        "label": "PREDICTION recorded before the experiment. Not a measurement.",
        "recorded_at": datetime.now(UTC).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "experiment": {
            "harness": "experiments/collide/harness",
            "lab": "experiments/collide/lab (Git xdiff, 15 editable files)",
            "arms": ["none", "claims", "gate", "both"],
            "team_sizes": list(TEAM_SIZES),
            "seeds": "one per cell, as planned in the harness README",
        },
        "assumptions": [
            "Hot spots: agents edit xdiff files and functions with the weights of Git's own "
            "history of them (scenario history), or with those weights squared, a stand-in "
            "for agents converging on the profile's hot path (scenario hot_path).",
            f"Each agent lands one change of {K_FILE} files and {K_FUNCTION} functions.",
            "Textual conflicts and claim denials both need two agents in one function.",
            "Changes land first come, first served; a change that overlaps one already "
            "landed is lost (first-wins), before any retry.",
        ],
        "model_numbers": m,
        "predictions": predictions(m),
        "how_to_read": "One seed per cell is one sample. A single cell cannot refute a "
        "size; the directions are the test. A direction that fails at both N counts "
        "against the model.",
        "provenance": {
            "command": "python -m dibs_model.prereg " + " ".join(argv),
            "repo_commit": _git("rev-parse", "HEAD"),
            "source": str(SOURCE.relative_to(REPO_ROOT)),
            "seed": SEED,
            "trials": TRIALS,
        },
    }


def main(argv: list[str] | None = None) -> int:
    argv = sys.argv[1:] if argv is None else argv
    ap = argparse.ArgumentParser(prog="python -m dibs_model.prereg")
    ap.add_argument("--out", type=Path, default=OUT_PATH)
    ap.add_argument("--force", action="store_true", help="overwrite an existing prediction")
    args = ap.parse_args(argv)
    if args.out.exists() and not args.force:
        print(f"{args.out} exists; a pre-registration is not rewritten", file=sys.stderr)
        return 1
    doc = build(argv)
    args.out.parent.mkdir(parents=True, exist_ok=True)
    args.out.write_text(json.dumps(doc, indent=2) + "\n", encoding="utf-8")
    for s, grains in doc["model_numbers"].items():
        for g, v in grains.items():
            print(
                s,
                g,
                "q",
                v["pair_overlap_q"],
                {n: r["agents_losing_first_wins"] for n, r in v["at"].items()},
            )
    print(f"wrote {args.out}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
