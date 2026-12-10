"""Agent capacity: closed forms, the Monte Carlo check and the readers."""

from __future__ import annotations

import json
import math

import numpy as np
import pytest

from dibs_model import capacity as cap
from dibs_model import collisions as col
from dibs_model import montecarlo as mc


def test_closed_forms_by_hand() -> None:
    q = 0.1
    assert cap.pairs(8) == 28
    assert cap.expected_pairs(q, 8) == pytest.approx(2.8)
    assert cap.any_collision(q, 8) == pytest.approx(1 - 0.9**28)
    assert cap.any_collision(q, 1) == 0.0
    # M = ln 0.5 / ln 0.9 = 6.58 pairs: N = 4 has 6 pairs, N = 5 has 10.
    assert cap.tolerated_pairs(q, 0.5) == pytest.approx(math.log(0.5) / math.log(0.9))
    assert cap.capacity(q, 0.5) == 4
    assert cap.capacity(0.0, 0.5) is None
    assert cap.capacity(1.0, 0.5) == 1


@pytest.mark.parametrize("q", [1e-4, 0.003, 0.05, 0.3, 0.9])
@pytest.mark.parametrize("theta", [0.1, 0.5])
def test_capacity_is_the_largest_team_under_theta(q: float, theta: float) -> None:
    n = cap.capacity(q, theta)
    assert n is not None and n >= 1
    assert cap.any_collision(q, n) <= theta
    assert cap.any_collision(q, n + 1) > theta


def test_closed_form_matches_the_simulator_on_uniform_footprints() -> None:
    """Uniform units, fixed footprints: pairs are nearly independent and the closed form holds."""
    p = np.ones(400)
    k = 3
    q = col.any_collision_fixed(p, k, 2)  # exact pair overlap
    for theta in (0.1, 0.5):
        n = cap.capacity(q, theta)
        assert n is not None
        for agents in (n, n + 1):
            stats = mc.simulate(seed=agents, p=p, agents=agents, k=k, trials=20_000)
            closed = cap.any_collision(q, agents)
            assert abs(stats.any_collision.value - closed) < 0.02
            # Expected colliding pairs is exact by linearity.
            assert stats.colliding_pairs.contains(cap.expected_pairs(q, agents))
        lo = mc.simulate(seed=1, p=p, agents=n, k=k, trials=20_000).any_collision
        hi = mc.simulate(seed=2, p=p, agents=n + 1, k=k, trials=20_000).any_collision
        assert lo.low <= theta + 0.01
        assert hi.high >= theta - 0.01


def test_closed_form_overstates_collisions_with_hot_spots() -> None:
    """Independent inclusions with hot spots: the closed form is an upper bound (Harris)."""
    q_units = col.inclusion_probability(col.zipf_weights(300, 1.2), 4.0)
    q = col.pair_collision(q_units)
    for n in (3, 5, 8, 16):
        exact = float(col.any_collision(q_units, n))
        assert exact <= cap.any_collision(q, n) + 1e-12
    # So the closed-form capacity never exceeds the exact one.
    exact_n = max(n for n in range(1, 200) if float(col.any_collision(q_units, n)) <= 0.5)
    assert cap.capacity(q, 0.5) <= exact_n


def _collide_doc(synthetic: bool = True) -> dict:
    def grain(p_adj: float, p_rnd: float) -> dict:
        return {
            "collisions": [
                {
                    "n": 2,
                    "trials": 1000,
                    "collided": int(p_adj * 1000),
                    "p": p_adj,
                    "lo": p_adj - 0.01,
                    "hi": p_adj + 0.01,
                },
                {"n": 8, "trials": 1000, "collided": 600, "p": 0.6, "lo": 0.57, "hi": 0.63},
            ],
            "pair_adjacent": {
                "n": 2,
                "trials": 1000,
                "collided": int(p_adj * 1000),
                "p": p_adj,
                "lo": p_adj - 0.01,
                "hi": p_adj + 0.01,
            },
            "pair_random": {
                "pairs": 1000,
                "overlapped": int(p_rnd * 1000),
                "p": p_rnd,
                "lo": p_rnd - 0.005,
                "hi": p_rnd + 0.005,
            },
            "units": 100,
            "effective_units": 50.0,
            "mean_footprint": 2.0,
        }

    return {
        "schema": "dibs-replay/v1",
        "synthetic": synthetic,
        "repo": "toy",
        "provenance": {"command": "test", "repo_head": "abc"},
        "collide": {
            "topics": 1000,
            "span": ["2020", "2021"],
            "granularities": {"file": grain(0.1, 0.05), "function": grain(0.05, 0.02)},
        },
    }


def test_reads_a_collision_file_and_a_fleet_summary(tmp_path) -> None:
    one = tmp_path / "toy.collide.json"
    one.write_text(json.dumps(_collide_doc()))
    fleet = tmp_path / "summary.json"
    other = _collide_doc() | {"repo": "toy2"}
    fleet.write_text(json.dumps({"repositories": [_collide_doc(), other]}))
    [r] = cap.read_overlaps(one)
    assert r.synthetic is True and r.repo == "toy"
    assert r.grains["file"].adjacent.p == 0.1
    assert r.grains["function"].random.p == 0.02
    assert [x.repo for x in cap.read_overlaps(fleet)] == ["toy", "toy2"]
    table = cap.repo_table(r)
    assert table["function_over_file"] == 0.5
    assert table["grains"]["file"]["headline"]["capacity"]["50%"]["agents"] == 4
    measured = table["grains"]["file"]["measured_windows"]["capacity"]["50%"]
    assert measured == {"at_least": 2, "below": 8, "note": measured["note"]}


def test_build_records_what_it_could_not_read(tmp_path) -> None:
    bad = tmp_path / "bad.json"
    bad.write_text(json.dumps({"hello": 1}))
    good = tmp_path / "toy.collide.json"
    good.write_text(json.dumps(_collide_doc()))
    doc = cap.build([good, bad], [])
    assert len(doc["repositories"]) == 1
    assert doc["skipped"][0]["source"].endswith("bad.json")
    assert doc["label"].startswith("DERIVED")


def test_reads_the_synthetic_model_input() -> None:
    from dibs_model.replay import EXAMPLE_PATH

    [r] = cap.read_overlaps(EXAMPLE_PATH)
    assert r.synthetic is True
    assert set(r.grains) == {"file", "function"}
    assert r.grains["file"].adjacent is not None
