"""Loader for measured collision data from repository history.

The collision law of Part 1 needs three things per repository and per
granularity (file, function), and this module defines the file that carries
them. The format is version 0 and may change while the replay experiment is
being built. The loader refuses anything it does not understand instead of
guessing.

What the model needs, and why:

``unit_touches``
    For every unit, the number of changes whose footprint contains it.
    Divided by the number of changes this is the inclusion probability
    ``q`` of the unit, and normalized it is the hot-spot distribution ``p``
    with effective size ``1 / sum(p^2)``.
``footprint_sizes``
    A histogram: footprint size (number of distinct units) to number of
    changes. It gives the mean footprint ``k = sum(q)``.
``collisions``
    The measured probability that some pair among ``n`` concurrent changes
    shares a unit, for several ``n``, as counts with a confidence interval.
    This is what the law is tested against. The law has no free parameter
    once ``p`` and ``k`` are measured.

File layout (JSON)::

    {
      "schema": "dibs-model/replay-input/v0",
      "synthetic": false,
      "provenance": {"kind": "recorded", "source": "...", "commit": "...",
                     "date": "...", "command": "..."},
      "repositories": [
        {
          "repo": "git",
          "revision": "<commit the history was read at>",
          "changes": 12345,
          "granularities": {
            "file": {
              "unit_touches": {"xdiff/xdiffi.c": 41, "...": 3},
              "footprint_sizes": {"1": 7000, "2": 3100, "3": 2245},
              "confidence": 0.95,
              "collisions": [
                {"n": 2, "trials": 10000, "collided": 312, "lo": 0.028, "hi": 0.035}
              ]
            },
            "function": {"...": "same shape, units are entity ids path#kind:name"}
          }
        }
      ]
    }

Rules the loader enforces: ``synthetic`` must be present and must agree with
``provenance.kind``; the touches must add up to the footprints
(``sum(unit_touches) == sum(size * count)``) and the footprint counts to
``changes``; no unit is touched more often than there are changes; every
collision point must have ``0 <= collided <= trials`` and an interval that
contains ``collided / trials``.
"""

from __future__ import annotations

import argparse
import json
import sys
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import numpy as np
from numpy.typing import NDArray

from . import collisions as col
from . import montecarlo as mc

SCHEMA = "dibs-model/replay-input/v0"
GRANULARITIES = ("file", "function")
EXAMPLE_PATH = Path(__file__).resolve().parent.parent / "data" / "replay_example.synthetic.json"


class ReplayFormatError(ValueError):
    """The file does not follow the replay input format."""


@dataclass(frozen=True)
class CollisionPoint:
    """Measured chance that some pair among ``n`` concurrent changes collides."""

    n: int
    trials: int
    collided: int
    lo: float
    hi: float

    @property
    def p(self) -> float:
        return self.collided / self.trials


@dataclass(frozen=True)
class Granularity:
    """Measurements of one repository at one granularity."""

    name: str
    units: tuple[str, ...]
    touches: NDArray[np.int64]
    footprint_sizes: dict[int, int]
    confidence: float
    collisions: tuple[CollisionPoint, ...]

    @property
    def p(self) -> NDArray[np.float64]:
        """Hot-spot distribution: share of all touches that each unit receives."""
        return col.normalize(self.touches)

    @property
    def inclusion(self) -> NDArray[np.float64]:
        """Measured probability that a change touches each unit."""
        return self.touches / self.changes

    @property
    def effective_units(self) -> float:
        return col.effective_units(self.touches)

    @property
    def changes(self) -> int:
        return sum(self.footprint_sizes.values())

    @property
    def mean_footprint(self) -> float:
        return sum(s * c for s, c in self.footprint_sizes.items()) / self.changes


@dataclass(frozen=True)
class Repository:
    repo: str
    revision: str
    changes: int
    granularities: dict[str, Granularity]


@dataclass(frozen=True)
class ReplayFile:
    path: str
    synthetic: bool
    provenance: dict[str, str]
    repositories: tuple[Repository, ...]


def load_replay(path: Path | str) -> ReplayFile:
    """Read and validate one replay input file."""
    path = Path(path)
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
    except json.JSONDecodeError as exc:
        raise ReplayFormatError(f"{path.name}: not valid JSON ({exc})") from exc
    return parse_replay(raw, name=path.name)


def parse_replay(raw: Any, name: str = "<memory>") -> ReplayFile:
    """Validate an already decoded document. See the module docstring for the format."""

    def fail(message: str) -> ReplayFormatError:
        return ReplayFormatError(f"{name}: {message}")

    if not isinstance(raw, dict):
        raise fail("top level must be an object")
    if raw.get("schema") != SCHEMA:
        raise fail(f"schema must be {SCHEMA!r}, found {raw.get('schema')!r}")
    synthetic = raw.get("synthetic")
    if not isinstance(synthetic, bool):
        raise fail("'synthetic' must be true or false: generated data has to say so")
    provenance = raw.get("provenance")
    if not isinstance(provenance, dict):
        raise fail("'provenance' is required")
    for key in ("kind", "source", "commit", "date", "command"):
        if not isinstance(provenance.get(key), str):
            raise fail(f"provenance.{key} must be a string")
    if (provenance["kind"] == "synthetic") != synthetic:
        raise fail("'synthetic' and provenance.kind disagree")
    if provenance["kind"] not in ("recorded", "synthetic"):
        raise fail("provenance.kind must be 'recorded' or 'synthetic'")
    repos = raw.get("repositories")
    if not isinstance(repos, list) or not repos:
        raise fail("'repositories' must be a non-empty list")

    parsed = []
    for entry in repos:
        if not isinstance(entry, dict) or not isinstance(entry.get("repo"), str):
            raise fail("every repository needs a 'repo' name")
        where = f"repository {entry['repo']!r}"
        if not isinstance(entry.get("revision"), str):
            raise fail(f"{where}: 'revision' must be a string")
        changes = entry.get("changes")
        if not isinstance(changes, int) or changes <= 0:
            raise fail(f"{where}: 'changes' must be a positive integer")
        grains = entry.get("granularities")
        if not isinstance(grains, dict) or not grains:
            raise fail(f"{where}: 'granularities' must be a non-empty object")
        granularities = {}
        for grain, body in grains.items():
            if grain not in GRANULARITIES:
                raise fail(f"{where}: unknown granularity {grain!r}")
            granularities[grain] = _parse_granularity(
                body, grain, changes, f"{where}, {grain}", fail
            )
        parsed.append(Repository(entry["repo"], entry["revision"], changes, granularities))
    return ReplayFile(name, synthetic, dict(provenance), tuple(parsed))


def _parse_granularity(body: Any, grain: str, changes: int, where: str, fail) -> Granularity:
    if not isinstance(body, dict):
        raise fail(f"{where}: must be an object")
    touches = body.get("unit_touches")
    if not isinstance(touches, dict) or not touches:
        raise fail(f"{where}: 'unit_touches' must be a non-empty object")
    if not all(isinstance(v, int) and v > 0 for v in touches.values()):
        raise fail(f"{where}: every touch count must be a positive integer")
    if max(touches.values()) > changes:
        raise fail(f"{where}: a unit is touched more often than there are changes")
    sizes_raw = body.get("footprint_sizes")
    if not isinstance(sizes_raw, dict) or not sizes_raw:
        raise fail(f"{where}: 'footprint_sizes' must be a non-empty object")
    try:
        sizes = {int(k): v for k, v in sizes_raw.items()}
    except ValueError as exc:
        raise fail(f"{where}: footprint sizes must be integers") from exc
    if not all(s > 0 and isinstance(c, int) and c > 0 for s, c in sizes.items()):
        raise fail(f"{where}: footprint sizes and their counts must be positive integers")
    if sum(sizes.values()) != changes:
        raise fail(
            f"{where}: footprint_sizes covers {sum(sizes.values())} changes, "
            f"the repository states {changes}"
        )
    total_touches = sum(touches.values())
    total_footprint = sum(s * c for s, c in sizes.items())
    if total_touches != total_footprint:
        raise fail(
            f"{where}: unit_touches adds up to {total_touches} but the footprints "
            f"hold {total_footprint} units. Every change must add one touch to "
            "each unit of its footprint."
        )
    confidence = body.get("confidence")
    if not isinstance(confidence, (int, float)) or not 0.0 < confidence < 1.0:
        raise fail(f"{where}: 'confidence' must lie strictly between 0 and 1")
    points_raw = body.get("collisions")
    if not isinstance(points_raw, list):
        raise fail(f"{where}: 'collisions' must be a list (it may be empty)")
    points = []
    for pt in points_raw:
        try:
            point = CollisionPoint(
                int(pt["n"]),
                int(pt["trials"]),
                int(pt["collided"]),
                float(pt["lo"]),
                float(pt["hi"]),
            )
        except (KeyError, TypeError, ValueError) as exc:
            raise fail(f"{where}: a collision point needs n, trials, collided, lo, hi") from exc
        if point.n < 2 or point.trials <= 0 or not 0 <= point.collided <= point.trials:
            raise fail(f"{where}: impossible collision point at n={point.n}")
        if not point.lo - 1e-12 <= point.p <= point.hi + 1e-12:
            raise fail(f"{where}: interval at n={point.n} does not contain collided / trials")
        points.append(point)
    if [pt.n for pt in points] != sorted({pt.n for pt in points}):
        raise fail(f"{where}: collision points must have distinct, increasing n")
    names = tuple(touches)
    return Granularity(
        name=grain,
        units=names,
        touches=np.array([touches[u] for u in names], dtype=np.int64),
        footprint_sizes=sizes,
        confidence=float(confidence),
        collisions=tuple(points),
    )


# --------------------------------------------------------------------------
# Law against measurement
# --------------------------------------------------------------------------


def compare_with_law(grain: Granularity) -> dict[str, Any]:
    """Predict the measured collision curve from the touch counts alone.

    The touch counts give the inclusion probability ``q`` of every unit.
    Nothing is fitted. Two predictions per measured ``n``:

    * ``law``: the product formula for independent changes whose units are
      included independently, with the measured ``q``.
    * ``birthday``: ``1 - exp(-n (n - 1) k^2 / (2 m_eff))``, which needs only
      the mean footprint and the effective size.

    ``inside`` says whether the law falls in the measured interval. What a
    miss means depends on its direction. Measured above the law: concurrent
    changes are drawn to the same units beyond what hot spots explain, so
    changes are not independent. Measured below the law: the units of one
    change come in clumps (large changes, functions of one file), which
    concentrates overlaps in fewer pairs.
    """
    q = grain.inclusion
    k = grain.mean_footprint
    m_eff = grain.effective_units
    overlap = col.pair_collision_first_order(k, m_eff)
    rows = []
    for pt in grain.collisions:
        law = float(col.any_collision(q, pt.n))
        rows.append(
            {
                "n": pt.n,
                "measured": pt.p,
                "lo": pt.lo,
                "hi": pt.hi,
                "law": law,
                "birthday": float(col.any_collision_poisson(min(1.0, overlap), pt.n)),
                "inside": bool(pt.lo <= law <= pt.hi),
            }
        )
    return {
        "granularity": grain.name,
        "units": len(grain.units),
        "effective_units": m_eff,
        "changes": grain.changes,
        "mean_footprint": k,
        "expected_shared_units": overlap,
        "pair_probability": col.pair_collision(q),
        "half_collision_team": col.agents_for_collision_probability(0.5, k, m_eff),
        "confidence": grain.confidence,
        "curve": rows,
    }


def file_to_function(repo: Repository) -> dict[str, Any] | None:
    """How much function-level ownership cuts collisions in one repository.

    Needs both granularities. Function units must be entity ids
    ``path#kind:name`` so that each function can be assigned to its file.
    Returns the effective sizes, their ratio ``G``, the mean number of
    functions touched per touched file ``rho``, the first-order reduction
    ``G / rho^2`` and, where both curves were measured at ``n = 2``, the
    measured reduction.
    """
    if not all(g in repo.granularities for g in GRANULARITIES):
        return None
    files, functions = repo.granularities["file"], repo.granularities["function"]
    if not all("#" in unit for unit in functions.units):
        raise ReplayFormatError(
            f"repository {repo.repo!r}: function units must be entity ids path#kind:name"
        )
    by_file: dict[str, list[int]] = {}
    for unit, count in zip(functions.units, functions.touches, strict=True):
        by_file.setdefault(unit.split("#", 1)[0], []).append(int(count))
    induced_file_weights = [sum(counts) for counts in by_file.values()]
    induced_gain = col.refinement_gain(induced_file_weights, list(by_file.values()))
    gain = functions.effective_units / files.effective_units
    rho = functions.mean_footprint / files.mean_footprint
    out: dict[str, Any] = {
        "repo": repo.repo,
        "effective_files": files.effective_units,
        "effective_functions": functions.effective_units,
        "gain": gain,
        "gain_within_files": induced_gain,
        "functions_per_file": rho,
        "reduction_first_order": col.collision_reduction(gain, rho),
        "reduction_measured": None,
    }
    pair_file = next((pt for pt in files.collisions if pt.n == 2), None)
    pair_fn = next((pt for pt in functions.collisions if pt.n == 2), None)
    if pair_file and pair_fn and pair_fn.collided > 0:
        out["reduction_measured"] = pair_file.p / pair_fn.p
    return out


# --------------------------------------------------------------------------
# A synthetic example of the format
# --------------------------------------------------------------------------


def synthetic_example(seed: int = 20261209) -> dict[str, Any]:
    """Generate a small made-up repository in the replay input format.

    The data comes from the clustered two-level simulator, not from any real
    history. It exists so that the loader, the comparison and the figures
    can be exercised before real measurements arrive, and it is marked
    synthetic in two places.
    """
    rng = np.random.default_rng(seed)
    n_files, n_changes, files_per_change, functions_per_file = 150, 8000, 2, 2
    file_p = col.zipf_weights(n_files, 0.7)
    function_counts = rng.integers(3, 30, size=n_files)
    within = [col.zipf_weights(int(m), 0.7) for m in function_counts]
    file_fp, fn_fp = mc.sample_two_level(
        rng, file_p, within, n_changes, 1, files_per_change, functions_per_file
    )
    file_names = [f"src/module_{f:03d}.c" for f in range(n_files)]
    fn_names = [
        f"{file_names[f]}#fn:f{j:02d}" for f in range(n_files) for j in range(function_counts[f])
    ]

    def grain(fp: mc.Footprints, names: list[str], level_seed: int) -> dict[str, Any]:
        # Footprints as sets: a unit drawn twice by one change is touched once.
        pairs = np.unique(np.stack([fp.trial, fp.unit], axis=1), axis=0)
        change, unit = pairs[:, 0], pairs[:, 1]
        touch = np.bincount(unit, minlength=len(names))
        size = np.bincount(change, minlength=n_changes)
        sizes, counts = np.unique(size, return_counts=True)
        # One row per change, padded with distinct negative ids that never match.
        slot = np.arange(change.size) - np.searchsorted(change, change)
        table = -1 - np.arange(n_changes * size.max()).reshape(n_changes, size.max())
        table[change, slot] = unit
        sampler = np.random.default_rng(level_seed)
        points = []
        trials = 4000
        for n in (2, 4, 8, 16):
            # n distinct changes per trial: the n smallest of independent uniforms.
            groups = np.argpartition(sampler.random((trials, n_changes)), n, axis=1)[:, :n]
            units = np.sort(table[groups].reshape(trials, -1), axis=1)
            # Units inside one change are distinct, so a repeat is a collision.
            repeats = (units[:, 1:] == units[:, :-1]) & (units[:, 1:] >= 0)
            collided = int(repeats.any(axis=1).sum())
            lo, hi = mc.wilson_interval(collided, trials)
            points.append(
                {
                    "n": n,
                    "trials": trials,
                    "collided": collided,
                    "lo": round(lo, 6),
                    "hi": round(hi, 6),
                }
            )
        return {
            "unit_touches": {names[i]: int(touch[i]) for i in np.nonzero(touch)[0]},
            "footprint_sizes": {str(int(s)): int(c) for s, c in zip(sizes, counts, strict=True)},
            "confidence": 0.95,
            "collisions": points,
        }

    return {
        "schema": SCHEMA,
        "synthetic": True,
        "note": (
            "SYNTHETIC. Generated by a simulator to show the file format. "
            "No number in this file was measured from a real repository."
        ),
        "provenance": {
            "kind": "synthetic",
            "source": "model/dibs_model/replay.py (synthetic_example)",
            "commit": "not applicable: the generator is deterministic for a given seed",
            "date": "2026-12-09",
            "command": "uv run python -m dibs_model.replay example",
        },
        "repositories": [
            {
                "repo": "synthetic-example",
                "revision": f"seed-{seed}",
                "changes": n_changes,
                "granularities": {
                    "file": grain(file_fp, file_names, seed + 1),
                    "function": grain(fn_fp, fn_names, seed + 2),
                },
            }
        ],
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        prog="python -m dibs_model.replay",
        description="Check replay input files, or write the synthetic example.",
    )
    sub = parser.add_subparsers(dest="command", required=True)
    sub.add_parser("example", help="print the synthetic example file to standard output")
    check = sub.add_parser("check", help="validate files and print their effective sizes")
    check.add_argument("paths", nargs="+", type=Path)
    args = parser.parse_args(argv)
    if args.command == "example":
        json.dump(synthetic_example(), sys.stdout, indent=1)
        sys.stdout.write("\n")
        return 0
    status = 0
    for path in args.paths:
        try:
            replay = load_replay(path)
        except (OSError, ReplayFormatError) as exc:
            print(f"FAIL {exc}", file=sys.stderr)
            status = 1
            continue
        tag = "synthetic" if replay.synthetic else "recorded"
        for repo in replay.repositories:
            for grain in repo.granularities.values():
                print(
                    f"ok   {path.name} [{tag}] {repo.repo} {grain.name}: "
                    f"{len(grain.units)} units, effective {grain.effective_units:.1f}, "
                    f"mean footprint {grain.mean_footprint:.2f}"
                )
    return status


if __name__ == "__main__":
    raise SystemExit(main())
