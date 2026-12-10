"""The 96 published points, the three laws, and the ownership prediction."""

from __future__ import annotations

import math

import numpy as np
import pytest

from dibs_model import frontier as fr
from dibs_model import report
from dibs_model.replay import EXAMPLE_PATH

CURVES = fr.load_frontier()
BY_ID = {c.id: c for c in CURVES}


def test_the_dataset_is_four_tasks_by_six_models_by_four_sizes():
    assert len(CURVES) == 24
    assert {c.task for c in CURVES} == set(fr.TASKS)
    assert len({c.model_key for c in CURVES}) == 6
    for c in CURVES:
        assert tuple(c.agents) == fr.SIZES
        assert np.all(c.speedup > 0) and np.all(c.cost > 0)


def test_values_quoted_in_the_docs_are_the_ones_in_the_file():
    git, numpy_ = BY_ID["git/opus"], BY_ID["numpy/opus"]
    assert list(git.speedup) == [1.269058, 1.297803, 1.320869, 1.287441]
    assert list(git.cost) == [5.25, 67.63, 122.93, 202.75]
    assert list(numpy_.speedup) == [3.66, 15.32, 18.11, 18.92]
    assert BY_ID["numpy/astra62"].speedup[-1] == 6.53


CHART = (
    "o={numpy:{title:`NumPy`,subtitle:`Quantile`,digits:2,series:{opus:{speedup:[3.66,15.32,"
    "18.11,18.92],cost:[15.14,94.75,91.1,161.53]}}},git:{title:`Git`,subtitle:`x`,series:{"
    "opus:{speedup:[1.269058,1.297803,1.320869,1.287441],cost:[5.25,67.63,122.93,202.75]}}}}"
)


def test_chart_bundle_parser_reads_every_series():
    parsed = fr.parse_chart_js(CHART)
    assert parsed[("git", "opus")][1] == [5.25, 67.63, 122.93, 202.75]
    assert parsed[("numpy", "opus")][0][0] == 3.66


def test_verification_reports_differences_and_missing_series():
    curves = [BY_ID["numpy/opus"], BY_ID["git/opus"]]
    assert fr.verify_against_chart(curves, CHART) == []
    problems = fr.verify_against_chart(curves, CHART.replace("202.75", "202.76"))
    assert problems == [
        "git/opus: cost [5.25, 67.63, 122.93, 202.75] != chart [5.25, 67.63, 122.93, 202.76]"
    ]
    assert any(
        "not in the chart" in p for p in fr.verify_against_chart([BY_ID["sqlite/opus"]], CHART)
    )


@pytest.mark.parametrize(("single", "sigma", "kappa"), [(2.0, 0.1, 0.002), (5.0, 0.6, 0.0)])
def test_fit_recovers_exact_parameters(single, sigma, kappa):
    n = np.array(fr.SIZES, dtype=float)
    y = single * fr.capacity(n, sigma, kappa)
    f = fr.fit_curve(n, y, "usl")
    assert f.single == pytest.approx(single, rel=1e-5)
    assert f.sigma == pytest.approx(sigma, abs=1e-5)
    assert f.kappa == pytest.approx(kappa, abs=1e-6)
    assert f.rss < 1e-12


def test_amdahl_has_no_coherence_and_cannot_fit_a_decline_exactly():
    c = BY_ID["numpy/astra62"]
    a = fr.fit_curve(c.agents, c.speedup, "amdahl")
    u = fr.fit_curve(c.agents, c.speedup, "usl")
    assert a.kappa == 0.0
    assert u.kappa > 0.0
    assert u.rss < a.rss


def test_profile_grid_reaches_the_cap_even_for_a_zero_estimate():
    grid = fr._grid_around(1e-40, fr.KAPPA_MAX)
    assert grid[0] == 0.0 and grid[-1] == fr.KAPPA_MAX
    assert np.max(np.diff(np.log10(grid[1:]))) < 0.5


def test_held_values_are_respected():
    c = BY_ID["git/opus"]
    f = fr.fit_curve(c.agents, c.speedup, "usl", {"kappa": 0.01})
    assert f.kappa == 0.01


def test_interval_verdicts():
    grid = np.linspace(0, 1, 11)
    assert fr.interval_from_profile(grid, (grid - 0.5) ** 2 * 1000, 0, 1)["verdict"] == (
        "identified"
    )
    assert fr.interval_from_profile(grid, grid * 1000, 0, 1)["verdict"] == "upper bound only"
    assert fr.interval_from_profile(grid, (1 - grid) * 1000, 0, 1)["verdict"] == (
        "lower bound only"
    )
    assert fr.interval_from_profile(grid, np.zeros(11), 0, 1)["verdict"] == "not identified"


def test_joint_fit_recovers_a_factorised_coherence_term():
    """Four synthetic curves whose kappa is beta[model] * gamma[task]."""
    n = np.array(fr.SIZES, dtype=float)
    beta, gamma = {"m1": 0.004, "m2": 0.001}, {"git": 1.0, "numpy": 0.25}
    curves = []
    for task in ("numpy", "git"):
        for m in ("m1", "m2"):
            y = 2.0 * fr.capacity(n, 0.2, beta[m] * gamma[task])
            curves.append(fr.Curve(task, "", m, m, n, y, np.ones(4)))
    fit = fr.fit_joint(curves)
    assert fit.rss < 1e-10
    assert fit.gamma["numpy"] == pytest.approx(0.25, rel=1e-3)
    assert fit.beta["m1"] == pytest.approx(0.004, rel=1e-3)


def test_cost_table():
    rows = {(r["curve"], r["agents"]): r for r in fr.cost_table(CURVES)}
    solo, team = rows[("git/opus", 1)], rows[("git/opus", 32)]
    assert solo["dollars_per_x"] == pytest.approx(5.25 / 1.269058)
    assert team["cost_over_solo"] == pytest.approx(202.75 / 5.25)
    assert team["marginal_dollars_per_unit_gain"] == pytest.approx(
        (202.75 - 5.25) / (1.287441 - 1.269058)
    )
    assert solo["marginal_dollars_per_unit_gain"] is None
    assert solo["dollars_per_unit_gain"] == pytest.approx(5.25 / 0.269058)
    # GPT-6 Luna on Git made the code slower: there is no gain to price.
    assert rows[("git/luna", 1)]["dollars_per_unit_gain"] is None
    # GPT-6.2 Astra on NumPy got worse with 32 agents: no marginal price for a loss.
    assert rows[("numpy/astra62", 32)]["marginal_dollars_per_unit_gain"] is None


def test_prediction_is_labelled_and_neutral_when_overlap_does_not_change():
    c = BY_ID["git/astra62"]
    same = fr.Overlap(0.3, 0.25, 0.35, "test")
    out = fr.ownership_prediction(c, same, same, noise_var=0.01, draws=50)
    assert out["label"] == "MODEL PREDICTION, not a measurement"
    for a, b in zip(out["regimes"]["file"], out["regimes"]["function_cautious"], strict=True):
        assert a["speedup"] == pytest.approx(b["speedup"])
        assert a["lo"] <= a["speedup"] * 1.5


def test_fewer_collisions_never_predict_a_slower_team():
    c = BY_ID["git/astra62"]
    out = fr.ownership_prediction(
        c,
        fr.Overlap(0.3, 0.25, 0.35, "t"),
        fr.Overlap(0.12, 0.1, 0.15, "t"),
        noise_var=0.01,
        draws=50,
    )
    assert out["reduction_R"] == pytest.approx(0.4)
    for f, cau, gen in zip(
        *(out["regimes"][k] for k in ("file", "function_cautious", "function_generous")),
        strict=True,
    ):
        assert f["speedup"] <= cau["speedup"] + 1e-12 <= gen["speedup"] + 2e-12
    assert out["implied_phi_r"]["estimate"] == pytest.approx(2 * out["fit"]["kappa"] / 0.3)


def test_synthetic_replay_input_is_stamped_synthetic():
    ov = report.overlaps_from_replay(EXAMPLE_PATH, "synthetic-example")
    assert ov["synthetic"] is True
    assert ov["file"].p == pytest.approx(255 / 4000)
    assert ov["function"].p == pytest.approx(149 / 4000)
    assert "n=2" in ov["file"].source


def test_prediction_block_without_replay_is_pending_and_conditional(tmp_path):
    block = report.prediction_block(CURVES, 0.01, tmp_path / "missing.json", "git", draws=10)
    assert block["status"].startswith("pending")
    rows = block["conditional_on_assumed_R"]["curves"]["git/opus"]
    assert rows[0]["assumed_R"] == 1.0
    assert "CONDITIONAL" in block["conditional_on_assumed_R"]["label"]


def test_prediction_block_with_synthetic_replay_says_so():
    block = report.prediction_block(CURVES, 0.01, EXAMPLE_PATH, "synthetic-example", draws=10)
    assert block["synthetic"] is True
    assert block["status"] == "synthetic input, for tests only"
    assert len(block["curves"]) == 6
    assert all(math.isfinite(c["reduction_R"]) for c in block["curves"])
