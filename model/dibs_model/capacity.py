"""Agent capacity of a codebase, derived from measured pair overlap.

Definition. Let ``q`` be the measured probability that two changes made at
the same time share an ownership unit (a file, or a function). The agent
capacity ``N_theta`` of the codebase at that unit is the largest team size
``N`` for which the probability that some pair of the ``N`` agents collides
stays at or below ``theta``. We report ``theta = 50%`` and ``theta = 10%``.

Closed form. Treat the ``N (N - 1) / 2`` pairs as independent, each colliding
with probability ``q``:

    P_any(N) = 1 - (1 - q)^(N (N - 1) / 2)
    N_theta  = floor((1 + sqrt(1 + 8 M)) / 2),   M = ln(1 - theta) / ln(1 - q)

``M`` is the number of pairs the codebase tolerates. The expected number of
colliding pairs, ``q N (N - 1) / 2``, needs no independence: it is exact by
linearity for exchangeable agents.

Direction of the error. When each agent includes each unit independently
(any hot-spot distribution), the events "pair (a, b) does not collide" are
all decreasing in the same independent inclusions, so by the Harris
inequality they are positively correlated and ``P_any`` above is an upper
bound on the true probability. The capacity from the closed form is then a
lower bound: a cautious number. Git's measured collision windows sit below
the closed form, as this predicts; ``capacity.json`` shows both.

Inputs. ``read_overlaps`` accepts three shapes, and refuses anything else:

* a collision file from ``dibs-replay collide`` (schema ``dibs-replay/v1``,
  with a ``collide`` block), such as ``results/replay/git.collide.json``;
* a model replay input (schema ``dibs-model/replay-input/v0``) such as
  ``results/replay/summary.json``;
* a fleet summary: a list, or an object with ``repositories``, ``repos`` or
  ``results``, whose entries are either of the above.

Run ``python -m dibs_model.capacity`` to write ``results/model/capacity.json``.
"""

from __future__ import annotations

import argparse
import json
import math
import sys
from dataclasses import dataclass, field
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from .frontier import Overlap

REPO_ROOT = Path(__file__).resolve().parents[2]
REPLAY_DIR = REPO_ROOT / "results" / "replay"
DEFAULT_SOURCES = (
    REPLAY_DIR / "summary.json",
    REPLAY_DIR / "fleet" / "summary.json",
)
OUT_PATH = REPO_ROOT / "results" / "model" / "capacity.json"
THRESHOLDS = (0.5, 0.1)
TEAM_SIZES = (8, 16, 32)
GRAINS = ("file", "function")
PROVENANCE_KEYS = ("command", "date", "dibs_commit", "repo_head")
LABEL = (
    "DERIVED from measured pair overlap under the assumptions listed here. "
    "A capacity is a model quantity, not a measured team size."
)
ASSUMPTIONS = [
    "q is the probability that two changes made at the same time share an ownership unit. "
    "Headline q: two changes next to each other on the mainline (the closest the history "
    "gets to two agents working at once). Sensitivity: two changes drawn at random from the "
    "whole history.",
    "Agents' footprints look like the history's changes: same sizes, same hot spots.",
    "Pairs collide independently (closed form). Under independent unit inclusions this "
    "overstates the chance of some collision (Harris inequality), so the capacity is a "
    "lower bound. Where measured windows exist they are shown next to it.",
    "A collision is a shared unit, not a merge conflict: two changes to one file or one "
    "function may still merge cleanly. The capacity counts contention, not failures.",
    "At function level, files the entity parser could not split count as one whole-file "
    "unit, so function-level q is an upper bound on what a full parser would give.",
]


# --------------------------------------------------------------------------
# Closed forms
# --------------------------------------------------------------------------


def pairs(n: int) -> int:
    return n * (n - 1) // 2


def any_collision(q: float, n: int) -> float:
    """``1 - (1 - q)^(n (n - 1) / 2)``: some pair collides, pairs independent."""
    if n < 2 or q <= 0.0:
        return 0.0
    if q >= 1.0:
        return 1.0
    return -math.expm1(pairs(n) * math.log1p(-q))


def expected_pairs(q: float, n: int) -> float:
    """``q n (n - 1) / 2``: expected colliding pairs, exact by linearity."""
    return q * pairs(n)


def tolerated_pairs(q: float, theta: float) -> float:
    """``M = ln(1 - theta) / ln(1 - q)``: pairs a codebase tolerates at ``theta``."""
    if not 0.0 < theta < 1.0:
        raise ValueError("theta must be strictly between 0 and 1")
    if q <= 0.0:
        return math.inf
    if q >= 1.0:
        return 0.0
    return math.log1p(-theta) / math.log1p(-q)


def capacity(q: float, theta: float) -> int | None:
    """Largest ``N`` with ``any_collision(q, N) <= theta``. ``None`` when unbounded."""
    m = tolerated_pairs(q, theta)
    if math.isinf(m):
        return None
    n = math.floor((1.0 + math.sqrt(1.0 + 8.0 * m)) / 2.0)
    # Guard the floor against rounding on either side.
    while n >= 2 and any_collision(q, n) > theta:
        n -= 1
    while any_collision(q, n + 1) <= theta:
        n += 1
    return max(n, 1)


# --------------------------------------------------------------------------
# Reading measured overlap
# --------------------------------------------------------------------------


@dataclass
class GrainOverlap:
    adjacent: Overlap | None
    random: Overlap | None
    windows: list[dict[str, Any]] = field(default_factory=list)
    units: int | None = None
    effective_units: float | None = None
    mean_footprint: float | None = None


@dataclass
class RepoOverlap:
    repo: str
    source: str
    synthetic: bool
    revision: str | None
    changes: int | None
    span: list[str] | None
    grains: dict[str, GrainOverlap]
    provenance: dict[str, Any]


def _rel(path: Path) -> str:
    path = path.resolve()
    return str(path.relative_to(REPO_ROOT)) if path.is_relative_to(REPO_ROOT) else str(path)


def _point(pt: dict[str, Any], what: str) -> Overlap:
    n_ok = pt.get("trials") or pt.get("pairs")
    hit = pt.get("collided", pt.get("overlapped"))
    return Overlap(float(pt["p"]), float(pt["lo"]), float(pt["hi"]), f"{what}: {hit} of {n_ok}")


def _grain_from_collide(body: dict[str, Any]) -> GrainOverlap:
    windows = [
        {
            "n": int(c["n"]),
            "p": float(c["p"]),
            "lo": float(c["lo"]),
            "hi": float(c["hi"]),
            "trials": int(c["trials"]),
        }
        for c in body.get("collisions", [])
    ]
    adj = body.get("pair_adjacent")
    if adj is None:
        adj = next((c for c in body.get("collisions", []) if c["n"] == 2), None)
    rnd = body.get("pair_random")
    return GrainOverlap(
        adjacent=_point(adj, "adjacent mainline pairs (n=2)") if adj else None,
        random=_point(rnd, "random pairs from the whole history") if rnd else None,
        windows=windows,
        units=body.get("units"),
        effective_units=body.get("effective_units"),
        mean_footprint=body.get("mean_footprint"),
    )


def _from_collide(doc: dict[str, Any], source: str) -> RepoOverlap:
    c = doc["collide"]
    grains = c["granularities"]
    prov = doc.get("provenance", {})
    return RepoOverlap(
        repo=str(doc.get("repo")),
        source=source,
        synthetic=bool(doc["synthetic"]),
        revision=prov.get("repo_head"),
        changes=c.get("topics"),
        span=c.get("span"),
        grains={g: _grain_from_collide(c["granularities"][g]) for g in GRAINS if g in grains},
        provenance={k: prov[k] for k in PROVENANCE_KEYS if k in prov},
    )


def _from_model_input(doc: dict[str, Any], source: str) -> list[RepoOverlap]:
    from .replay import parse_replay  # validates the whole file

    parsed = parse_replay(doc, source)
    out = []
    for raw, rep in zip(doc["repositories"], parsed.repositories, strict=True):
        grains = {}
        for g, gr in rep.granularities.items():
            body = raw["granularities"][g]
            pts = [
                {"n": p.n, "p": p.p, "lo": p.lo, "hi": p.hi, "trials": p.trials}
                for p in gr.collisions
            ]
            adj = next((p for p in pts if p["n"] == 2), None)
            rnd = body.get("pair_random")
            grains[g] = GrainOverlap(
                adjacent=_point(adj, "adjacent mainline pairs (n=2)") if adj else None,
                random=_point(rnd, "random pairs from the whole history") if rnd else None,
                windows=pts,
                units=len(gr.units),
                effective_units=gr.effective_units,
                mean_footprint=gr.mean_footprint,
            )
        out.append(
            RepoOverlap(
                rep.repo,
                source,
                parsed.synthetic,
                rep.revision,
                rep.changes,
                None,
                grains,
                dict(parsed.provenance),
            )
        )
    return out


def read_overlaps(path: Path) -> list[RepoOverlap]:
    """Read every repository's measured pair overlap from one file."""
    doc = json.loads(path.read_text(encoding="utf-8"))
    return _read_doc(doc, _rel(path))


def _read_doc(doc: Any, source: str) -> list[RepoOverlap]:
    if isinstance(doc, list):
        return [r for d in doc for r in _read_doc(d, source)]
    if not isinstance(doc, dict):
        raise ValueError(f"{source}: expected a JSON object or list")
    if "collide" in doc:
        if "synthetic" not in doc:
            raise ValueError(f"{source}: collision file without a synthetic flag")
        return [_from_collide(doc, source)]
    if doc.get("schema") == "dibs-model/replay-input/v0":
        return _from_model_input(doc, source)
    for key in ("repositories", "repos", "results"):
        if isinstance(doc.get(key), list):
            return [r for d in doc[key] for r in _read_doc(d, source)]
        if isinstance(doc.get(key), dict):
            return [r for d in doc[key].values() for r in _read_doc(d, source)]
    raise ValueError(f"{source}: not a collision file, a replay input or a fleet summary")


def default_sources() -> list[Path]:
    """The replay summary and the fleet summary when they exist, else every collision file."""
    found = [p for p in DEFAULT_SOURCES if p.exists()]
    if not (REPLAY_DIR / "summary.json").exists():
        found += sorted(REPLAY_DIR.glob("*.collide.json"))
    return found


# --------------------------------------------------------------------------
# Tables
# --------------------------------------------------------------------------


def _band(ov: Overlap, sizes: tuple[int, ...]) -> dict[str, Any]:
    cap = {
        f"{int(t * 100)}%": {
            "agents": capacity(ov.p, t),
            "range": [capacity(ov.hi, t), capacity(ov.lo, t)],
            "tolerated_pairs": round(tolerated_pairs(ov.p, t), 3),
        }
        for t in THRESHOLDS
    }
    at = {
        str(n): {
            "expected_colliding_pairs": round(expected_pairs(ov.p, n), 3),
            "expected_colliding_pairs_range": [
                round(expected_pairs(ov.lo, n), 3),
                round(expected_pairs(ov.hi, n), 3),
            ],
            "p_some_pair_collides_closed_form": round(any_collision(ov.p, n), 4),
        }
        for n in sizes
    }
    return {
        "q": ov.p,
        "q_interval": [ov.lo, ov.hi],
        "q_source": ov.source,
        "capacity": cap,
        "at_team_size": at,
    }


def measured_capacity(windows: list[dict[str, Any]], theta: float) -> dict[str, Any] | None:
    """Bracket the capacity on the measured window grid: last n with p <= theta, next n above."""
    pts = sorted(windows, key=lambda w: w["n"])
    if not pts:
        return None
    below = [w["n"] for w in pts if w["p"] <= theta]
    above = [w["n"] for w in pts if w["p"] > theta]
    return {
        "at_least": max(below) if below else 1,
        "below": min(above) if above else None,
        "note": "measured windows of consecutive mainline changes, grid points only",
    }


def repo_table(r: RepoOverlap, sizes: tuple[int, ...] = TEAM_SIZES) -> dict[str, Any]:
    out: dict[str, Any] = {
        "repo": r.repo,
        "source": r.source,
        "synthetic": r.synthetic,
        "revision": r.revision,
        "changes": r.changes,
        "span": r.span,
        "provenance": r.provenance,
        "grains": {},
    }
    for g, gr in r.grains.items():
        row: dict[str, Any] = {
            "units": gr.units,
            "effective_units": gr.effective_units,
            "mean_footprint": gr.mean_footprint,
        }
        if gr.adjacent:
            row["headline"] = _band(gr.adjacent, sizes)
        if gr.random:
            row["sensitivity_random_pairs"] = _band(gr.random, sizes)
        if gr.windows:
            row["measured_windows"] = {
                "points": [w for w in gr.windows if w["n"] in (2, 4, 8, 16, 32)],
                "capacity": {
                    f"{int(t * 100)}%": measured_capacity(gr.windows, t) for t in THRESHOLDS
                },
            }
        out["grains"][g] = row
    adj = {g: r.grains[g].adjacent for g in GRAINS if g in r.grains and r.grains[g].adjacent}
    if len(adj) == 2:
        out["function_over_file"] = round(adj["function"].p / adj["file"].p, 4)
    return out


def build(sources: list[Path], argv: list[str]) -> dict[str, Any]:
    repos: list[dict[str, Any]] = []
    skipped: list[dict[str, str]] = []
    for path in sources:
        try:
            for r in read_overlaps(path):
                repos.append(repo_table(r))
        except (ValueError, KeyError) as exc:
            skipped.append({"source": _rel(path), "reason": str(exc)})
    return {
        "schema": "dibs-model/capacity/v1",
        "label": LABEL,
        "definition": (
            "Agent capacity N_theta: the largest team size N for which the probability that "
            "some pair of N concurrent agents shares an ownership unit stays at or below theta. "
            "Closed form 1 - (1 - q)^(N (N - 1) / 2) with q the measured pair overlap; "
            "expected colliding pairs q N (N - 1) / 2."
        ),
        "assumptions": ASSUMPTIONS,
        "thresholds": list(THRESHOLDS),
        "team_sizes": list(TEAM_SIZES),
        "repositories": repos,
        "skipped": skipped,
        "provenance": {
            "command": "python -m dibs_model.capacity " + " ".join(argv),
            "date": datetime.now(UTC).strftime("%Y-%m-%dT%H:%M:%SZ"),
            "sources": [_rel(p) for p in sources],
        },
    }


def main(argv: list[str] | None = None) -> int:
    argv = sys.argv[1:] if argv is None else argv
    ap = argparse.ArgumentParser(prog="python -m dibs_model.capacity")
    ap.add_argument(
        "sources",
        nargs="*",
        type=Path,
        help="collision files, replay inputs or fleet summaries "
        "(default: results/replay/summary.json and fleet/summary.json, "
        "else results/replay/*.collide.json)",
    )
    ap.add_argument("--out", type=Path, default=OUT_PATH)
    args = ap.parse_args(argv)
    sources = args.sources or default_sources()
    if not sources:
        print("no replay results found", file=sys.stderr)
        return 1
    doc = build(sources, argv)
    args.out.parent.mkdir(parents=True, exist_ok=True)
    args.out.write_text(json.dumps(doc, indent=2) + "\n", encoding="utf-8")
    for r in doc["repositories"]:
        for g, row in r["grains"].items():
            h = row.get("headline")
            if h:
                c = h["capacity"]
                p8 = h["at_team_size"]["8"]["expected_colliding_pairs"]
                print(
                    f"{r['repo']:>12} {g:>8}  q={h['q']:.4f}  N50={c['50%']['agents']}  "
                    f"N10={c['10%']['agents']}  pairs@8={p8}"
                )
    for s in doc["skipped"]:
        print(f"skipped {s['source']}: {s['reason']}", file=sys.stderr)
    print(f"wrote {_rel(args.out)}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
