"""Formula against simulation, across a grid, with stated tolerances.

Each cell of the grid simulates 20,000 teams with a fixed seed. An exact
formula must fall inside the simulation's confidence interval at z = 4
(about 6 in 100,000 per comparison if the formula is right). The seeds are
fixed, so the test is deterministic: it either always passes or always fails.
"""

from __future__ import annotations

import itertools

import numpy as np
import pytest

from dibs_model import collisions as col
from dibs_model import montecarlo as mc

Z = 4.0
TRIALS = 20_000

DISTRIBUTIONS = {
    "uniform": col.zipf_weights(2000, 0.0),
    "zipf-0.8": col.zipf_weights(2000, 0.8),
    "zipf-1.2": col.zipf_weights(2000, 1.2),
}
GRID = list(itertools.product(DISTRIBUTIONS, (1, 3), (2, 4, 8, 16)))


@pytest.mark.parametrize(("name", "k", "n"), GRID)
def test_poisson_sizes_match_the_product_formulas(name, k, n):
    p = DISTRIBUTIONS[name]
    sim = mc.simulate(
        seed=1000 + n + 10 * k, p=p, agents=n, k=k, trials=TRIALS, sizes="poisson", z=Z
    )
    q = col.inclusion_probability(p, k, sizes="poisson")
    assert sim.any_collision.contains(float(col.any_collision(q, n)))
    assert sim.conflicted_fraction.contains(float(col.conflicted_fraction(q, n)))
    assert sim.colliding_pairs.contains(
        float(col.expected_colliding_pairs(col.pair_collision(q), n))
    )


@pytest.mark.parametrize(("name", "k", "n"), GRID)
def test_fixed_sizes_match_the_exact_recursion(name, k, n):
    p = DISTRIBUTIONS[name]
    sim = mc.simulate(seed=2000 + n + 10 * k, p=p, agents=n, k=k, trials=TRIALS, sizes="fixed", z=Z)
    assert sim.any_collision.contains(col.any_collision_fixed(p, k, n))
    pair = col.any_collision_fixed(p, k, 2)
    assert sim.colliding_pairs.contains(float(col.expected_colliding_pairs(pair, n)))


@pytest.mark.parametrize(("name", "k", "n"), GRID)
def test_birthday_law_error_is_within_its_stated_budget(name, k, n):
    """The first-order law is an approximation. Its error has a formula too."""
    p = DISTRIBUTIONS[name]
    q = col.inclusion_probability(p, k, sizes="poisson")
    exact = float(col.any_collision(q, n))
    law = float(
        col.any_collision_poisson(col.pair_collision_first_order(k, col.effective_units(p)), n)
    )
    # Two sources of error, both bounded: the Poisson step (Chen-Stein) and
    # the first-order pair probability (at most the union bound's overshoot).
    pair_gap = col.pair_collision_first_order(k, col.effective_units(p)) - col.pair_collision(q)
    assert pair_gap >= -1e-12
    budget = col.poisson_error_bound(q, n) + n * (n - 1) / 2 * pair_gap
    assert abs(law - exact) <= budget + 1e-12


def test_birthday_law_is_tight_when_no_unit_is_hot():
    # n * q_max = 16 * 0.0015 is small: the law should be within 2 percent.
    p = DISTRIBUTIONS["uniform"]
    for n in (2, 4, 8, 16):
        q = col.inclusion_probability(p, 3)
        exact = float(col.any_collision(q, n))
        law = float(col.any_collision_poisson(col.pair_collision_first_order(3, 2000.0), n))
        assert law == pytest.approx(exact, rel=0.02)


def test_same_seed_same_result():
    p = DISTRIBUTIONS["zipf-0.8"]
    a = mc.simulate(seed=7, p=p, agents=6, k=2, trials=3000)
    b = mc.simulate(seed=7, p=p, agents=6, k=2, trials=3000)
    c = mc.simulate(seed=8, p=p, agents=6, k=2, trials=3000)
    assert a == b
    assert a != c


def test_pair_matrix_on_a_hand_made_case():
    # Trial 0: agents 0 and 2 share unit 5. Trial 1: nobody shares anything,
    # and agent 1 has an empty footprint.
    fp = mc.Footprints(
        trials=2,
        agents=3,
        trial=np.array([0, 0, 0, 0, 1, 1, 1]),
        agent=np.array([0, 0, 1, 2, 0, 2, 2]),
        unit=np.array([5, 9, 7, 5, 5, 6, 6]),
    )
    pairs = mc.pair_matrix(fp)
    expected = np.zeros((2, 3, 3), dtype=bool)
    expected[0, 0, 2] = expected[0, 2, 0] = True
    assert np.array_equal(pairs, expected)
    assert list(mc.first_wins_losses(pairs)) == [1, 0]


def test_first_wins_loses_at_most_one_per_colliding_pair_and_keeps_one():
    fp = mc.sample_footprints(
        np.random.default_rng(3), col.zipf_weights(50, 1.0), np.full((4000, 8), 2)
    )
    pairs = mc.pair_matrix(fp)
    lost = mc.first_wins_losses(pairs)
    assert np.all(lost <= pairs.sum(axis=(1, 2)) // 2)
    assert np.all(lost <= 7)
    assert np.all((lost > 0) == pairs.any(axis=(1, 2)))


def test_three_agents_on_one_unit_are_three_pairs_but_two_losses():
    fp = mc.Footprints(1, 3, np.zeros(3, dtype=int), np.arange(3), np.zeros(3, dtype=int))
    pairs = mc.pair_matrix(fp)
    assert pairs.sum() // 2 == 3
    assert list(mc.first_wins_losses(pairs)) == [2]


def test_measured_sizes_are_resampled():
    rng = np.random.default_rng(0)
    counts = mc.draw_counts(rng, 5000, 4, k=0, sizes=[1, 1, 1, 7])
    assert set(np.unique(counts)) == {1, 7}
    assert counts.mean() == pytest.approx(2.5, abs=0.1)
    with pytest.raises(ValueError):
        mc.draw_counts(rng, 10, 2, k=2.5, sizes="fixed")


def test_wilson_interval_stays_in_range():
    assert mc.wilson_interval(0, 100)[0] == 0.0
    assert mc.wilson_interval(100, 100)[1] == pytest.approx(1.0)
    low, high = mc.wilson_interval(50, 100)
    assert low < 0.5 < high


class TestFilesToFunctions:
    """Clustered changes seen at two granularities, against the flat law."""

    file_p = col.zipf_weights(300, 0.9)
    within = tuple(
        col.zipf_weights(int(m), 0.7) for m in np.random.default_rng(11).integers(4, 60, size=300)
    )
    files_per_change, functions_per_file, agents = 2, 2, 6

    @pytest.fixture(scope="class")
    @classmethod
    def stats(cls):
        files, functions = mc.sample_two_level(
            np.random.default_rng(12),
            cls.file_p,
            cls.within,
            40_000,
            cls.agents,
            cls.files_per_change,
            cls.functions_per_file,
        )
        return mc.collision_stats(files, z=Z), mc.collision_stats(functions, z=Z)

    def test_function_ids_stay_inside_their_file(self):
        files, functions = mc.sample_two_level(
            np.random.default_rng(5), self.file_p, self.within, 200, 3, 2, 3
        )
        edges = np.concatenate([[0], np.cumsum([len(w) for w in self.within])])
        parent = np.repeat(files.unit, 3)
        assert np.all(functions.unit >= edges[parent])
        assert np.all(functions.unit < edges[parent + 1])

    def test_file_level_matches_the_exact_fixed_model(self, stats):
        file_stats, _ = stats
        exact = col.any_collision_fixed(self.file_p, self.files_per_change, self.agents)
        assert file_stats.any_collision.contains(exact)

    def test_reduction_factor(self, stats):
        file_stats, function_stats = stats
        measured = file_stats.colliding_pairs.value / function_stats.colliding_pairs.value
        gain = col.refinement_gain(self.file_p, self.within)
        first_order = col.collision_reduction(gain, self.functions_per_file)
        refined = col.two_level_reduction(self.file_p, self.within, self.functions_per_file)
        # G / rho^2 is the conservative estimate. The refined factor, which
        # is first order only in the chance of meeting in a file, is within
        # 8 percent of the clustered simulation.
        assert first_order <= measured
        assert measured == pytest.approx(refined, rel=0.08)

    def test_flat_law_is_an_upper_bound_at_function_level(self, stats):
        _, function_stats = stats
        flat = col.function_probabilities(self.file_p, self.within)
        k = self.files_per_change * self.functions_per_file
        law = col.pair_collision_first_order(k, col.effective_units(flat))
        pairs = self.agents * (self.agents - 1) / 2
        measured = function_stats.colliding_pairs.value / pairs
        assert measured <= law
        # and the refined two-level value is within 8 percent
        file_pair = col.any_collision_fixed(self.file_p, self.files_per_change, 2)
        refined = file_pair / col.two_level_reduction(
            self.file_p, self.within, self.functions_per_file
        )
        assert measured == pytest.approx(refined, rel=0.08)
