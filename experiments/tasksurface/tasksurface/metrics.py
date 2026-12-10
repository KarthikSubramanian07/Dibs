"""Overlap metrics for workload footprints on a task's editable surface.

Every function here is pure and works on plain Python sets and numbers, so
the definitions can be read and tested without the rest of the pipeline.

Footprint. ``R_w`` is the set of surface functions a workload ``w`` can
reach. Agents are modelled as editing ``k`` functions drawn uniformly
without replacement from the footprint of the workload they are assigned.

Definitions (fixed in results/tasksurface/prereg.json before the run):

* Jaccard ``J(a, b) = |R_a & R_b| / |R_a | R_b|``.
* Shared share ``s(a | b) = |R_a & R_b| / |R_a|``: the part of a's
  footprint that b also reaches.
* Cosine (Ochiai) ``C(a, b) = |R_a & R_b| / sqrt(|R_a| |R_b|)``.
* Effective independent workloads, three definitions:
  - ``n_eff_jaccard = W / (1 + (W - 1) * mean_J)`` over the W (W - 1) / 2
    pairs (the design-effect form; 1 when all footprints are equal, W when
    they are disjoint). Primary.
  - ``n_eff_spectral = W^2 / sum_ij C(i, j)^2`` with ``C(i, i) = 1``: the
    participation ratio of the overlap matrix.
  - ``n_eff_union = |union R_w| / mean_w |R_w|``: how many average
    footprints the union holds.
* Pair collision ``q(a, b)``: probability that two agents, one editing ``k``
  functions of ``R_a`` and one editing ``k`` of ``R_b``, edit a common
  function. Exact (hypergeometric), not an approximation.
* ``q_diff``: mean of ``q(a, b)`` over unordered pairs of distinct workloads.
* ``q_team``: mean of ``q(u, v)`` over ordered pairs with u and v drawn
  independently and uniformly from the W workloads (agents assigned at
  random; includes two agents on one workload).
* Headcount: the largest team ``N`` with
  ``1 - (1 - q)^(N (N - 1) / 2) <= 0.5``, the closed form of
  ``model/dibs_model/capacity.py`` (``capacity``), so the two are
  comparable.
"""

from __future__ import annotations

import itertools
import math
from collections.abc import Mapping, Sequence


# --------------------------------------------------------------------------
# Closed form shared with model/dibs_model/capacity.py
# --------------------------------------------------------------------------


def tolerated_pairs(q: float, theta: float) -> float:
    """``M = ln(1 - theta) / ln(1 - q)``: pairs tolerated at level theta."""
    if not 0.0 < theta < 1.0:
        raise ValueError("theta must be strictly between 0 and 1")
    if q <= 0.0:
        return math.inf
    if q >= 1.0:
        return 0.0
    return math.log1p(-theta) / math.log1p(-q)


def capacity(q: float, theta: float = 0.5) -> int | None:
    """Largest N with ``1 - (1 - q)^(N (N - 1) / 2) <= theta``; None if unbounded.

    Same closed form and same rounding as ``dibs_model.capacity.capacity``
    (a test checks the two agree).
    """
    m = tolerated_pairs(q, theta)
    if math.isinf(m):
        return None
    n = int(math.floor((1.0 + math.sqrt(1.0 + 8.0 * m)) / 2.0))
    # Guard the floor against floating error at exact boundaries.
    while n >= 2 and any_collision(q, n) > theta + 1e-12:
        n -= 1
    while any_collision(q, n + 1) <= theta + 1e-12:
        n += 1
    return max(n, 1)


def any_collision(q: float, n: int) -> float:
    if n < 2 or q <= 0.0:
        return 0.0
    if q >= 1.0:
        return 1.0
    return -math.expm1((n * (n - 1) // 2) * math.log1p(-q))


# --------------------------------------------------------------------------
# Set overlap
# --------------------------------------------------------------------------


def jaccard(a: set, b: set) -> float:
    u = len(a | b)
    return len(a & b) / u if u else 1.0


def shared_share(a: set, b: set) -> float:
    """Share of ``a`` that ``b`` also reaches."""
    return len(a & b) / len(a) if a else 0.0


def cosine(a: set, b: set) -> float:
    if not a or not b:
        return 0.0
    return len(a & b) / math.sqrt(len(a) * len(b))


def matrix(footprints: Mapping[str, set], fn) -> list[list[float]]:
    names = list(footprints)
    return [[fn(footprints[x], footprints[y]) for y in names] for x in names]


def mean_offdiag(footprints: Mapping[str, set], fn) -> float:
    names = list(footprints)
    vals = [fn(footprints[x], footprints[y]) for x, y in itertools.combinations(names, 2)]
    return sum(vals) / len(vals) if vals else float("nan")


def n_eff_jaccard(footprints: Mapping[str, set]) -> float:
    w = len(footprints)
    if w < 2:
        return float(w)
    return w / (1.0 + (w - 1) * mean_offdiag(footprints, jaccard))


def n_eff_spectral(footprints: Mapping[str, set]) -> float:
    w = len(footprints)
    if w == 0:
        return 0.0
    c = matrix(footprints, cosine)
    for i in range(w):
        c[i][i] = 1.0
    s2 = sum(v * v for row in c for v in row)
    return w * w / s2


def n_eff_union(footprints: Mapping[str, set]) -> float:
    sizes = [len(s) for s in footprints.values()]
    if not sizes or sum(sizes) == 0:
        return 0.0
    union = set().union(*footprints.values())
    return len(union) / (sum(sizes) / len(sizes))


# --------------------------------------------------------------------------
# Pair collision probability
# --------------------------------------------------------------------------


def _comb(n: int, r: int) -> int:
    return math.comb(n, r) if 0 <= r <= n else 0


def q_pair(na: int, nb: int, shared: int, k: int) -> float:
    """P(two edit sets intersect).

    Agent A edits ``ka = min(k, na)`` functions uniformly from a footprint of
    size ``na``; agent B edits ``kb = min(k, nb)`` from a footprint of size
    ``nb``; the footprints share ``shared`` functions. Exact: condition on
    ``x``, the number of A's edits inside the shared part (hypergeometric);
    B must then avoid those ``x`` functions.
    """
    if shared < 0 or shared > min(na, nb):
        raise ValueError("shared must lie between 0 and min(na, nb)")
    if na == 0 or nb == 0 or shared == 0 or k <= 0:
        return 0.0
    ka, kb = min(k, na), min(k, nb)
    total_a = _comb(na, ka)
    total_b = _comb(nb, kb)
    p_none = 0.0
    for x in range(0, min(ka, shared) + 1):
        pa = _comb(shared, x) * _comb(na - shared, ka - x) / total_a
        if pa == 0.0:
            continue
        p_none += pa * _comb(nb - x, kb) / total_b
    return max(0.0, min(1.0, 1.0 - p_none))


def q_matrix(footprints: Mapping[str, set], k: int) -> list[list[float]]:
    names = list(footprints)
    out = []
    for x in names:
        row = []
        for y in names:
            a, b = footprints[x], footprints[y]
            row.append(q_pair(len(a), len(b), len(a & b), k))
        out.append(row)
    return out


def q_diff(footprints: Mapping[str, set], k: int) -> float:
    qm = q_matrix(footprints, k)
    w = len(qm)
    vals = [qm[i][j] for i in range(w) for j in range(i + 1, w)]
    return sum(vals) / len(vals) if vals else float("nan")


def q_team(footprints: Mapping[str, set], k: int) -> float:
    qm = q_matrix(footprints, k)
    w = len(qm)
    return sum(sum(row) for row in qm) / (w * w) if w else float("nan")


# --------------------------------------------------------------------------
# Rank comparison
# --------------------------------------------------------------------------


def ranks(values: Sequence[float], descending: bool = True) -> list[float]:
    """Average ranks (1 = first). Ties share the mean rank."""
    order = sorted(range(len(values)), key=lambda i: values[i], reverse=descending)
    r = [0.0] * len(values)
    i = 0
    while i < len(order):
        j = i
        while j + 1 < len(order) and values[order[j + 1]] == values[order[i]]:
            j += 1
        avg = (i + j) / 2.0 + 1.0
        for t in range(i, j + 1):
            r[order[t]] = avg
        i = j + 1
    return r


def spearman(x: Sequence[float], y: Sequence[float]) -> float:
    rx, ry = ranks(x), ranks(y)
    n = len(x)
    mx, my = sum(rx) / n, sum(ry) / n
    num = sum((a - mx) * (b - my) for a, b in zip(rx, ry))
    den = math.sqrt(sum((a - mx) ** 2 for a in rx) * sum((b - my) ** 2 for b in ry))
    return num / den if den else float("nan")


def kendall_tau(x: Sequence[float], y: Sequence[float]) -> float:
    n = len(x)
    s = 0
    pairs = 0
    for i, j in itertools.combinations(range(n), 2):
        a = (x[i] > x[j]) - (x[i] < x[j])
        b = (y[i] > y[j]) - (y[i] < y[j])
        s += a * b
        pairs += 1
    return s / pairs if pairs else float("nan")


def order_of(values: Mapping[str, float]) -> list[str]:
    """Names sorted from largest to smallest value (ties keep input order)."""
    return [k for k, _ in sorted(values.items(), key=lambda kv: -kv[1])]
