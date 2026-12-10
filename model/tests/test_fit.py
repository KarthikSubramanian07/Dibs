"""Fits, the rounding-consistent set and the published data file."""

from __future__ import annotations

import json
import math
import re

import numpy as np
import pytest
from hypothesis import given, settings
from hypothesis import strategies as st

from dibs_model import fit as ft
from dibs_model.speedup import Usl

TIMES = chr(0xD7)  # the multiplication sign the article prints after each number
SERIES, CAVEATS = ft.load_published()
MAX, POWER = SERIES


def test_every_published_number_appears_verbatim_in_its_quote():
    """Guards against a data point that the source does not contain."""
    raw = json.loads(ft.PUBLISHED_PATH.read_text(encoding="utf-8"))
    for series in raw["series"]:
        printed = [pt["printed"] for pt in series["points"]]
        found = re.findall(rf"\d+(?:\.\d+)?{TIMES}", series["quote"])
        assert found == printed, series["id"]
        for pt in series["points"]:
            assert pt["printed"] == f"{pt['speedup']}{TIMES}"
        assert series["source"] in raw["sources"]
    assert len(CAVEATS) >= 3


def test_published_series_are_what_the_article_prints():
    assert (MAX.agents, MAX.speedup) == ((1, 16, 32), (4.0, 17.0, 19.0))
    assert (POWER.agents, POWER.speedup) == ((1, 16, 32), (2.0, 7.0, 9.0))
    assert MAX.source["title"] == "Introducing Replit Missions"


params = st.tuples(st.floats(0.5, 20.0), st.floats(0.0, 0.9), st.floats(0.0, 0.01))


@given(params)
def test_fit_recovers_the_law_that_generated_the_data(truth):
    single, sigma, kappa = truth
    n = np.array([1.0, 2, 4, 8, 16, 32, 64])
    y = single * Usl(sigma, kappa).capacity(n)
    fit = ft.fit_usl(n, y, np.full(n.size, 0.05))
    assert fit.single == pytest.approx(single, rel=1e-6)
    assert fit.sigma == pytest.approx(sigma, abs=1e-6)
    assert fit.kappa == pytest.approx(kappa, abs=1e-7)
    assert fit.chi2 == pytest.approx(0.0, abs=1e-12)
    assert np.allclose(fit.predict(n), y)


@given(params)
def test_three_points_determine_the_law_exactly(truth):
    single, sigma, kappa = truth
    n = np.array([1.0, 16, 32])
    y = single * Usl(sigma, kappa).capacity(n)
    assert ft.solve_three_points(n, y) == pytest.approx((single, sigma, kappa), abs=1e-9)


def test_exact_solution_for_auto_max_by_hand():
    # 16 / (17 / 4) = 1 + 15 sigma + 240 kappa and 32 / (19 / 4) = 1 + 31 sigma + 992 kappa.
    single, sigma, kappa = ft.solve_three_points(MAX.agents, MAX.speedup)
    assert single == pytest.approx(4.0)
    assert 1 + 15 * sigma + 240 * kappa == pytest.approx(64 / 17)
    assert 1 + 31 * sigma + 992 * kappa == pytest.approx(128 / 19)
    assert sigma == pytest.approx(0.18357, abs=1e-5)
    assert kappa == pytest.approx(4.66e-5, rel=1e-2)


def test_auto_power_has_no_admissible_exact_solution():
    _, _, kappa = ft.solve_three_points(POWER.agents, POWER.speedup)
    assert kappa < 0
    fit = ft.fit_usl(POWER.agents, POWER.speedup, ft.relative_sd(POWER.speedup, 0.5))
    assert fit.kappa == 0.0
    assert 0.0 <= fit.sigma <= 1.0
    assert fit.chi2 > 0.0


def test_fixed_kappa_fit_and_profile():
    eps = ft.relative_sd(MAX.speedup, MAX.half_width)
    free = ft.fit_usl(MAX.agents, MAX.speedup, eps)
    pinned = ft.fit_usl(MAX.agents, MAX.speedup, eps, kappa=free.kappa)
    assert pinned.sigma == pytest.approx(free.sigma, abs=1e-9)
    assert pinned.kappa == pytest.approx(free.kappa)
    grid = np.concatenate([[0.0], np.logspace(-6, -1, 101)])
    chi2 = ft.profile_kappa(MAX.agents, MAX.speedup, eps, grid)
    assert chi2.min() >= free.chi2 - 1e-12
    low, high = ft.profile_interval(grid, chi2)
    # The data do not exclude kappa = 0, and do bound it from above.
    assert low == 0.0
    assert free.kappa < high < 0.01


def test_relative_sd_of_a_rounded_value():
    assert ft.relative_sd([4.0], 0.5)[0] == pytest.approx(0.5 / math.sqrt(3) / 4)
    assert ft.relative_sd([4.0], 0.0, extra=0.1)[0] == pytest.approx(0.1)


@pytest.mark.parametrize("series", SERIES, ids=lambda s: s.id)
def test_rounding_range_contains_the_central_law_and_respects_bounds(series):
    rng = ft.rounding_range(series.agents, series.speedup, series.half_width)
    central, slack = ft.minimax_usl(series.agents, series.speedup, series.half_width)
    assert rng.feasible
    assert slack <= 1.0
    for value, (low, high) in (
        (central.single, rng.single),
        (central.sigma, rng.sigma),
        (central.kappa, rng.kappa),
    ):
        assert low - 1e-7 <= value <= high + 1e-7
    assert rng.kappa[0] == 0.0
    assert rng.amdahl_feasible
    assert rng.peak_agents[1] == math.inf
    assert rng.peak_agents[0] > 16


@pytest.mark.parametrize("series", SERIES, ids=lambda s: s.id)
def test_every_law_in_the_range_rounds_to_the_published_numbers(series):
    """Sample the box, keep exact admissible solutions, check they sit inside the range."""
    rng = ft.rounding_range(series.agents, series.speedup, series.half_width)
    random = np.random.default_rng(0)
    y = np.array(series.speedup)
    kept = 0
    for _ in range(4000):
        sample = y + random.uniform(-series.half_width, series.half_width, size=3)
        single, sigma, kappa = ft.solve_three_points(series.agents, sample)
        if kappa < 0 or not 0 <= sigma <= 1:
            continue
        kept += 1
        assert rng.single[0] - 1e-6 <= single <= rng.single[1] + 1e-6
        assert rng.sigma[0] - 1e-6 <= sigma <= rng.sigma[1] + 1e-6
        assert kappa <= rng.kappa[1] + 1e-9
        assert math.sqrt((1 - sigma) / kappa) >= rng.peak_agents[0] - 1e-6
    assert kept > 0


@pytest.mark.parametrize("series", SERIES, ids=lambda s: s.id)
def test_envelope_passes_through_the_rounding_intervals(series):
    grid = np.array([1.0, 2, 8, 16, 32, 64, 128])
    low, high = ft.rounding_envelope(
        ft.USL_MODEL, series.agents, series.speedup, series.half_width, grid
    )
    assert np.all(low <= high + 1e-9)
    for n, y in zip(series.agents, series.speedup, strict=True):
        i = int(np.where(grid == n)[0][0])
        assert y - series.half_width - 1e-7 <= low[i]
        assert high[i] <= y + series.half_width + 1e-7
    central, _ = ft.minimax_usl(series.agents, series.speedup, series.half_width)
    prediction = central.predict(grid)
    assert np.all(low - 1e-6 <= prediction)
    assert np.all(prediction <= high + 1e-6)
    # Amdahl is a subset of the law, so its envelope is nested.
    a_low, a_high = ft.rounding_envelope(
        ft.AMDAHL_MODEL, series.agents, series.speedup, series.half_width, grid
    )
    assert np.all(a_low >= low - 1e-6)
    assert np.all(a_high <= high + 1e-6)


def test_minimax_slack_ranks_the_models():
    slack = {
        m.name: ft.minimax_fit(m, MAX.agents, MAX.speedup, MAX.half_width).slack for m in ft.MODELS
    }
    assert slack["usl"] == pytest.approx(0.0, abs=1e-9)
    assert slack["amdahl"] < 0.1
    assert slack["power-search"] > 1.0
    # A model with more freedom never fits worse.
    assert slack["usl"] <= slack["amdahl"] + 1e-9
    infeasible = ft.minimax_fit(ft.POWER_MODEL, MAX.agents, MAX.speedup, MAX.half_width)
    assert not infeasible.feasible
    low, high = ft.rounding_envelope(ft.POWER_MODEL, MAX.agents, MAX.speedup, 0.5, [64.0])
    assert math.isnan(low[0]) and math.isnan(high[0])


@given(st.floats(1.0, 10.0), st.floats(0.05, 2.0))
@settings(max_examples=30)
def test_minimax_recovers_an_exact_log_law(single, beta):
    n = np.array([1.0, 16, 32])
    y = single * (1 + beta * np.log(n))
    fit = ft.minimax_fit(ft.LOG_MODEL, n, y, 0.25)
    assert fit.slack == pytest.approx(0.0, abs=1e-7)
    assert fit.params[0] == pytest.approx(single, rel=1e-6)


def test_propagation_is_seeded_and_respects_constraints():
    grid = np.array([1.0, 16, 32, 128])
    a = ft.propagate(MAX.agents, MAX.speedup, 0.5, 0.1, draws=300, seed=5, grid=grid)
    b = ft.propagate(MAX.agents, MAX.speedup, 0.5, 0.1, draws=300, seed=5, grid=grid)
    assert np.array_equal(a.kappa, b.kappa)
    assert np.all(a.kappa >= 0) and np.all((a.sigma >= 0) & (a.sigma <= 1))
    assert a.curves.shape == (300, 4)
    assert np.allclose(a.curves[:, 0], a.single)
    peaks = a.peak_agents
    assert np.all(np.isinf(peaks[a.kappa == 0]))
    low, mid, high = a.quantiles(peaks)
    assert low <= mid <= high


def test_more_noise_means_wider_intervals():
    grid = np.array([128.0])
    widths = []
    for extra in (0.0, 0.1, 0.2):
        ens = ft.propagate(MAX.agents, MAX.speedup, 0.5, extra, draws=1500, seed=1, grid=grid)
        low, _, high = ens.quantiles(ens.curves[:, 0])
        widths.append(high - low)
    assert widths[0] < widths[1] < widths[2]


def test_rounding_only_ensemble_stays_inside_the_exact_range():
    rng = ft.rounding_range(MAX.agents, MAX.speedup, 0.5)
    ens = ft.propagate(MAX.agents, MAX.speedup, 0.5, 0.0, draws=1500, seed=2, grid=[64.0])
    exact = ens.kappa > 0  # resamples whose exact solution was admissible
    assert exact.any()
    assert ens.kappa[exact].max() <= rng.kappa[1] + 1e-9
    assert ens.sigma[exact].min() >= rng.sigma[0] - 1e-6
