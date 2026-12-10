"""Collision probabilities for agents that touch random code units.

Setting. A codebase is a list of units (files, or functions). A change touches
unit ``i`` with probability weight ``p[i]``, where ``p`` sums to one and is
usually far from uniform: a few hot units take most of the traffic. ``n``
agents work at the same time. Each makes ``k`` draws from ``p``,
independently of the others. Two agents collide when their footprints share a
unit.

Two versions of "k draws" are covered, and they bracket each other:

* fixed size: every agent makes exactly ``k`` independent draws;
* Poisson size: the number of draws is Poisson with mean ``k``. Then the
  inclusion of each unit is independent of every other unit, with probability
  ``q[i] = 1 - exp(-k p[i])``, and every quantity below has a product form.

Everything in this module is a formula or an exact finite computation. The
Monte Carlo counterpart lives in :mod:`dibs_model.montecarlo` and the two are
compared in the tests. The derivations are in ``docs/MODEL.md``, Part 1.
"""

from __future__ import annotations

import itertools
import math
from collections.abc import Sequence

import numpy as np
from numpy.typing import ArrayLike, NDArray

Array = NDArray[np.float64]


# --------------------------------------------------------------------------
# Unit distributions
# --------------------------------------------------------------------------


def normalize(weights: ArrayLike) -> Array:
    """Turn non-negative weights (for example touch counts) into probabilities."""
    w = np.asarray(weights, dtype=np.float64)
    if w.ndim != 1 or w.size == 0:
        raise ValueError("weights must be a non-empty one-dimensional array")
    if np.any(w < 0) or not np.all(np.isfinite(w)):
        raise ValueError("weights must be finite and non-negative")
    total = w.sum()
    if total <= 0:
        raise ValueError("weights must not all be zero")
    return w / total


def zipf_weights(units: int, exponent: float) -> Array:
    """Hot-spot distribution ``p[i]`` proportional to ``(i + 1) ** -exponent``.

    ``exponent = 0`` is the uniform codebase. Larger exponents concentrate
    changes on fewer units. Used for examples and tests, never as data.
    """
    if units < 1:
        raise ValueError("units must be at least 1")
    ranks = np.arange(1, units + 1, dtype=np.float64)
    return normalize(ranks**-exponent)


def effective_units(p: ArrayLike) -> float:
    """Effective number of units ``1 / sum(p ** 2)``, the inverse participation ratio.

    It is the size of the uniform codebase that has the same chance that two
    single draws coincide. It equals the number of units when ``p`` is
    uniform and drops toward one as changes concentrate. It is the only
    property of ``p`` that the first-order collision law depends on.
    """
    probs = normalize(p)
    return float(1.0 / np.sum(probs**2))


def inclusion_probability(p: ArrayLike, k: float, *, sizes: str = "poisson") -> Array:
    """Probability that one agent's footprint contains each unit.

    ``sizes="poisson"``: ``1 - exp(-k p)``. Exact for a Poisson number of
    draws, and then inclusions are independent across units.
    ``sizes="fixed"``: ``1 - (1 - p) ** k``. Exact marginal for exactly ``k``
    draws. Inclusions are then weakly negatively dependent, so product
    formulas fed with these values are approximations.
    """
    probs = normalize(p)
    if k < 0:
        raise ValueError("k must be non-negative")
    if sizes == "poisson":
        return -np.expm1(-k * probs)
    if sizes == "fixed":
        return -np.expm1(k * np.log1p(-np.minimum(probs, 1.0 - 1e-16)))
    raise ValueError("sizes must be 'poisson' or 'fixed'")


# --------------------------------------------------------------------------
# Two agents
# --------------------------------------------------------------------------


def pair_collision(q: ArrayLike) -> float:
    """Exact probability that two agents share a unit, for independent inclusions.

    Both agents include unit ``i`` with probability ``q[i] ** 2`` and units
    are independent, so the probability of no shared unit is the product of
    ``1 - q[i] ** 2``.
    """
    qq = _probabilities(q)
    return float(-np.expm1(np.sum(np.log1p(-(qq**2)))))


def pair_collision_first_order(k: float, m_eff: float) -> float:
    """Birthday approximation of the pair collision probability, ``k ** 2 / m_eff``.

    It is the expected number of coinciding draw pairs between two agents,
    and therefore an upper bound for the fixed-size model (union bound).
    """
    return k * k / m_eff


def pair_collision_bounds_fixed(p: ArrayLike, k: int) -> tuple[float, float]:
    """Bonferroni bounds on the pair collision probability for exactly ``k`` draws.

    Let ``W`` count the pairs (draw of agent a, draw of agent b) that land on
    the same unit. Then ``E[W] - E[W (W - 1) / 2] <= P(W >= 1) <= E[W]`` with

        E[W]             = k^2 S2
        E[W (W - 1) / 2] = k^2 (k - 1) S3 + k^2 (k - 1)^2 S2^2 / 2

    where ``S2 = sum(p^2)`` and ``S3 = sum(p^3)``. The gap between the bounds
    is the exact error budget of the first-order law.
    """
    probs = normalize(p)
    s2 = float(np.sum(probs**2))
    s3 = float(np.sum(probs**3))
    mean = k * k * s2
    pairs = k * k * (k - 1) * s3 + k * k * (k - 1) ** 2 * s2 * s2 / 2.0
    return max(0.0, mean - pairs), min(1.0, mean)


def triple_collision(q: ArrayLike) -> float:
    """Probability that agent a collides with b and also with c (independent inclusions).

    Needed by the Chen-Stein bound. Conditioning on the footprint of ``a``:

        P = 1 - 2 prod(1 - q^2) + prod(1 - q (1 - (1 - q)^2)).
    """
    qq = _probabilities(q)
    no_pair = np.exp(np.sum(np.log1p(-(qq**2))))
    no_either = np.exp(np.sum(np.log1p(-qq * (1.0 - (1.0 - qq) ** 2))))
    return float(max(0.0, 1.0 - 2.0 * no_pair + no_either))


# --------------------------------------------------------------------------
# n agents
# --------------------------------------------------------------------------


def any_collision(q: ArrayLike, n: ArrayLike) -> Array:
    """Exact probability that at least one pair among ``n`` agents collides.

    Independent inclusions. The number of agents touching unit ``i`` is
    binomial ``(n, q[i])`` and independent across units. No pair collides
    exactly when every unit is touched by at most one agent, so

        P(no collision) = prod_i [(1 - q_i)^n + n q_i (1 - q_i)^(n - 1)].

    ``n`` may be an array. The result has the shape of ``n``.
    """
    qq = _probabilities(q)
    agents = np.asarray(n, dtype=np.float64)
    nn = np.atleast_1d(agents)[:, None]
    log_clear = (nn - 1.0) * np.log1p(-qq)[None, :] + np.log1p((nn - 1.0) * qq[None, :])
    out = -np.expm1(np.sum(log_clear, axis=1))
    out = np.where(np.atleast_1d(agents) < 2, 0.0, out)
    return out.reshape(agents.shape)


def expected_colliding_pairs(pair_probability: float, n: ArrayLike) -> Array:
    """Expected number of colliding pairs among ``n`` agents, ``n (n - 1) / 2 * c``.

    Exact by linearity of expectation whenever the agents are exchangeable.
    No independence between pairs is needed.
    """
    agents = np.asarray(n, dtype=np.float64)
    return agents * (agents - 1.0) / 2.0 * pair_probability


def conflicted_fraction(q: ArrayLike, n: ArrayLike) -> Array:
    """Exact probability that a given agent collides with at least one of the others.

    Independent inclusions. For the given agent, unit ``i`` causes a
    collision when the agent includes it and at least one of the other
    ``n - 1`` agents does too.
    """
    qq = _probabilities(q)
    agents = np.asarray(n, dtype=np.float64)
    nn = np.atleast_1d(agents)[:, None]
    others = -np.expm1((nn - 1.0) * np.log1p(-qq)[None, :])
    out = -np.expm1(np.sum(np.log1p(-qq[None, :] * others), axis=1))
    return out.reshape(agents.shape)


def any_collision_poisson(pair_probability: float, n: ArrayLike) -> Array:
    """Poisson approximation ``1 - exp(-n (n - 1) / 2 * c)``.

    Treats the colliding pairs as rare, nearly independent events. With the
    first-order pair probability this is the birthday formula
    ``1 - exp(-n (n - 1) k^2 / (2 m_eff))``.
    """
    return -np.expm1(-expected_colliding_pairs(pair_probability, n))


def any_collision_second_order(q: ArrayLike, n: ArrayLike) -> Array:
    """Poisson approximation with the clumping correction.

    Expanding the exact product formula in powers of ``q``:

        log P(no collision) = -C(n, 2) sum(q^2) + 2 C(n, 3) sum(q^3) + O(n^4 sum(q^4)).

    The second term corrects for hot units: three agents on one unit are
    three colliding pairs but a single event. The expansion is only useful
    while the correction is small. Where it exceeds half of the leading term
    the result is ``nan`` instead of a wrong number.
    """
    qq = _probabilities(q)
    agents = np.asarray(n, dtype=np.float64)
    s2 = float(np.sum(qq**2))
    s3 = float(np.sum(qq**3))
    pairs = agents * (agents - 1.0) / 2.0
    triples = agents * (agents - 1.0) * (agents - 2.0) / 6.0
    leading = pairs * s2
    correction = 2.0 * triples * s3
    valid = correction <= 0.5 * leading
    out = -np.expm1(np.where(valid, -leading + correction, 0.0))
    return np.where(valid, out, np.nan)


def poisson_error_bound(q: ArrayLike, n: int) -> float:
    """Chen-Stein bound on ``|P(no collision) - exp(-lambda)|`` for independent inclusions.

    The pair indicators are dissociated: the indicator of pair (a, b) is
    independent of all indicators of pairs that share no agent with it.
    Arratia, Goldstein and Gordon (1989, Theorem 1) then give

        |P(W = 0) - exp(-lambda)| <= (b1 + b2) (1 - exp(-lambda)) / lambda

    with ``lambda = C(n, 2) c2``, ``b1 = C(n, 2) (2n - 3) c2^2`` and
    ``b2 = C(n, 2) 2 (n - 2) c3``, where ``c2`` is the pair collision
    probability and ``c3`` the probability that one agent collides with two
    given others.
    """
    if n < 2:
        return 0.0
    c2 = pair_collision(q)
    c3 = triple_collision(q)
    pairs = n * (n - 1) / 2.0
    lam = pairs * c2
    if lam == 0.0:
        return 0.0
    b1 = pairs * (2 * n - 3) * c2 * c2
    b2 = pairs * 2 * (n - 2) * c3
    return float(min(1.0, (b1 + b2) * (-math.expm1(-lam)) / lam))


def agents_for_collision_probability(target: float, k: float, m_eff: float) -> float:
    """Team size at which the birthday formula reaches a collision probability.

    Solves ``1 - exp(-n (n - 1) k^2 / (2 m_eff)) = target`` for real ``n``.
    For ``target = 1/2`` this is about ``0.5 + 1.18 sqrt(m_eff) / k``: the
    team size that a codebase tolerates grows with the square root of its
    effective size.
    """
    if not 0.0 < target < 1.0:
        raise ValueError("target must be strictly between 0 and 1")
    rhs = -2.0 * math.log1p(-target) * m_eff / (k * k)
    return 0.5 + math.sqrt(0.25 + rhs)


def any_collision_fixed(p: ArrayLike, k: int, n: int) -> float:
    """Exact probability of a collision when each of ``n`` agents makes exactly ``k`` draws.

    There is no product formula here because the draws of one agent are tied
    together by the fixed total. The probability of no collision is the
    coefficient extraction

        (k!)^n [x_1^k ... x_n^k] prod_i (1 + sum_a (exp(p_i x_a) - 1)),

    one factor per unit: the unit is either unused or used, any number of
    times, by a single agent. The product is symmetric in the agents, so it
    is enough to track how many agents have spent how many draws. That is a
    dynamic program over the compositions of ``n`` into ``k + 1`` parts, with
    ``C(n + k, k)`` states, processed once per unit.

    For ``k = 1`` this is the classical birthday problem with unequal
    probabilities, ``1 - n! e_n(p)``, with ``e_n`` the elementary symmetric
    polynomial.
    """
    probs = normalize(p)
    if k < 1 or n < 1:
        raise ValueError("k and n must be at least 1")
    if n == 1:
        return 0.0

    # A state is (c_0, ..., c_k): c_v agents have spent v of their k draws.
    states = _compositions(n, k + 1)
    index = {s: i for i, s in enumerate(states)}

    # Transition (v, j): a unit takes j draws from an agent that had spent
    # v - j, moving it to level v. Seen from the target state, the source has
    # one agent fewer at level v and one more at level v - j.
    moves: list[tuple[NDArray[np.intp], Array, int]] = []
    for v in range(1, k + 1):
        for j in range(1, v + 1):
            src = np.zeros(len(states), dtype=np.intp)
            weight = np.zeros(len(states), dtype=np.float64)
            for i, s in enumerate(states):
                if s[v] == 0:
                    continue
                source = list(s)
                source[v] -= 1
                source[v - j] += 1
                src[i] = index[tuple(source)]
                weight[i] = s[v] * math.comb(v, j)
            moves.append((src, weight, j))

    d = np.zeros(len(states), dtype=np.float64)
    d[index[(n,) + (0,) * k]] = 1.0
    for prob in probs:
        new = d.copy()
        for src, weight, j in moves:
            new += (prob**j) * weight * d[src]
        d = new
    no_collision = d[index[(0,) * k + (n,)]]
    return float(min(1.0, max(0.0, 1.0 - no_collision)))


# --------------------------------------------------------------------------
# From files to functions
# --------------------------------------------------------------------------


def function_probabilities(file_p: ArrayLike, within: Sequence[ArrayLike]) -> Array:
    """Flat function-level distribution ``p[f, j] = P[f] * r[j | f]``."""
    files = normalize(file_p)
    if len(within) != files.size:
        raise ValueError("need one within-file distribution per file")
    return np.concatenate([files[f] * normalize(within[f]) for f in range(files.size)])


def refinement_gain(file_p: ArrayLike, within: Sequence[ArrayLike]) -> float:
    """Ratio ``G`` of the effective sizes at function and at file granularity.

    Splitting file ``f`` into functions with conditional probabilities
    ``r[. | f]`` gives ``sum_j p[f, j]^2 = P_f^2 / m_f``, where
    ``m_f = 1 / sum_j r[j | f]^2`` is the effective number of functions in
    the file. Therefore

        G = M_eff(function) / M_eff(file) = sum_f P_f^2 / sum_f (P_f^2 / m_f),

    the harmonic mean of the within-file effective sizes, weighted by
    ``P_f^2``. Hot files dominate: a large cold file does not help.
    """
    files = normalize(file_p)
    if len(within) != files.size:
        raise ValueError("need one within-file distribution per file")
    inv_m = np.array([np.sum(normalize(w) ** 2) for w in within])
    weights = files**2
    return float(weights.sum() / np.sum(weights * inv_m))


def collision_reduction(gain: float, functions_per_file: float) -> float:
    """First-order factor by which function-level ownership cuts pair collisions.

    A change that touches ``k`` files touches ``rho * k`` functions, where
    ``rho`` is the mean number of functions touched per touched file. With
    the first-order law ``c = k^2 / m_eff`` at both granularities,

        c_file / c_function = G / rho^2.

    Finer ownership helps only when the effective number of functions per hot
    file grows faster than the square of the functions touched per file.
    """
    if functions_per_file <= 0:
        raise ValueError("functions_per_file must be positive")
    return gain / functions_per_file**2


def shared_file_collision(within_file: ArrayLike, functions_per_file: int) -> float:
    """Probability that two changes to the same file share a function.

    Each change draws ``functions_per_file`` functions from the file's own
    distribution. Exact, by the fixed-size recursion with two agents.
    """
    return any_collision_fixed(within_file, functions_per_file, 2)


def two_level_reduction(
    file_p: ArrayLike, within: Sequence[ArrayLike], functions_per_file: int
) -> float:
    """Factor by which function-level ownership cuts pair collisions, beyond first order.

    Two changes collide at file granularity when they visit the same file.
    At function granularity they must also share a function inside it, which
    happens with probability ``c_f`` (:func:`shared_file_collision`). To
    first order in the chance of meeting in a file,

        c_file / c_function = sum_f P_f^2 / sum_f (P_f^2 c_f) = 1 / <c_f>,

    one over the mean chance that two visitors of a file want the same
    function, weighted by ``P_f^2``. Since ``c_f <= rho^2 / m_f`` (union
    bound), this is at least ``G / rho^2``: the first-order factor of
    :func:`collision_reduction` understates the benefit when hot files have
    few functions.
    """
    files = normalize(file_p)
    if len(within) != files.size:
        raise ValueError("need one within-file distribution per file")
    shared = np.array([shared_file_collision(w, functions_per_file) for w in within])
    weights = files**2
    return float(weights.sum() / np.sum(weights * shared))


# --------------------------------------------------------------------------
# Helpers
# --------------------------------------------------------------------------


def _probabilities(q: ArrayLike) -> Array:
    qq = np.asarray(q, dtype=np.float64)
    if qq.ndim != 1:
        raise ValueError("q must be one-dimensional")
    if np.any(qq < 0.0) or np.any(qq > 1.0):
        raise ValueError("q must lie in [0, 1]")
    return np.minimum(qq, 1.0 - 1e-16)


def _compositions(total: int, parts: int) -> list[tuple[int, ...]]:
    """All tuples of ``parts`` non-negative integers that sum to ``total``."""
    if parts == 1:
        return [(total,)]
    out: list[tuple[int, ...]] = []
    for bars in itertools.combinations(range(total + parts - 1), parts - 1):
        prev = -1
        comp = []
        for b in bars:
            comp.append(b - prev - 1)
            prev = b
        comp.append(total + parts - 2 - prev)
        out.append(tuple(comp))
    return out
