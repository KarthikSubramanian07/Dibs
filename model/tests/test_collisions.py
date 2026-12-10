"""The closed forms against brute-force enumeration, classical results and each other."""

from __future__ import annotations

import itertools
import math

import numpy as np
import pytest
from hypothesis import given, settings
from hypothesis import strategies as st

from dibs_model import collisions as col

weights = st.lists(st.floats(0.01, 10.0), min_size=2, max_size=8).map(np.array)


def brute_force_fixed(p: np.ndarray, k: int, n: int) -> float:
    """Enumerate every sequence of n * k draws and sum the colliding ones."""
    total = 0.0
    for seq in itertools.product(range(p.size), repeat=n * k):
        sets = [set(seq[a * k : (a + 1) * k]) for a in range(n)]
        if any(sets[a] & sets[b] for a in range(n) for b in range(a + 1, n)):
            total += math.prod(p[i] for i in seq)
    return total


def brute_force_independent(q: np.ndarray, n: int) -> tuple[float, float]:
    """Enumerate every footprint of every agent. Returns (any collision, mean pairs)."""
    any_collision = 0.0
    mean_pairs = 0.0
    footprints = list(itertools.product([0, 1], repeat=q.size))
    for team in itertools.product(footprints, repeat=n):
        prob = math.prod(q[i] if fp[i] else 1.0 - q[i] for fp in team for i in range(q.size))
        pairs = sum(
            any(x and y for x, y in zip(team[a], team[b], strict=True))
            for a in range(n)
            for b in range(a + 1, n)
        )
        any_collision += prob * (pairs > 0)
        mean_pairs += prob * pairs
    return any_collision, mean_pairs


def test_effective_units_uniform_and_concentrated():
    assert col.effective_units(np.ones(50)) == pytest.approx(50.0)
    assert col.effective_units([1.0, 0.0, 0.0]) == pytest.approx(1.0)
    # Two equally hot units and nothing else behave like a two-unit codebase.
    assert col.effective_units([5.0, 5.0]) == pytest.approx(2.0)


@given(weights)
def test_effective_units_bounds(w):
    m_eff = col.effective_units(w)
    assert 1.0 - 1e-9 <= m_eff <= w.size + 1e-9
    assert m_eff >= 1.0 / col.normalize(w).max() - 1e-9


def test_normalize_rejects_bad_input():
    for bad in ([], [0.0, 0.0], [1.0, -1.0], [[1.0, 2.0]]):
        with pytest.raises(ValueError):
            col.normalize(bad)


def test_fixed_model_matches_classical_birthday():
    # 23 people, 365 days: the textbook value.
    assert col.any_collision_fixed(np.ones(365), 1, 23) == pytest.approx(0.507297, abs=1e-6)


@pytest.mark.parametrize(
    ("p", "k", "n"),
    [
        (col.zipf_weights(4, 1.0), 2, 3),
        (col.zipf_weights(5, 0.5), 1, 4),
        (np.array([0.5, 0.3, 0.2]), 3, 2),
        (col.zipf_weights(6, 2.0), 2, 2),
    ],
)
def test_fixed_model_matches_enumeration(p, k, n):
    assert col.any_collision_fixed(p, k, n) == pytest.approx(brute_force_fixed(p, k, n), abs=1e-12)


def test_fixed_model_single_draw_is_elementary_symmetric_polynomial():
    p = col.zipf_weights(9, 1.3)
    n = 4
    e_n = sum(math.prod(c) for c in itertools.combinations(p, n))
    assert col.any_collision_fixed(p, 1, n) == pytest.approx(1 - math.factorial(n) * e_n, abs=1e-12)


@pytest.mark.parametrize("n", [2, 3])
def test_independent_model_matches_enumeration(n):
    q = np.array([0.3, 0.2, 0.5, 0.1])
    any_collision, mean_pairs = brute_force_independent(q, n)
    assert float(col.any_collision(q, n)) == pytest.approx(any_collision, abs=1e-12)
    c2 = col.pair_collision(q)
    assert float(col.expected_colliding_pairs(c2, n)) == pytest.approx(mean_pairs, abs=1e-12)


def test_triple_and_conflicted_match_enumeration():
    q = np.array([0.3, 0.2, 0.5, 0.1])
    footprints = list(itertools.product([0, 1], repeat=q.size))
    both = 0.0
    either = 0.0
    for a, b, c in itertools.product(footprints, repeat=3):
        prob = math.prod(q[i] if fp[i] else 1.0 - q[i] for fp in (a, b, c) for i in range(4))
        ab = any(x and y for x, y in zip(a, b, strict=True))
        ac = any(x and y for x, y in zip(a, c, strict=True))
        both += prob * (ab and ac)
        either += prob * (ab or ac)
    assert col.triple_collision(q) == pytest.approx(both, abs=1e-12)
    assert float(col.conflicted_fraction(q, 3)) == pytest.approx(either, abs=1e-12)


def test_two_agents_reduce_to_pair_probability():
    q = col.inclusion_probability(col.zipf_weights(300, 1.0), 4)
    assert float(col.any_collision(q, 2)) == pytest.approx(col.pair_collision(q))
    assert float(col.conflicted_fraction(q, 2)) == pytest.approx(col.pair_collision(q))
    assert float(col.any_collision(q, 1)) == 0.0


def test_uniform_poisson_model_has_closed_form():
    m, k = 500, 3
    q = col.inclusion_probability(np.ones(m), k)
    assert col.pair_collision(q) == pytest.approx(1 - (1 - (1 - math.exp(-k / m)) ** 2) ** m)
    # and the first-order law is close when k^2 / M is small
    assert col.pair_collision(q) == pytest.approx(col.pair_collision_first_order(k, m), rel=0.02)


@given(weights, st.integers(1, 4))
def test_pair_bounds_bracket_the_exact_fixed_value(w, k):
    lower, upper = col.pair_collision_bounds_fixed(w, k)
    exact = col.any_collision_fixed(w, k, 2)
    assert lower - 1e-9 <= exact <= upper + 1e-9


@given(weights, st.floats(0.1, 3.0), st.integers(2, 12))
def test_chen_stein_bound_holds(w, k, n):
    q = col.inclusion_probability(w, k)
    exact = float(col.any_collision(q, n))
    poisson = float(col.any_collision_poisson(col.pair_collision(q), n))
    assert abs(exact - poisson) <= col.poisson_error_bound(q, n) + 1e-12


def test_second_order_beats_first_order_in_its_range():
    # Valid while n * q_max is well below one: here it is at most 0.23.
    p = col.zipf_weights(5000, 0.5)
    q = col.inclusion_probability(p, 2)
    for n in (4, 8, 16):
        exact = float(col.any_collision(q, n))
        first = float(col.any_collision_poisson(float(np.sum(q**2)), n))
        second = float(col.any_collision_second_order(q, n))
        assert abs(second - exact) < abs(first - exact)
    # far outside its range it declines to answer
    assert math.isnan(float(col.any_collision_second_order(q, 2000)))


@given(weights, st.floats(0.1, 3.0))
def test_collision_probability_grows_with_team_size(w, k):
    q = col.inclusion_probability(w, k)
    values = col.any_collision(q, np.arange(1, 20))
    assert np.all(np.diff(values) >= -1e-12)
    assert values[0] == 0.0


@given(weights, st.integers(2, 10))
def test_collision_probability_grows_with_footprint(w, n):
    small = float(col.any_collision(col.inclusion_probability(w, 0.5), n))
    large = float(col.any_collision(col.inclusion_probability(w, 1.5), n))
    assert large >= small - 1e-12


@given(weights, st.integers(1, 3), st.integers(2, 4))
@settings(max_examples=40)
def test_coarser_units_never_collide_less(w, k, n):
    # Merging the last two units maps every draw to a coarser unit, so any
    # collision at the fine grain is still a collision at the coarse grain.
    coarse = np.append(w[:-2], w[-2] + w[-1])
    assert col.any_collision_fixed(coarse, k, n) >= col.any_collision_fixed(w, k, n) - 1e-12
    assert col.effective_units(coarse) <= col.effective_units(w) + 1e-12


def test_birthday_scale_inverts_the_poisson_formula():
    m_eff, k = 800.0, 3.0
    n = col.agents_for_collision_probability(0.5, k, m_eff)
    c = col.pair_collision_first_order(k, m_eff)
    assert float(col.any_collision_poisson(c, n)) == pytest.approx(0.5)
    assert n == pytest.approx(0.5 + math.sqrt(2 * math.log(2) * m_eff) / k, rel=0.01)


hierarchy = st.lists(st.lists(st.floats(0.05, 5.0), min_size=1, max_size=6), min_size=1, max_size=6)


@given(hierarchy, st.data())
def test_refinement_identity(within, data):
    file_w = np.array(
        data.draw(st.lists(st.floats(0.05, 5.0), min_size=len(within), max_size=len(within)))
    )
    gain = col.refinement_gain(file_w, within)
    flat = col.function_probabilities(file_w, within)
    assert flat.sum() == pytest.approx(1.0)
    assert col.effective_units(flat) == pytest.approx(gain * col.effective_units(file_w))
    assert gain >= 1.0 - 1e-9
    assert gain <= max(len(w) for w in within) + 1e-9


def test_refinement_gain_special_cases():
    # Every file has m equally likely functions: the gain is m.
    assert col.refinement_gain([3.0, 1.0, 1.0], [np.ones(7)] * 3) == pytest.approx(7.0)
    # A hot file with one function caps the gain however rich the cold files are.
    gain = col.refinement_gain([0.9, 0.1], [np.ones(1), np.ones(1000)])
    assert gain == pytest.approx((0.81 + 0.01) / (0.81 + 0.01 / 1000))
    assert gain < 1.02
    assert col.collision_reduction(12.0, 2.0) == pytest.approx(3.0)


@given(hierarchy, st.integers(1, 3), st.data())
@settings(max_examples=50)
def test_first_order_reduction_is_a_lower_bound(within, rho, data):
    file_w = np.array(
        data.draw(st.lists(st.floats(0.05, 5.0), min_size=len(within), max_size=len(within)))
    )
    first_order = col.collision_reduction(col.refinement_gain(file_w, within), rho)
    refined = col.two_level_reduction(file_w, within, rho)
    assert refined >= first_order - 1e-9
    assert refined >= 1.0 - 1e-9


def test_two_level_reduction_one_function_per_file_is_no_reduction():
    assert col.two_level_reduction([2.0, 1.0], [np.ones(1), np.ones(1)], 2) == pytest.approx(1.0)
    # m equally likely functions, one touched per visit: the factor is m.
    assert col.two_level_reduction([2.0, 1.0], [np.ones(9), np.ones(9)], 1) == pytest.approx(9.0)


def test_inclusion_probability_modes():
    p = col.zipf_weights(20, 1.0)
    fixed = col.inclusion_probability(p, 3, sizes="fixed")
    poisson = col.inclusion_probability(p, 3, sizes="poisson")
    assert np.allclose(fixed, 1 - (1 - p) ** 3)
    assert np.allclose(poisson, 1 - np.exp(-3 * p))
    assert np.all(fixed >= poisson)
    with pytest.raises(ValueError):
        col.inclusion_probability(p, 3, sizes="other")
