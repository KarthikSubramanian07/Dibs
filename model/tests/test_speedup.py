"""The speedup law, its special cases and the round model it is derived from."""

from __future__ import annotations

import math

import numpy as np
import pytest
from hypothesis import given
from hypothesis import strategies as st

from dibs_model import speedup as sp

sigmas = st.floats(0.0, 0.9)
kappas = st.floats(1e-6, 0.05)


def test_one_agent_has_capacity_one():
    assert float(sp.Usl(0.3, 0.01).capacity(1)) == 1.0


def test_no_contention_no_coherence_is_linear():
    assert np.allclose(sp.Usl(0.0, 0.0).capacity([1, 7, 64]), [1, 7, 64])


@given(sigmas, st.integers(1, 500))
def test_amdahl_is_the_special_case_without_coherence(sigma, n):
    assert float(sp.amdahl_capacity(n, sigma)) == pytest.approx(1.0 / (sigma + (1 - sigma) / n))
    assert float(sp.Usl(sigma, 0.0).capacity(n)) == float(sp.amdahl_capacity(n, sigma))


@given(sigmas, kappas)
def test_peak_is_a_maximum(sigma, kappa):
    usl = sp.Usl(sigma, kappa)
    peak = usl.peak_agents()
    assert peak >= 1.0
    best = float(usl.capacity(peak))
    for other in (peak * 0.9, peak * 1.1, peak + 1, max(1.0, peak - 1)):
        assert float(usl.capacity(other)) <= best + 1e-12
    assert usl.peak_capacity() == pytest.approx(best)


def test_without_coherence_there_is_no_peak():
    usl = sp.Usl(0.2, 0.0)
    assert usl.peak_agents() == math.inf
    assert usl.peak_capacity() == pytest.approx(5.0)
    assert sp.Usl(0.0, 0.0).peak_capacity() == math.inf


def test_parameters_are_validated():
    for sigma, kappa in ((-0.1, 0.0), (1.1, 0.0), (0.2, -1e-9)):
        with pytest.raises(ValueError):
            sp.Usl(sigma, kappa)
    with pytest.raises(ValueError):
        sp.CollisionCost(pair_probability=1.2, redo=1.0, serial_share=0.5)
    with pytest.raises(ValueError):
        sp.CollisionCost(pair_probability=0.1, redo=1.0, serial_share=1.5)


@given(st.floats(0.0, 0.5), st.floats(0.0, 0.2), st.floats(0.0, 2.0), st.floats(0.0, 1.0))
def test_round_model_with_pair_count_loss_is_the_usl(sigma0, c, redo, phi):
    cost = sp.CollisionCost(pair_probability=c, redo=redo, serial_share=phi)
    usl = sp.usl_from_collisions(sigma0, cost)
    n = np.arange(1, 65, dtype=float)
    mechanistic = sp.mechanistic_capacity(n, sigma0, sp.pair_count_loss(c), redo, phi)
    if sigma0 + cost.sigma <= 1.0:
        assert np.allclose(mechanistic, usl.capacity(n), rtol=1e-12)
    assert usl.kappa == pytest.approx(phi * redo * c / 2)


def test_round_time_by_hand():
    # 4 agents, 10 percent serial work, 2 lost changes each costing half a
    # task, all of it blocking: 1 + 0.1 * 3 + 2 * 0.5 = 2.3.
    def two_lost(agents):
        return np.full_like(agents, 2.0)

    assert float(sp.round_time(4, 0.1, two_lost, 0.5, 1.0)) == pytest.approx(2.3)
    # none of it blocking: the redo is shared by 4 agents: 1 + 0.3 + 1 / 4.
    assert float(sp.round_time(4, 0.1, two_lost, 0.5, 0.0)) == pytest.approx(1.55)


def test_fewer_lost_changes_than_pairs_means_more_capacity_than_the_usl():
    c, redo, phi = 0.05, 1.0, 1.0

    def saturating(agents):
        # at most one loss per agent beyond the first
        return np.minimum(c * agents * (agents - 1) / 2, agents - 1)

    n = np.arange(1, 200, dtype=float)
    assert np.all(
        sp.mechanistic_capacity(n, 0.1, saturating, redo, phi)
        >= sp.mechanistic_capacity(n, 0.1, sp.pair_count_loss(c), redo, phi) - 1e-12
    )


@given(sigmas, kappas, st.floats(1.0, 50.0))
def test_cutting_collisions_moves_the_peak_by_the_square_root(sigma, kappa, factor):
    before = sp.Usl(sigma, kappa)
    after = sp.with_fewer_collisions(before, factor)
    assert after.sigma == before.sigma
    assert after.peak_agents() == pytest.approx(
        max(1.0, math.sqrt(factor) * math.sqrt((1 - sigma) / kappa))
    )
    generous = sp.with_fewer_collisions(before, factor, collision_share_of_sigma=1.0)
    assert generous.sigma == pytest.approx(sigma / factor)
    n = np.arange(1, 100)
    assert np.all(after.capacity(n) >= before.capacity(n) - 1e-12)
    assert np.all(generous.capacity(n) >= after.capacity(n) - 1e-12)


@given(st.floats(0.0, 0.3), kappas, st.floats(0.0, 0.3), kappas)
def test_crossover_is_where_the_curves_meet(sigma_a, kappa_a, extra_sigma, kappa_b):
    a = sp.Usl(sigma_a, kappa_a)
    b = sp.Usl(sigma_a + extra_sigma, kappa_b)
    cross = sp.crossover_agents(a, b)
    if math.isfinite(cross) and cross > 1.0:
        assert float(a.capacity(cross)) == pytest.approx(float(b.capacity(cross)))
        assert float(b.capacity(cross * 2)) >= float(a.capacity(cross * 2))
    if kappa_b > kappa_a:
        assert cross == math.inf


def test_crossover_example():
    # Plain: little contention, real coherence cost. Coordinated: a gate
    # that adds 3 points of contention and removes nine tenths of the cost.
    plain = sp.Usl(0.05, 0.002)
    gated = sp.Usl(0.08, 0.0002)
    assert sp.crossover_agents(plain, gated) == pytest.approx(0.03 / 0.0018)
    assert sp.crossover_agents(gated, plain) == math.inf
    assert sp.crossover_agents(plain, sp.Usl(0.04, 0.002)) == 1.0


def test_implied_blocking_redo():
    assert sp.implied_blocking_redo(kappa=0.001, pair_probability=0.01) == pytest.approx(0.2)
    assert sp.implied_blocking_redo(0.001, 0.0) == math.inf
    assert sp.implied_blocking_redo(0.0, 0.0) == 0.0
