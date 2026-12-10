"""The 96 published points of Replit's "Throwing Headcount at the Problem", and fits to them.

Source: the chart data shipped with the article "Throwing Headcount at the
Problem" on Replit's Frontier site (2026-11-19),
https://frontier.replit.com/throwing-headcount-at-the-problem/ . Four tasks
(NumPy, SQLite, SQLGlot, Git) times six models times four team sizes (1, 8,
16, 32), each with a median speedup over the task's workloads and a dollar
cost. ``data/frontier_headcount.csv`` holds the numbers;
:func:`parse_chart_js` and :func:`verify_against_chart` check them against the
chart component itself.

What the y axis is matters. It is the median, over the task's workloads, of
how much faster the optimised code runs than the original code, from one run
per point. It is an outcome of the team's work, not a rate of work. The laws
below are fitted to it descriptively: a good fit says the curve has that
shape, not that the mechanism behind the law produced it.

Three laws are fitted, all in log space (least squares on ``log S``):

* Amdahl: ``S(n) = s1 n / (1 + sigma (n - 1))``, two parameters per curve.
* USL: ``S(n) = s1 n / (1 + sigma (n - 1) + kappa n (n - 1))``, three per curve.
* Collision law: the USL shape, but the coherence term of every curve is
  ``kappa[t, m] = beta[m] * gamma[t]``. ``gamma[t]`` is the pair collision
  probability of task ``t`` relative to Git (``gamma[git] = 1``) and
  ``beta[m] = phi r c_git / 2`` is the blocking redo cost of model ``m``
  times Git's collision probability (see :mod:`dibs_model.speedup`). It is
  fitted jointly to all 24 curves. The claim it encodes, that coherence
  cost factors into a property of the code times a property of the agent,
  is testable: the joint fit has 15 fewer parameters than 24 USL fits.

Intervals are profile likelihood intervals under a Gaussian error on
``log S``. For per-curve fits its variance is pooled over the residuals of
the same law on the six curves of the same task (the scatter of NumPy is
about six times that of Git); for the joint fit it is pooled over all 24.
Replit publishes one run per point and no spread, so residual scatter is the
only noise estimate there is.
"""

from __future__ import annotations

import csv
import math
import re
from collections.abc import Sequence
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

import numpy as np
from numpy.typing import ArrayLike, NDArray
from scipy.optimize import least_squares, nnls

Array = NDArray[np.float64]

DATA_DIR = Path(__file__).resolve().parent.parent / "data"
FRONTIER_PATH = DATA_DIR / "frontier_headcount.csv"
SOURCE = {
    "title": "Throwing Headcount at the Problem",
    "publisher": "Replit Frontier",
    "published": "2026-11-19",
    "url": "https://frontier.replit.com/throwing-headcount-at-the-problem/",
    "chart_data_url": "https://frontier.replit.com/_astro/SpeedupChart.Bm2tsHEe.js",
    "quantity": (
        "Median over the task's workloads of the speedup of the optimised code over "
        "the original code. One run per point. Cost in US dollars."
    ),
}
TASKS = ("numpy", "sqlite", "sqlglot", "git")
TASK_TITLES = {"numpy": "NumPy", "sqlite": "SQLite", "sqlglot": "SQLGlot", "git": "Git"}
SIZES = (1, 8, 16, 32)
CHI2_95 = 3.841458820694124
LAWS = ("amdahl", "usl", "collision")
KAPPA_MAX = 10.0


# --------------------------------------------------------------------------
# Data
# --------------------------------------------------------------------------


@dataclass(frozen=True)
class Curve:
    """One task and one model at the four team sizes."""

    task: str
    subtitle: str
    model_key: str
    model: str
    agents: Array
    speedup: Array
    cost: Array

    @property
    def id(self) -> str:
        return f"{self.task}/{self.model_key}"

    @property
    def title(self) -> str:
        return f"{TASK_TITLES[self.task]}, {self.model}"


def load_frontier(path: Path | str = FRONTIER_PATH) -> list[Curve]:
    """Read the 96 points into 24 curves, in task order then file order."""
    rows = list(csv.DictReader(Path(path).read_text(encoding="utf-8").splitlines()))
    groups: dict[tuple[str, str], list[dict[str, str]]] = {}
    for row in rows:
        groups.setdefault((row["task"], row["model_key"]), []).append(row)
    curves = []
    for task in TASKS:
        for (t, key), pts in groups.items():
            if t != task:
                continue
            pts = sorted(pts, key=lambda r: int(r["agents"]))
            agents = [int(r["agents"]) for r in pts]
            if tuple(agents) != SIZES:
                raise ValueError(f"{t}/{key}: team sizes {agents}, expected {SIZES}")
            curves.append(
                Curve(
                    task=t,
                    subtitle=pts[0]["task_subtitle"],
                    model_key=key,
                    model=pts[0]["model"],
                    agents=np.array(agents, dtype=np.float64),
                    speedup=np.array([float(r["median_speedup_x"]) for r in pts]),
                    cost=np.array([float(r["cost_usd"]) for r in pts]),
                )
            )
    if len(curves) != len(groups) or len(rows) != 4 * len(curves):
        raise ValueError("every row must belong to a task in TASKS and a full curve")
    return curves


def parse_chart_js(text: str) -> dict[tuple[str, str], tuple[list[float], list[float]]]:
    """Extract ``speedup`` and ``cost`` arrays per task and model from the chart bundle.

    The bundle holds an object literal of the form
    ``numpy:{title:`NumPy`,...,series:{opus:{speedup:[...],cost:[...]},...}}``.
    """
    starts = [(m.start(), m.group(1)) for m in re.finditer(r"(\w+):\{title:`", text)]
    out: dict[tuple[str, str], tuple[list[float], list[float]]] = {}
    for i, (pos, task) in enumerate(starts):
        end = starts[i + 1][0] if i + 1 < len(starts) else len(text)
        chunk = text[pos:end]
        for m in re.finditer(r"(\w+):\{speedup:\[([^\]]*)\],cost:\[([^\]]*)\]\}", chunk):
            speed = [float(v) for v in m.group(2).split(",")]
            cost = [float(v) for v in m.group(3).split(",")]
            out[(task, m.group(1))] = (speed, cost)
    return out


def verify_against_chart(curves: Sequence[Curve], text: str) -> list[str]:
    """Every difference between the CSV and the chart bundle, as readable lines."""
    chart = parse_chart_js(text)
    problems = []
    for c in curves:
        got = chart.pop((c.task, c.model_key), None)
        if got is None:
            problems.append(f"{c.id}: not in the chart data")
            continue
        speed, cost = c.speedup.tolist(), c.cost.tolist()
        if speed != got[0]:
            problems.append(f"{c.id}: speedup {speed} != chart {got[0]}")
        if cost != got[1]:
            problems.append(f"{c.id}: cost {cost} != chart {got[1]}")
    problems.extend(f"{t}/{m}: in the chart but not in the CSV" for t, m in chart)
    return problems


# --------------------------------------------------------------------------
# Laws
# --------------------------------------------------------------------------


def capacity(n: ArrayLike, sigma: float, kappa: float) -> Array:
    agents = np.asarray(n, dtype=np.float64)
    return agents / (1.0 + sigma * (agents - 1.0) + kappa * agents * (agents - 1.0))


@dataclass(frozen=True)
class CurveFit:
    """One curve under one per-curve law."""

    law: str
    single: float
    sigma: float
    kappa: float
    rss: float
    points: int
    params: int

    def predict(self, n: ArrayLike) -> Array:
        return self.single * capacity(n, self.sigma, self.kappa)


def _per_curve_free(law: str) -> tuple[str, ...]:
    if law == "amdahl":
        return ("log_single", "sigma")
    if law == "usl":
        return ("log_single", "sigma", "kappa")
    raise ValueError(f"unknown per-curve law {law!r}")


def fit_curve(
    agents: ArrayLike,
    speedup: ArrayLike,
    law: str,
    fixed: dict[str, float] | None = None,
    near: CurveFit | None = None,
) -> CurveFit:
    """Least squares on ``log S`` with ``0 <= sigma <= 1`` and ``0 <= kappa <= KAPPA_MAX``.

    ``fixed`` holds parameters at given values (``sigma``, ``kappa`` or
    ``log_single``), which is how profiles are computed. Several starts are
    tried because the surface can have more than one basin near the bounds.
    With ``near`` (a previous fit, as in a profile) only two are tried: the
    linear start and ``near``.
    """
    n = np.asarray(agents, dtype=np.float64)
    logy = np.log(np.asarray(speedup, dtype=np.float64))
    fixed = dict(fixed or {})
    names = [p for p in _per_curve_free(law) if p not in fixed]
    base = {"log_single": float(logy[0]), "sigma": 0.5, "kappa": 0.0, **fixed}
    lower = {"log_single": -np.inf, "sigma": 0.0, "kappa": 0.0}
    upper = {"log_single": np.inf, "sigma": 1.0, "kappa": KAPPA_MAX}

    def unpack(x: Array) -> dict[str, float]:
        vals = dict(base)
        vals.update(zip(names, x, strict=True))
        return vals

    def resid(x: Array) -> Array:
        v = unpack(x)
        return v["log_single"] + np.log(capacity(n, v["sigma"], v["kappa"])) - logy

    best = None
    if names:
        starts = [[_linear_start(n, logy, law, fixed)[p] for p in names]]
        if near is not None:
            start = {"log_single": math.log(near.single), "sigma": near.sigma, "kappa": near.kappa}
            starts.append([start[p] for p in names])
        else:
            for s0, k0 in ((0.05, 0.0), (0.5, 1e-3), (0.95, 3e-2)):
                start = {"log_single": float(logy[0]), "sigma": s0, "kappa": k0}
                starts.append([start[p] for p in names])
        for x0 in starts:
            res = least_squares(
                resid,
                np.array(x0, dtype=np.float64),
                bounds=([lower[p] for p in names], [upper[p] for p in names]),
                method="trf",
                xtol=1e-12,
                ftol=1e-12,
                gtol=1e-12,
            )
            if best is None or res.cost < best.cost:
                best = res
        vals = unpack(best.x)
        rss = float(2.0 * best.cost)
    else:
        vals = dict(base)
        r = resid(np.array([]))
        rss = float(r @ r)
    kappa = vals["kappa"] if law == "usl" else 0.0
    return CurveFit(
        law=law,
        single=float(math.exp(vals["log_single"])),
        sigma=float(vals["sigma"]),
        kappa=float(kappa),
        rss=rss,
        points=int(n.size),
        params=len(_per_curve_free(law)),
    )


def _linear_start(n: Array, logy: Array, law: str, fixed: dict[str, float]) -> dict[str, float]:
    """A starting point from the linear form ``n / S = a + b n + c n (n - 1)``.

    Weighted non-negative least squares on that form matches least squares
    on ``log S`` to first order (see :mod:`dibs_model.fit`). Fixed values
    are respected only approximately; the start is then polished.
    """
    z = n / np.exp(logy)
    cols = [np.ones_like(n), n] + ([n * (n - 1.0)] if law == "usl" else [])
    design = np.stack(cols, axis=1) / z[:, None]
    coef, _ = nnls(design, np.ones_like(n))
    a, b = coef[0], coef[1]
    c = coef[2] if law == "usl" else 0.0
    scale = max(a + b, 1e-12)
    start = {
        "log_single": -math.log(scale),
        "sigma": float(min(1.0, b / scale)),
        "kappa": float(min(KAPPA_MAX, c / scale)),
    }
    start.update(fixed)
    return start


# --------------------------------------------------------------------------
# The collision law, fitted jointly
# --------------------------------------------------------------------------


@dataclass
class JointFit:
    """The collision law over a set of curves: per-curve ``s1`` and ``sigma``,
    ``beta`` per model and ``gamma`` per task (``gamma[reference] = 1``)."""

    curve_ids: list[str]
    tasks: list[str]
    models: list[str]
    single: dict[str, float]
    sigma: dict[str, float]
    beta: dict[str, float]
    gamma: dict[str, float]
    rss: float
    points: int
    params: int
    reference: str = "git"
    curves: list[Curve] = field(default_factory=list, repr=False)

    def kappa(self, curve: Curve) -> float:
        return self.beta[curve.model_key] * self.gamma[curve.task]

    def predict(self, curve: Curve, n: ArrayLike) -> Array:
        return self.single[curve.id] * capacity(n, self.sigma[curve.id], self.kappa(curve))


class _JointProblem:
    def __init__(self, curves: Sequence[Curve], upto: int | None, reference: str = "git"):
        self.curves = list(curves)
        self.upto = upto
        self.reference = reference
        self.tasks = sorted({c.task for c in curves}, key=TASKS.index)
        self.models = list(dict.fromkeys(c.model_key for c in curves))
        self.free_tasks = [t for t in self.tasks if t != reference]
        k = len(self.curves)
        self.n_params = 2 * k + len(self.models) + len(self.free_tasks)
        self.data = []
        for c in self.curves:
            keep = slice(None) if upto is None else c.agents <= upto
            self.data.append((c.agents[keep], np.log(c.speedup[keep])))
        self.points = sum(d[0].size for d in self.data)

    def split(self, x: Array) -> tuple[Array, Array, dict[str, float], dict[str, float]]:
        k = len(self.curves)
        log_s1, sigma = x[:k], x[k : 2 * k]
        beta = dict(zip(self.models, x[2 * k : 2 * k + len(self.models)], strict=True))
        gamma = {self.reference: 1.0}
        gamma.update(zip(self.free_tasks, x[2 * k + len(self.models) :], strict=True))
        return log_s1, sigma, beta, gamma

    def resid(self, x: Array) -> Array:
        log_s1, sigma, beta, gamma = self.split(x)
        out = []
        for i, c in enumerate(self.curves):
            n, logy = self.data[i]
            kap = beta[c.model_key] * gamma[c.task]
            out.append(log_s1[i] + np.log(capacity(n, sigma[i], kap)) - logy)
        return np.concatenate(out)

    def bounds(self) -> tuple[Array, Array]:
        k = len(self.curves)
        lo = np.concatenate(
            [np.full(k, -np.inf), np.zeros(k), np.zeros(len(self.models) + len(self.free_tasks))]
        )
        hi = np.concatenate(
            [
                np.full(k, np.inf),
                np.ones(k),
                np.full(len(self.models), KAPPA_MAX),
                np.full(len(self.free_tasks), 1e3),
            ]
        )
        return lo, hi

    def start(self, kappa_scale: float, gamma0: float) -> Array:
        k = len(self.curves)
        log_s1 = np.array([d[1][0] for d in self.data])
        sigma = np.full(k, 0.5)
        beta = np.full(len(self.models), kappa_scale)
        gamma = np.full(len(self.free_tasks), gamma0)
        return np.concatenate([log_s1, sigma, beta, gamma])

    def solve(self, fixed: dict[int, float] | None = None, x0: Array | None = None) -> Any:
        fixed = fixed or {}
        lo, hi = self.bounds()
        free = np.array([i for i in range(self.n_params) if i not in fixed])
        starts = (
            [x0]
            if x0 is not None
            else [self.start(ks, g0) for ks in (1e-4, 3e-3) for g0 in (0.3, 3.0)]
        )
        best = None
        for s in starts:
            full = np.array(s, dtype=np.float64).copy()
            for i, v in fixed.items():
                full[i] = v
            x_free = np.clip(full[free], lo[free], hi[free])

            def r(xf: Array, full: Array = full) -> Array:
                y = full.copy()
                y[free] = xf
                return self.resid(y)

            res = least_squares(
                r,
                x_free,
                bounds=(lo[free], hi[free]),
                method="trf",
                xtol=1e-12,
                ftol=1e-12,
                gtol=1e-10,
                max_nfev=4000,
            )
            full[free] = res.x
            if best is None or res.cost < best[1]:
                best = (full, res.cost)
        return best

    def to_fit(self, x: Array, cost: float) -> JointFit:
        log_s1, sigma, beta, gamma = self.split(x)
        return JointFit(
            curve_ids=[c.id for c in self.curves],
            tasks=self.tasks,
            models=self.models,
            single={c.id: float(math.exp(v)) for c, v in zip(self.curves, log_s1, strict=True)},
            sigma={c.id: float(v) for c, v in zip(self.curves, sigma, strict=True)},
            beta={k: float(v) for k, v in beta.items()},
            gamma={k: float(v) for k, v in gamma.items()},
            rss=float(2.0 * cost),
            points=self.points,
            params=self.n_params,
            reference=self.reference,
            curves=self.curves,
        )


def fit_joint(curves: Sequence[Curve], upto: int | None = None) -> JointFit:
    """Fit the collision law to all curves at once, using points with ``n <= upto``."""
    prob = _JointProblem(curves, upto)
    x, cost = prob.solve()
    return prob.to_fit(x, cost)


def profile_joint(
    curves: Sequence[Curve], fit: JointFit, noise_var: float, grid_points: int = 41
) -> dict[str, dict[str, Any]]:
    """Profile intervals for every ``beta`` and ``gamma`` of the joint fit."""
    prob = _JointProblem(curves, None)
    k = len(prob.curves)
    x_hat = np.concatenate(
        [
            [math.log(fit.single[c.id]) for c in prob.curves],
            [fit.sigma[c.id] for c in prob.curves],
            [fit.beta[m] for m in prob.models],
            [fit.gamma[t] for t in prob.free_tasks],
        ]
    )
    out: dict[str, dict[str, Any]] = {}
    targets = [("beta", m, 2 * k + i) for i, m in enumerate(prob.models)]
    targets += [("gamma", t, 2 * k + len(prob.models) + i) for i, t in enumerate(prob.free_tasks)]
    for kind, name, idx in targets:
        hat = float(x_hat[idx])
        hi_cap = KAPPA_MAX if kind == "beta" else 1e3
        grid = _grid_around(hat, hi_cap)
        delta = []
        for g in grid:
            x0 = x_hat.copy()
            x0[idx] = g
            _, cost = prob.solve({idx: float(g)}, x0=x0)
            delta.append((2.0 * cost - fit.rss) / noise_var)
        out[f"{kind}:{name}"] = interval_from_profile(grid, np.array(delta), 0.0, hi_cap) | {
            "estimate": hat
        }
    return out


def _grid_around(hat: float, cap: float, points: int = 41) -> Array:
    """A grid from 0 to ``cap``: log-spaced over the whole range, denser near the estimate."""
    wide = np.geomspace(1e-7, cap, points)
    centre = max(hat, 1e-7)
    near = np.geomspace(max(centre / 30.0, 1e-7), min(centre * 30.0, cap), points // 2)
    return np.unique(np.concatenate([[0.0], wide, near, [cap]]))


# --------------------------------------------------------------------------
# Profiles and identification
# --------------------------------------------------------------------------


def interval_from_profile(
    grid: ArrayLike, delta_chi2: ArrayLike, lower_bound: float, upper_bound: float
) -> dict[str, Any]:
    """95 percent profile interval and a plain-words verdict on identification.

    ``delta_chi2`` is the increase of the scaled residual sum over the best
    fit at each grid value. The interval is every grid value within
    ``CHI2_95`` of the minimum. Verdicts:

    * ``identified``: bounded on both sides, away from the admissible limits;
    * ``upper bound only``: the interval reaches the lower limit (for
      ``kappa``, zero coherence cost cannot be ruled out);
    * ``lower bound only``: it reaches the upper limit;
    * ``not identified``: it spans the whole admissible range.
    """
    g = np.asarray(grid, dtype=np.float64)
    d = np.asarray(delta_chi2, dtype=np.float64)
    d = d - min(0.0, float(d.min()))
    inside = g[d <= CHI2_95]
    lo, hi = float(inside.min()), float(inside.max())
    at_lo = lo <= lower_bound + 1e-12
    at_hi = hi >= upper_bound - 1e-12
    verdict = (
        "not identified"
        if at_lo and at_hi
        else "upper bound only"
        if at_lo
        else "lower bound only"
        if at_hi
        else "identified"
    )
    return {"lo": lo, "hi": hi, "verdict": verdict}


def profile_curve(
    agents: ArrayLike, speedup: ArrayLike, law: str, fit: CurveFit, noise_var: float
) -> dict[str, dict[str, Any]]:
    """Profile intervals of ``single``, ``sigma`` and (USL) ``kappa`` for one curve."""
    out: dict[str, dict[str, Any]] = {}
    sig_grid = np.linspace(0.0, 1.0, 81)
    d = [
        (fit_curve(agents, speedup, law, {"sigma": float(s)}, fit).rss - fit.rss) / noise_var
        for s in sig_grid
    ]
    out["sigma"] = interval_from_profile(sig_grid, d, 0.0, 1.0) | {"estimate": fit.sigma}
    if law == "usl":
        k_grid = _grid_around(fit.kappa, KAPPA_MAX, 41)
        d = [
            (fit_curve(agents, speedup, law, {"kappa": float(k)}, fit).rss - fit.rss) / noise_var
            for k in k_grid
        ]
        out["kappa"] = interval_from_profile(k_grid, d, 0.0, KAPPA_MAX) | {"estimate": fit.kappa}
    s_grid = fit.single * np.exp(np.linspace(-1.5, 1.5, 49))
    d = [
        (fit_curve(agents, speedup, law, {"log_single": float(math.log(s))}, fit).rss - fit.rss)
        / noise_var
        for s in s_grid
    ]
    out["single"] = interval_from_profile(s_grid, d, float(s_grid[0]), float(s_grid[-1])) | {
        "estimate": fit.single
    }
    return out


# --------------------------------------------------------------------------
# Held-out prediction and cost
# --------------------------------------------------------------------------


def held_out(curves: Sequence[Curve], train_upto: int = 16, target: int = 32) -> dict[str, Any]:
    """Fit on ``n <= train_upto``, predict ``n = target``, for every law and a naive baseline.

    The baseline carries the last training value forward: ``S(32) = S(16)``.
    Errors are ``log(predicted / observed)``.
    """
    joint = fit_joint(curves, upto=train_upto)
    rows = []
    for c in curves:
        keep = c.agents <= train_upto
        obs = float(c.speedup[c.agents == target][0])
        preds = {
            law: float(fit_curve(c.agents[keep], c.speedup[keep], law).predict(target))
            for law in ("amdahl", "usl")
        }
        preds["collision"] = float(joint.predict(c, target))
        preds["carry_forward"] = float(c.speedup[keep][-1])
        rows.append(
            {
                "curve": c.id,
                "observed": obs,
                "predicted": preds,
                "log_error": {k: math.log(v / obs) for k, v in preds.items()},
            }
        )
    methods = ("amdahl", "usl", "collision", "carry_forward")
    summary = {}
    for m in methods:
        e = np.array([r["log_error"][m] for r in rows])
        summary[m] = {
            "rmse_log": float(np.sqrt(np.mean(e**2))),
            "median_abs_pct": float(np.median(np.abs(np.expm1(e))) * 100.0),
            "worst_abs_pct": float(np.max(np.abs(np.expm1(e))) * 100.0),
            "mean_log_error": float(np.mean(e)),
        }
    return {
        "train_sizes": [n for n in SIZES if n <= train_upto],
        "target": target,
        "curves": rows,
        "summary": summary,
    }


def cost_table(curves: Sequence[Curve]) -> list[dict[str, Any]]:
    """Dollars per unit of speedup for every configuration.

    A median speedup of 1 means the code got no faster, so the unit that is
    paid for is the improvement ``S - 1``:

    * ``dollars_per_unit_gain`` is ``cost / (S - 1)``: dollars per 1x of
      speedup gained over the original code. Null when ``S <= 1``.
    * ``marginal_dollars_per_unit_gain`` is the extra cost over the solo run
      divided by the extra speedup over the solo run: what the team, as
      opposed to one agent, paid per 1x it added. Null when the team did not
      beat its solo run.
    * ``dollars_per_x`` is plain ``cost / S``, kept for completeness. It
      rewards runs that achieved nothing cheaply and should not be ranked on.
    """
    rows = []
    for c in curves:
        s1, c1 = float(c.speedup[0]), float(c.cost[0])
        for n, s, cost in zip(c.agents, c.speedup, c.cost, strict=True):
            gain = float(s) - s1
            rows.append(
                {
                    "curve": c.id,
                    "task": c.task,
                    "model": c.model,
                    "agents": int(n),
                    "speedup": float(s),
                    "cost_usd": float(cost),
                    "dollars_per_x": float(cost / s),
                    "dollars_per_unit_gain": float(cost / (s - 1.0)) if s > 1.0 else None,
                    "speedup_over_solo": float(s / s1),
                    "cost_over_solo": float(cost / c1),
                    "marginal_dollars_per_unit_gain": (
                        float((cost - c1) / gain) if n > 1 and gain > 0 else None
                    ),
                }
            )
    return rows


# --------------------------------------------------------------------------
# A prediction that can be checked: file versus function ownership
# --------------------------------------------------------------------------


@dataclass(frozen=True)
class Overlap:
    """A measured pair overlap probability with its interval."""

    p: float
    lo: float
    hi: float
    source: str

    def log_sd(self) -> float:
        lo, hi = max(self.lo, 1e-9), max(self.hi, 1e-9)
        return (math.log(hi) - math.log(lo)) / (2.0 * 1.959963984540054)


def ownership_prediction(
    curve: Curve,
    file_overlap: Overlap,
    function_overlap: Overlap,
    noise_var: float,
    sizes: Sequence[int] = (8, 16, 32),
    draws: int = 1000,
    seed: int = 20261210,
) -> dict[str, Any]:
    """Model prediction of a curve under file-level and function-level ownership.

    Assumptions, all stated in the output:

    1. The published curve is the file-level regime: its fitted coherence
       ``kappa`` is ``phi r c_file / 2``.
    2. Function-level ownership changes only ``c``: ``kappa`` is multiplied
       by ``R = c_function / c_file``. ``phi r`` (how much redo a collision
       costs and how much of it blocks the team) is unchanged.
    3. Contention ``sigma``: the cautious reading keeps it (none of it is
       collision redo); the generous reading scales it by ``R`` too (all of
       it is). Neither is identified by a speedup curve.

    Intervals come from a parametric bootstrap: the four points are redrawn
    around the fitted curve with the pooled log noise, the law is refitted,
    and ``c_file`` and ``c_function`` are redrawn log-normally from their
    measured intervals.
    """
    fit = fit_curve(curve.agents, curve.speedup, "usl")
    ratio = function_overlap.p / file_overlap.p
    sizes_arr = np.array(sizes, dtype=np.float64)

    def predict(f: CurveFit, r: float, generous: bool) -> Array:
        sigma = f.sigma * r if generous else f.sigma
        return f.single * capacity(sizes_arr, sigma, f.kappa * r)

    rng = np.random.default_rng(seed)
    sd = math.sqrt(noise_var)
    base = fit.predict(curve.agents)
    sims = {"file": [], "function_cautious": [], "function_generous": [], "phi_r": []}
    for _ in range(draws):
        y = base * np.exp(rng.normal(0.0, sd, size=base.size))
        f = fit_curve(curve.agents, y, "usl", near=fit)
        cf = file_overlap.p * math.exp(rng.normal(0.0, file_overlap.log_sd()))
        cg = function_overlap.p * math.exp(rng.normal(0.0, function_overlap.log_sd()))
        r = cg / cf
        sims["file"].append(f.single * capacity(sizes_arr, f.sigma, f.kappa))
        sims["function_cautious"].append(predict(f, r, False))
        sims["function_generous"].append(predict(f, r, True))
        sims["phi_r"].append(2.0 * f.kappa / cf)

    def band(key: str) -> list[dict[str, float]]:
        a = np.array(sims[key])
        return [
            {
                "agents": int(n),
                "lo": float(np.percentile(a[:, i], 2.5)),
                "hi": float(np.percentile(a[:, i], 97.5)),
            }
            for i, n in enumerate(sizes)
        ]

    point = {
        "file": fit.single * capacity(sizes_arr, fit.sigma, fit.kappa),
        "function_cautious": predict(fit, ratio, False),
        "function_generous": predict(fit, ratio, True),
    }
    regimes = {}
    for key, values in point.items():
        b = band(key)
        regimes[key] = [
            {"agents": int(n), "speedup": float(v), "lo": b[i]["lo"], "hi": b[i]["hi"]}
            for i, (n, v) in enumerate(zip(sizes, values, strict=True))
        ]
    phi_r = np.array(sims["phi_r"])
    return {
        "label": "MODEL PREDICTION, not a measurement",
        "curve": curve.id,
        "model": curve.model,
        "fit": {"single": fit.single, "sigma": fit.sigma, "kappa": fit.kappa},
        "c_file": file_overlap.__dict__,
        "c_function": function_overlap.__dict__,
        "reduction_R": ratio,
        "implied_phi_r": {
            "estimate": 2.0 * fit.kappa / file_overlap.p,
            "lo": float(np.percentile(phi_r, 2.5)),
            "hi": float(np.percentile(phi_r, 97.5)),
            "note": "Blocking redo per collision, in tasks, that the fitted kappa implies "
            "for the measured file-level overlap. Far above 1 would mean collisions cannot "
            "explain the coherence term.",
        },
        "regimes": regimes,
        "observed": [
            {"agents": int(n), "speedup": float(s)}
            for n, s in zip(curve.agents, curve.speedup, strict=True)
        ],
        "draws": draws,
        "seed": seed,
    }


def conditional_prediction(
    curve: Curve, ratios: Sequence[float], sizes: Sequence[int] = (8, 16, 32)
) -> list[dict[str, Any]]:
    """Cautious-reading prediction for assumed reductions ``R``, before ``c`` is measured."""
    fit = fit_curve(curve.agents, curve.speedup, "usl")
    n = np.array(sizes, dtype=np.float64)
    return [
        {
            "assumed_R": float(r),
            "points": [
                {"agents": int(k), "speedup": float(v)}
                for k, v in zip(
                    sizes, fit.single * capacity(n, fit.sigma, fit.kappa * r), strict=True
                )
            ],
        }
        for r in ratios
    ]


# --------------------------------------------------------------------------
# Everything at once
# --------------------------------------------------------------------------


def pooled_noise(fits: Sequence[CurveFit]) -> tuple[float, int]:
    """Pooled variance of the log residuals and its degrees of freedom."""
    dof = sum(f.points - f.params for f in fits)
    return sum(f.rss for f in fits) / dof, dof


def information(rss: float, points: int, params: int) -> dict[str, float]:
    """Gaussian log-likelihood summaries for comparing laws on the same points."""
    return {
        "rss_log": rss,
        "points": points,
        "params": params,
        "bic": points * math.log(rss / points) + params * math.log(points),
        "aic": points * math.log(rss / points) + 2 * params,
    }


def fit_all(curves: Sequence[Curve], profiles: bool = True) -> dict[str, Any]:
    """Every per-curve fit, the joint fit, intervals and identification."""
    per: dict[str, dict[str, CurveFit]] = {law: {} for law in ("amdahl", "usl")}
    for c in curves:
        for law in per:
            per[law][c.id] = fit_curve(c.agents, c.speedup, law)
    noise = {law: pooled_noise(list(per[law].values())) for law in per}
    # The scatter differs a lot between tasks (NumPy's medians jump, Git's barely
    # move), so per-curve intervals use the pooled variance of the curve's own task.
    by_task = {
        law: {
            t: pooled_noise([per[law][c.id] for c in curves if c.task == t])
            for t in dict.fromkeys(c.task for c in curves)
        }
        for law in per
    }
    joint = fit_joint(curves)
    joint_dof = joint.points - joint.params
    noise["collision"] = (joint.rss / joint_dof, joint_dof)

    curves_out = []
    for c in curves:
        entry: dict[str, Any] = {
            "curve": c.id,
            "task": c.task,
            "model": c.model,
            "model_key": c.model_key,
            "agents": [int(v) for v in c.agents],
            "speedup": [float(v) for v in c.speedup],
            "cost_usd": [float(v) for v in c.cost],
            "laws": {},
        }
        for law in per:
            f = per[law][c.id]
            law_out: dict[str, Any] = {
                "single": f.single,
                "sigma": f.sigma,
                "kappa": f.kappa,
                "rss_log": f.rss,
                "fitted": [float(v) for v in f.predict(c.agents)],
            }
            if law == "usl":
                # A peak needs a coherence cost and room to grow; below these
                # thresholds the "peak" is a numerical artifact, not a finding.
                has_peak = f.kappa > 1e-9 and f.sigma < 1.0 - 1e-9
                law_out["peak_agents"] = math.sqrt((1.0 - f.sigma) / f.kappa) if has_peak else None
            if profiles:
                law_out["intervals"] = profile_curve(
                    c.agents, c.speedup, law, f, by_task[law][c.task][0]
                )
            entry["laws"][law] = law_out
        entry["laws"]["collision"] = {
            "single": joint.single[c.id],
            "sigma": joint.sigma[c.id],
            "kappa": joint.kappa(c),
            "fitted": [float(v) for v in joint.predict(c, c.agents)],
        }
        curves_out.append(entry)

    joint_out: dict[str, Any] = {
        "beta": joint.beta,
        "gamma": joint.gamma,
        "reference_task": joint.reference,
    }
    if profiles:
        joint_out["intervals"] = profile_joint(curves, joint, noise["collision"][0])

    comparison = {
        "amdahl": information(sum(f.rss for f in per["amdahl"].values()), 96, 48),
        "usl": information(sum(f.rss for f in per["usl"].values()), 96, 72),
        "collision": information(joint.rss, joint.points, joint.params),
    }
    for law, (var, dof) in noise.items():
        comparison[law]["noise_sd_log"] = math.sqrt(var)
        comparison[law]["noise_dof"] = dof
    return {
        "curves": curves_out,
        "joint": joint_out,
        "comparison": comparison,
        "noise": {k: {"var_log": v, "dof": d} for k, (v, d) in noise.items()},
        "noise_by_task": {
            law: {t: {"var_log": v, "sd_log": math.sqrt(v), "dof": d} for t, (v, d) in m.items()}
            for law, m in by_task.items()
        },
    }
