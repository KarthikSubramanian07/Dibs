"""Fitting the speedup law to a handful of published points, with honest intervals.

Three points and three parameters make a fit nearly exact, so the fit itself
proves nothing. This module therefore answers a different question: which
parameter values, and which predictions, are consistent with what was
published? It does so in three ways.

1. The rounding-consistent set. A printed "17x" means a value between 16.5
   and 17.5. The set of all curves that round to the printed numbers is a
   polytope in a suitable parametrization, so its extent is computed exactly
   by linear programming. No noise model is needed.
2. Profile likelihood for ``kappa`` under a Gaussian error model.
3. Monte Carlo propagation: resample the published values within their
   rounding interval, optionally with extra multiplicative noise, and refit.

The parametrization that makes all of this linear: with ``z = n / S(n)``,

    z = a + b n + c n (n - 1),    a, b, c >= 0,
    single = 1 / (a + b),  sigma = b / (a + b),  kappa = c / (a + b).

``a >= 0`` is the same as ``sigma <= 1``. Least squares on ``z`` with weights
``1 / (z eps)`` equals least squares on ``log S`` with relative errors
``eps`` to first order, and the sign constraints make it a non-negative
least squares problem with a unique, fast solution.
"""

from __future__ import annotations

import json
import math
from collections.abc import Callable
from dataclasses import dataclass
from pathlib import Path

import numpy as np
from numpy.typing import ArrayLike, NDArray
from scipy.optimize import linprog, nnls

from .speedup import Usl

Array = NDArray[np.float64]

DATA_DIR = Path(__file__).resolve().parent.parent / "data"
PUBLISHED_PATH = DATA_DIR / "published_points.json"

CHI2_95_1DOF = 3.841458820694124
"""95th percentile of chi-squared with one degree of freedom."""


# --------------------------------------------------------------------------
# Published data
# --------------------------------------------------------------------------


@dataclass(frozen=True)
class Series:
    """One published speedup series: a configuration measured at several team sizes."""

    id: str
    label: str
    agents: tuple[int, ...]
    speedup: tuple[float, ...]
    half_width: float
    """Half-width of the rounding interval of each printed value."""
    quote: str
    source: dict[str, str]
    quantity: str
    context: str


def load_published(path: Path = PUBLISHED_PATH) -> tuple[list[Series], list[str]]:
    """Read the published points and the caveats that travel with them."""
    raw = json.loads(Path(path).read_text(encoding="utf-8"))
    series = [
        Series(
            id=s["id"],
            label=s["label"],
            agents=tuple(int(pt["agents"]) for pt in s["points"]),
            speedup=tuple(float(pt["speedup"]) for pt in s["points"]),
            half_width=float(s["rounding_half_width"]),
            quote=s["quote"],
            source=raw["sources"][s["source"]],
            quantity=s["quantity"],
            context=s["context"],
        )
        for s in raw["series"]
    ]
    return series, list(raw["caveats"])


def relative_sd(speedup: ArrayLike, half_width: float, extra: float = 0.0) -> Array:
    """Relative standard deviation of each printed value.

    A value rounded to within ``half_width`` is uniform on its interval,
    with standard deviation ``half_width / sqrt(3)``. ``extra`` adds
    independent multiplicative noise, for example run-to-run variation,
    which the source does not report and the caller must assume.
    """
    y = np.asarray(speedup, dtype=np.float64)
    return np.sqrt((half_width / math.sqrt(3.0) / y) ** 2 + extra**2)


# --------------------------------------------------------------------------
# Point fits
# --------------------------------------------------------------------------


@dataclass(frozen=True)
class UslFit:
    """A fitted speedup law ``S(n) = single * C(n; sigma, kappa)``."""

    single: float
    sigma: float
    kappa: float
    chi2: float
    """Sum of squared weighted residuals of ``n / S`` (first-order log residuals)."""

    @property
    def usl(self) -> Usl:
        return Usl(self.sigma, self.kappa)

    def predict(self, n: ArrayLike) -> Array:
        return self.single * self.usl.capacity(n)


def solve_three_points(agents: ArrayLike, speedup: ArrayLike) -> tuple[float, float, float]:
    """The unique ``(single, sigma, kappa)`` through three points, signs unconstrained.

    A negative ``kappa`` or a ``sigma`` outside [0, 1] here means that no
    admissible law passes exactly through the points.
    """
    n = np.asarray(agents, dtype=np.float64)
    y = np.asarray(speedup, dtype=np.float64)
    if n.size != 3:
        raise ValueError("need exactly three points")
    a, b, c = np.linalg.solve(_design(n), n / y)
    return float(1.0 / (a + b)), float(b / (a + b)), float(c / (a + b))


def fit_usl(
    agents: ArrayLike,
    speedup: ArrayLike,
    rel_sd: ArrayLike,
    *,
    kappa: float | None = None,
) -> UslFit:
    """Weighted fit with ``0 <= sigma <= 1`` and ``kappa >= 0``.

    With ``kappa`` given, that value is held fixed and the other two
    parameters are fitted. ``kappa=0`` is Amdahl's law.
    """
    n = np.asarray(agents, dtype=np.float64)
    y = np.asarray(speedup, dtype=np.float64)
    z = n / y
    w = 1.0 / (z * np.asarray(rel_sd, dtype=np.float64))
    design = _design(n)
    if kappa is None:
        coef, _ = nnls(design * w[:, None], z * w)
        a, b, c = coef
    else:
        # c = kappa (a + b): fold the quadratic column into the other two.
        folded = design[:, :2] + kappa * design[:, 2:3]
        (a, b), _ = nnls(folded * w[:, None], z * w)
        c = kappa * (a + b)
    scale = a + b
    if scale <= 0.0:
        raise ValueError("degenerate fit: the single-agent speedup is not finite")
    residual = (design @ np.array([a, b, c]) - z) * w
    return UslFit(
        single=float(1.0 / scale),
        sigma=float(b / scale),
        kappa=float(c / scale),
        chi2=float(residual @ residual),
    )


def profile_kappa(
    agents: ArrayLike, speedup: ArrayLike, rel_sd: ArrayLike, grid: ArrayLike
) -> Array:
    """Profile of chi-squared over ``kappa``: the best fit for each fixed value.

    A flat profile means the data do not determine ``kappa``.
    """
    return np.array([fit_usl(agents, speedup, rel_sd, kappa=float(k)).chi2 for k in grid])


def profile_interval(
    grid: ArrayLike, chi2: ArrayLike, delta: float = CHI2_95_1DOF
) -> tuple[float, float]:
    """Range of grid values whose chi-squared is within ``delta`` of the minimum."""
    g = np.asarray(grid, dtype=np.float64)
    c = np.asarray(chi2, dtype=np.float64)
    inside = g[c - c.min() <= delta]
    return float(inside.min()), float(inside.max())


# --------------------------------------------------------------------------
# The rounding-consistent set, by linear programming
# --------------------------------------------------------------------------


@dataclass(frozen=True)
class LinearModel:
    """A speedup model that is linear in its parameters after a transform.

    ``row(n)`` times the parameter vector gives ``transform(S(n), n)``.
    Bounds on a printed speedup then become linear constraints, and the set
    of parameters consistent with every bound is a polytope.
    """

    name: str
    description: str
    row: Callable[[float], list[float]]
    transform: Callable[[float, float], float]
    inverse: Callable[[float, float], float]
    decreasing: bool
    bounds: tuple[tuple[float | None, float | None], ...]


USL_MODEL = LinearModel(
    name="usl",
    description="Universal Scalability Law: S = s1 n / (1 + sigma (n - 1) + kappa n (n - 1))",
    row=lambda n: [1.0, n, n * (n - 1.0)],
    transform=lambda s, n: n / s,
    inverse=lambda v, n: n / v,
    decreasing=True,
    bounds=((0.0, None), (0.0, None), (0.0, None)),
)

AMDAHL_MODEL = LinearModel(
    name="amdahl",
    description="Amdahl's law: S = s1 n / (1 + sigma (n - 1))",
    row=lambda n: [1.0, n],
    transform=lambda s, n: n / s,
    inverse=lambda v, n: n / v,
    decreasing=True,
    bounds=((0.0, None), (0.0, None)),
)

LOG_MODEL = LinearModel(
    name="log-search",
    description=("Best of n independent attempts with an exponential tail: S = s1 (1 + beta ln n)"),
    row=lambda n: [1.0, math.log(n)],
    transform=lambda s, n: s,
    inverse=lambda v, n: v,
    decreasing=False,
    bounds=((0.0, None), (0.0, None)),
)

POWER_MODEL = LinearModel(
    name="power-search",
    description="Best of n independent attempts with a power-law tail: S = s1 n^alpha",
    row=lambda n: [1.0, math.log(n)],
    transform=lambda s, n: math.log(s),
    inverse=lambda v, n: math.exp(v),
    decreasing=False,
    bounds=((None, None), (0.0, 1.0)),
)

MODELS = (USL_MODEL, AMDAHL_MODEL, LOG_MODEL, POWER_MODEL)


def _constraints(
    model: LinearModel, agents: ArrayLike, speedup: ArrayLike, half_width: float
) -> tuple[Array, Array]:
    """``A x <= b`` for: every modelled value within the rounding interval."""
    rows, rhs = [], []
    for n, y in zip(np.asarray(agents, float), np.asarray(speedup, float), strict=True):
        if y - half_width <= 0.0:
            raise ValueError("rounding interval reaches zero speedup")
        lo, hi = sorted((model.transform(y - half_width, n), model.transform(y + half_width, n)))
        r = np.array(model.row(float(n)))
        rows += [r, -r]
        rhs += [hi, -lo]
    return np.array(rows), np.array(rhs)


@dataclass(frozen=True)
class MinimaxFit:
    """The parameter value that stays deepest inside every rounding interval."""

    model: str
    params: tuple[float, ...]
    slack: float
    """Largest deviation from a printed value, as a fraction of the rounding
    half-interval (in the model's linear coordinate). 0: the curve passes
    through the printed numbers. Up to 1: it rounds to them. Above 1: the
    model cannot reproduce the printed numbers."""

    @property
    def feasible(self) -> bool:
        return self.slack <= 1.0 + 1e-9


def minimax_fit(
    model: LinearModel, agents: ArrayLike, speedup: ArrayLike, half_width: float
) -> MinimaxFit:
    """Chebyshev fit in units of the rounding interval, by linear programming.

    Minimizes ``u`` subject to every modelled value lying within the
    fraction ``u`` of its rounding interval around the printed value. This
    gives one comparable number per model without assuming a noise
    distribution, and its minimizer is the natural central curve when the
    exact solution through the points is not admissible.
    """
    rows, rhs = [], []
    for n, y in zip(np.asarray(agents, float), np.asarray(speedup, float), strict=True):
        if y - half_width <= 0.0:
            raise ValueError("rounding interval reaches zero speedup")
        mid = model.transform(y, n)
        lo, hi = sorted((model.transform(y - half_width, n), model.transform(y + half_width, n)))
        r = np.array(model.row(float(n)))
        rows += [np.append(r, -(hi - mid)), np.append(-r, -(mid - lo))]
        rhs += [mid, -mid]
    width = len(model.bounds)
    res = linprog(
        np.append(np.zeros(width), 1.0),
        A_ub=np.array(rows),
        b_ub=np.array(rhs),
        bounds=(*model.bounds, (0.0, None)),
    )
    if res.status != 0:
        return MinimaxFit(model.name, (math.nan,) * width, math.inf)
    return MinimaxFit(model.name, tuple(float(v) for v in res.x[:width]), float(res.x[-1]))


def minimax_usl(agents: ArrayLike, speedup: ArrayLike, half_width: float) -> tuple[UslFit, float]:
    """The admissible law deepest inside the rounding intervals, and its slack."""
    mm = minimax_fit(USL_MODEL, agents, speedup, half_width)
    a, b, c = mm.params
    scale = a + b
    return UslFit(single=1.0 / scale, sigma=b / scale, kappa=c / scale, chi2=math.nan), mm.slack


def rounding_feasible(
    model: LinearModel, agents: ArrayLike, speedup: ArrayLike, half_width: float
) -> bool:
    """Whether some parameter value reproduces every printed number after rounding."""
    return minimax_fit(model, agents, speedup, half_width).feasible


def rounding_envelope(
    model: LinearModel,
    agents: ArrayLike,
    speedup: ArrayLike,
    half_width: float,
    grid: ArrayLike,
) -> tuple[Array, Array]:
    """Lowest and highest ``S(n)`` over all parameters consistent with rounding.

    Exact: for each ``n`` the transformed prediction is linear in the
    parameters, so its extremes over the polytope are two linear programs.
    Returns ``nan`` where the model is not consistent with the data at all.
    """
    a_ub, b_ub = _constraints(model, agents, speedup, half_width)
    lows, highs = [], []
    for n in np.asarray(grid, dtype=np.float64):
        r = np.array(model.row(float(n)))
        vmin = _lp_extreme(r, a_ub, b_ub, model.bounds)
        vmax = _lp_extreme(-r, a_ub, b_ub, model.bounds)
        if vmin is None or vmax is None:
            lows.append(math.nan)
            highs.append(math.nan)
            continue
        ends = sorted((model.inverse(vmin, n), model.inverse(-vmax, n)))
        lows.append(ends[0])
        highs.append(ends[1])
    return np.array(lows), np.array(highs)


@dataclass(frozen=True)
class UslRange:
    """Exact extent of the law's parameters over the rounding-consistent set."""

    feasible: bool
    amdahl_feasible: bool
    """Whether the set contains a law with ``kappa = 0``."""
    single: tuple[float, float]
    sigma: tuple[float, float]
    kappa: tuple[float, float]
    peak_agents: tuple[float, float]
    """Upper end is infinity when ``kappa = 0`` is in the set."""


def rounding_range(agents: ArrayLike, speedup: ArrayLike, half_width: float) -> UslRange:
    """Extent of ``single``, ``sigma``, ``kappa`` and the peak over the consistent set.

    ``sigma``, ``kappa`` and the squared peak ``(1 - sigma) / kappa = a / c``
    are ratios of linear functions of ``(a, b, c)``. A ratio is optimized
    over a polytope by the Charnes-Cooper transform: scale the variables by
    ``t > 0`` so that the denominator equals one, which gives a linear
    program in the scaled variables and ``t``.
    """
    a_ub, b_ub = _constraints(USL_MODEL, agents, speedup, half_width)
    nan2 = (math.nan, math.nan)
    if not rounding_feasible(USL_MODEL, agents, speedup, half_width):
        return UslRange(False, False, nan2, nan2, nan2, nan2)

    scale = np.array([1.0, 1.0, 0.0])  # a + b = 1 / single
    lo = _lp_extreme(scale, a_ub, b_ub, USL_MODEL.bounds)
    hi = -_lp_extreme(-scale, a_ub, b_ub, USL_MODEL.bounds)
    single = (1.0 / hi, 1.0 / lo)

    def ratio(numerator: Array, denominator: Array) -> tuple[float | None, float | None]:
        # Variables (y_a, y_b, y_c, t) with y = t x. Constraints: A y - b t <= 0,
        # denominator . y = 1.
        a_cc = np.hstack([a_ub, -b_ub[:, None]])
        b_cc = np.zeros(a_ub.shape[0])
        a_eq = np.append(denominator, 0.0)[None, :]
        bounds = (*USL_MODEL.bounds, (0.0, None))
        out = []
        for sign in (1.0, -1.0):
            res = linprog(
                sign * np.append(numerator, 0.0),
                A_ub=a_cc,
                b_ub=b_cc,
                A_eq=a_eq,
                b_eq=[1.0],
                bounds=bounds,
            )
            out.append(sign * res.fun if res.status == 0 else None)
        return out[0], out[1]

    sigma = ratio(np.array([0.0, 1.0, 0.0]), scale)
    kappa = ratio(np.array([0.0, 0.0, 1.0]), scale)
    amdahl = rounding_feasible(AMDAHL_MODEL, agents, speedup, half_width)
    peak_sq_min, peak_sq_max = ratio(np.array([1.0, 0.0, 0.0]), np.array([0.0, 0.0, 1.0]))
    peak_lo = math.inf if peak_sq_min is None else max(1.0, math.sqrt(max(peak_sq_min, 0.0)))
    peak_hi = (
        math.inf if amdahl or peak_sq_max is None else max(1.0, math.sqrt(max(peak_sq_max, 0.0)))
    )
    return UslRange(
        feasible=True,
        amdahl_feasible=amdahl,
        single=single,
        sigma=(max(0.0, sigma[0]), min(1.0, sigma[1])),
        kappa=(max(0.0, kappa[0]), kappa[1]),
        peak_agents=(peak_lo, peak_hi),
    )


# --------------------------------------------------------------------------
# Monte Carlo propagation of measurement uncertainty
# --------------------------------------------------------------------------


@dataclass(frozen=True)
class Ensemble:
    """Refits of resampled data: one row per resample."""

    extra_rel_sd: float
    single: Array
    sigma: Array
    kappa: Array
    grid: Array
    curves: Array
    """Predicted ``S(n)`` on ``grid``, shape ``(draws, len(grid))``."""

    @property
    def peak_agents(self) -> Array:
        with np.errstate(divide="ignore"):
            peak = np.sqrt((1.0 - self.sigma) / self.kappa)
        return np.where(self.kappa > 0.0, np.maximum(peak, 1.0), np.inf)

    def quantiles(self, values: Array, probs: tuple[float, ...] = (0.025, 0.5, 0.975)) -> Array:
        """Sample quantiles along the resamples. Order statistics, no interpolation,
        so that an infinite peak stays infinite instead of turning into nan."""
        return np.quantile(values, probs, axis=0, method="inverted_cdf")


def propagate(
    agents: ArrayLike,
    speedup: ArrayLike,
    half_width: float,
    extra_rel_sd: float,
    *,
    draws: int,
    seed: int,
    grid: ArrayLike,
) -> Ensemble:
    """Resample the published values and refit, to see what the fit can and cannot pin down.

    Each resample moves every printed value uniformly within its rounding
    interval and multiplies it by log-normal noise with relative standard
    deviation ``extra_rel_sd``. With ``extra_rel_sd = 0`` the ensemble
    samples the rounding-consistent set (projected onto admissible laws when
    the exact solution has a negative ``kappa``).

    This is a parametric bootstrap centred on the published values. It
    assumes independent errors, which the source gives no way to check.
    """
    n = np.asarray(agents, dtype=np.float64)
    y = np.asarray(speedup, dtype=np.float64)
    g = np.asarray(grid, dtype=np.float64)
    eps = relative_sd(y, half_width, extra_rel_sd)
    rng = np.random.default_rng(seed)
    shifted = y + rng.uniform(-half_width, half_width, size=(draws, y.size))
    noisy = shifted * np.exp(extra_rel_sd * rng.standard_normal(size=(draws, y.size)))
    single = np.empty(draws)
    sigma = np.empty(draws)
    kappa = np.empty(draws)
    for i in range(draws):
        fit = fit_usl(n, noisy[i], eps)
        single[i], sigma[i], kappa[i] = fit.single, fit.sigma, fit.kappa
    denom = (
        1.0 + sigma[:, None] * (g[None, :] - 1.0) + kappa[:, None] * g[None, :] * (g[None, :] - 1.0)
    )
    return Ensemble(
        extra_rel_sd=extra_rel_sd,
        single=single,
        sigma=sigma,
        kappa=kappa,
        grid=g,
        curves=single[:, None] * g[None, :] / denom,
    )


# --------------------------------------------------------------------------
# Helpers
# --------------------------------------------------------------------------


def _design(n: Array) -> Array:
    """Columns ``[1, n, n (n - 1)]`` of the linear form of ``n / S``."""
    return np.column_stack([np.ones_like(n), n, n * (n - 1.0)])


def _lp_extreme(
    cost: Array,
    a_ub: Array,
    b_ub: Array,
    bounds: tuple[tuple[float | None, float | None], ...],
) -> float | None:
    """Minimum of ``cost . x`` over the polytope, or None if empty or unbounded."""
    res = linprog(cost, A_ub=a_ub, b_ub=b_ub, bounds=bounds)
    return float(res.fun) if res.status == 0 else None
