"""Seeded Monte Carlo simulation of colliding footprints.

The simulator draws footprints directly from the definition of the model
(independent draws per agent from the unit distribution) and counts
collisions. It shares no formulas with :mod:`dibs_model.collisions`, so
agreement between the two is a real check of the algebra.

All randomness comes from a ``numpy.random.Generator`` that the caller seeds.
"""

from __future__ import annotations

import math
from collections.abc import Sequence
from dataclasses import dataclass

import numpy as np
from numpy.typing import ArrayLike, NDArray
from scipy import sparse

from .collisions import normalize

Ints = NDArray[np.int64]


@dataclass(frozen=True)
class Estimate:
    """A Monte Carlo estimate with a confidence interval."""

    value: float
    low: float
    high: float
    trials: int

    def contains(self, x: float) -> bool:
        return self.low <= x <= self.high


@dataclass(frozen=True)
class Footprints:
    """Simulated footprints of ``agents`` agents in each of ``trials`` trials.

    Stored as one entry per draw: draw ``i`` was made in trial ``trial[i]``
    by agent ``agent[i]`` and hit unit ``unit[i]``. The flat form handles
    footprints of any mix of sizes without padding.
    """

    trials: int
    agents: int
    trial: Ints
    agent: Ints
    unit: Ints


@dataclass(frozen=True)
class CollisionStats:
    """Collision statistics of one simulated configuration (one team size)."""

    agents: int
    any_collision: Estimate
    """Probability that at least one pair of agents shares a unit."""
    colliding_pairs: Estimate
    """Mean number of pairs that share a unit."""
    conflicted_fraction: Estimate
    """Probability that a given agent shares a unit with some other agent."""
    lost_first_wins: Estimate
    """Mean number of changes rejected when changes land in random order and a
    change lands only if it shares no unit with a change that already landed."""


def wilson_interval(successes: int, trials: int, z: float = 1.96) -> tuple[float, float]:
    """Wilson score interval for a binomial proportion.

    Unlike the plain normal interval it stays inside [0, 1] and keeps its
    coverage when the proportion is near 0 or 1, which is where collision
    probabilities for small and large teams sit.
    """
    if trials <= 0:
        raise ValueError("trials must be positive")
    phat = successes / trials
    denom = 1.0 + z * z / trials
    centre = (phat + z * z / (2 * trials)) / denom
    half = z * math.sqrt(phat * (1 - phat) / trials + z * z / (4 * trials * trials)) / denom
    return max(0.0, centre - half), min(1.0, centre + half)


def sample_footprints(rng: np.random.Generator, p: ArrayLike, counts: ArrayLike) -> Footprints:
    """Draw footprints: agent ``a`` of trial ``t`` makes ``counts[t, a]`` independent draws."""
    sizes = np.asarray(counts, dtype=np.int64)
    if sizes.ndim != 2 or np.any(sizes < 0):
        raise ValueError("counts must be a (trials, agents) array of non-negative integers")
    trials, agents = sizes.shape
    flat = sizes.ravel()
    owner = np.repeat(np.arange(flat.size), flat)
    return Footprints(
        trials=trials,
        agents=agents,
        trial=owner // agents,
        agent=owner % agents,
        unit=_draw(rng, _cdf(p), int(flat.sum())),
    )


def draw_counts(
    rng: np.random.Generator, trials: int, agents: int, k: float, sizes: str | ArrayLike
) -> Ints:
    """Footprint sizes for every agent of every trial.

    ``sizes="fixed"``: exactly ``k`` draws. ``sizes="poisson"``: Poisson with
    mean ``k``. An array: sizes are resampled from it with replacement (for
    measured footprint sizes) and ``k`` is ignored.
    """
    if isinstance(sizes, str):
        if sizes == "fixed":
            if int(k) != k or k < 1:
                raise ValueError("fixed sizes need a positive integer k")
            return np.full((trials, agents), int(k), dtype=np.int64)
        if sizes == "poisson":
            return rng.poisson(k, size=(trials, agents)).astype(np.int64)
        raise ValueError("sizes must be 'fixed', 'poisson' or an array of sizes")
    pool = np.asarray(sizes, dtype=np.int64)
    return rng.choice(pool, size=(trials, agents))


def sample_two_level(
    rng: np.random.Generator,
    file_p: ArrayLike,
    within: Sequence[ArrayLike],
    trials: int,
    agents: int,
    files_per_change: int,
    functions_per_file: int,
) -> tuple[Footprints, Footprints]:
    """Draw clustered footprints: files first, then functions inside each file.

    Every agent draws ``files_per_change`` files from ``file_p`` and, for
    each drawn file, ``functions_per_file`` functions from that file's own
    distribution. Returns the same changes seen at file granularity and at
    function granularity. Function ids are global: the functions of file
    ``f`` occupy a contiguous block.

    This is how real changes look (the functions of one change cluster in a
    few files) and it is deliberately not the flat model of
    :func:`sample_footprints`, so it tests whether the flat law survives
    clustering.
    """
    files = normalize(file_p)
    if len(within) != files.size:
        raise ValueError("need one within-file distribution per file")
    # One sorted array for all files: entry j of file f holds f + cdf_f[j].
    # Looking up f + u with u uniform in [0, 1) then lands in the block of
    # file f at the function that the conditional distribution selects.
    ladder = np.concatenate([f + _cdf(w) for f, w in enumerate(within)])
    file_level = sample_footprints(
        rng, files, np.full((trials, agents), files_per_change, dtype=np.int64)
    )
    parent = np.repeat(np.arange(file_level.unit.size), functions_per_file)
    u = rng.random(parent.size)
    function_level = Footprints(
        trials=trials,
        agents=agents,
        trial=file_level.trial[parent],
        agent=file_level.agent[parent],
        unit=np.searchsorted(ladder, file_level.unit[parent] + u, side="right").astype(np.int64),
    )
    return file_level, function_level


def pair_matrix(fp: Footprints) -> NDArray[np.bool_]:
    """Which pairs of agents share a unit. Shape ``(trials, agents, agents)``.

    The diagonal is False. The footprints of all trials form one sparse
    incidence matrix ``A`` with a row per (trial, agent) and a column per
    (trial, unit) that occurs. Two agents of a trial share a unit exactly
    when the matching entry of ``A A^T`` is non-zero, so one sparse product
    finds every colliding pair at a cost proportional to the collisions.
    """
    out = np.zeros((fp.trials, fp.agents, fp.agents), dtype=np.bool_)
    if fp.unit.size == 0:
        return out
    key = fp.trial * (int(fp.unit.max()) + 1) + fp.unit
    _, col = np.unique(key, return_inverse=True)
    incidence = sparse.csr_array(
        (np.ones(col.size, dtype=np.int32), (fp.trial * fp.agents + fp.agent, col)),
        shape=(fp.trials * fp.agents, int(col.max()) + 1),
    )
    shared = (incidence @ incidence.T).tocoo()
    row, other = shared.coords
    off_diagonal = row != other
    row, other = row[off_diagonal], other[off_diagonal]
    out[row // fp.agents, row % fp.agents, other % fp.agents] = True
    return out


def first_wins_losses(pairs: NDArray[np.bool_]) -> Ints:
    """Changes rejected per trial under first-lands-wins.

    Agents land in index order, which is a uniformly random order because
    agents are exchangeable. A change lands if it shares no unit with any
    change that has already landed. Otherwise it is rejected and counts as
    lost work.
    """
    trials, agents, _ = pairs.shape
    landed = np.zeros((trials, agents), dtype=np.bool_)
    for a in range(agents):
        blocked = (pairs[:, a, :a] & landed[:, :a]).any(axis=1)
        landed[:, a] = ~blocked
    return agents - landed.sum(axis=1)


def collision_stats(fp: Footprints, z: float = 1.96) -> CollisionStats:
    """Estimate every collision statistic from simulated footprints."""
    pairs = pair_matrix(fp)
    per_trial_pairs = pairs.sum(axis=(1, 2)) // 2
    lost = first_wins_losses(pairs)
    any_hits = int((per_trial_pairs > 0).sum())
    # Agent 0 is a fixed, typical agent: exchangeability makes it unbiased
    # and keeps the trials independent, which the Wilson interval needs.
    first_hits = int(pairs[:, 0, :].any(axis=1).sum())
    return CollisionStats(
        agents=fp.agents,
        any_collision=_proportion(any_hits, fp.trials, z),
        colliding_pairs=_mean_estimate(per_trial_pairs, z),
        conflicted_fraction=_proportion(first_hits, fp.trials, z),
        lost_first_wins=_mean_estimate(lost, z),
    )


def simulate(
    seed: int,
    p: ArrayLike,
    agents: int,
    k: float,
    *,
    trials: int = 20_000,
    sizes: str | ArrayLike = "fixed",
    z: float = 1.96,
) -> CollisionStats:
    """Simulate one configuration and return its collision statistics.

    The seed fully determines the result.
    """
    rng = np.random.default_rng(seed)
    counts = draw_counts(rng, trials, agents, k, sizes)
    return collision_stats(sample_footprints(rng, p, counts), z=z)


def _cdf(weights: ArrayLike) -> NDArray[np.float64]:
    cdf = np.cumsum(normalize(weights))
    cdf[-1] = 1.0
    return cdf


def _draw(rng: np.random.Generator, cdf: NDArray[np.float64], size: int) -> Ints:
    """Independent draws from the distribution with cumulative sums ``cdf``."""
    return np.searchsorted(cdf, rng.random(size), side="right").astype(np.int64)


def _proportion(successes: int, trials: int, z: float) -> Estimate:
    return Estimate(successes / trials, *wilson_interval(successes, trials, z), trials)


def _mean_estimate(values: Ints, z: float) -> Estimate:
    trials = values.size
    mean = float(values.mean())
    half = z * float(values.std(ddof=1)) / math.sqrt(trials) if trials > 1 else math.inf
    return Estimate(mean, mean - half, mean + half, trials)
