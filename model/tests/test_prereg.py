"""The pre-registration: numbers from the model, and no silent rewrite."""

from __future__ import annotations

import json
from pathlib import Path

import pytest

from dibs_model import prereg

SOURCE = prereg.SOURCE
needs_source = pytest.mark.skipif(not SOURCE.exists(), reason="no Git collision file")


def _collide(tmp_path: Path) -> Path:
    files = {f"xdiff/{f}": i + 1 for i, f in enumerate(prereg.EDITABLE)}
    funcs = {f"xdiff/xutils.c#fn:f{i}": 10 - i for i in range(10)}
    funcs["other/a.c#fn:g"] = 99
    doc = {
        "collide": {
            "granularities": {
                "file": {"unit_touches": files | {"other/a.c": 50}},
                "function": {"unit_touches": funcs},
            }
        }
    }
    path = tmp_path / "toy.collide.json"
    path.write_text(json.dumps(doc))
    return path


def test_weights_keep_only_the_editable_files(tmp_path: Path) -> None:
    w = prereg.xdiff_weights(_collide(tmp_path))
    assert len(w["file"]) == 15
    assert "other/a.c#fn:g" not in w["function"]
    assert len(w["function"]) == 10


def test_model_numbers_order(tmp_path: Path) -> None:
    m = prereg.model_numbers(_collide(tmp_path))
    for s in ("history", "hot_path"):
        for g in ("file", "function"):
            at = m[s][g]["at"]
            assert at["8"]["agents_losing_first_wins"] > at["4"]["agents_losing_first_wins"]
            assert 0.0 < m[s][g]["pair_overlap_q"] < 1.0
    # Squaring the weights concentrates them.
    assert m["hot_path"]["file"]["effective_units"] < m["history"]["file"]["effective_units"]


def test_refuses_to_overwrite(tmp_path: Path) -> None:
    out = tmp_path / "prereg.json"
    out.write_text("{}")
    assert prereg.main(["--out", str(out)]) == 1
    assert out.read_text() == "{}"


@needs_source
def test_recorded_prediction_is_labeled_and_falsifiable() -> None:
    doc = prereg.build([])
    assert doc["label"].startswith("PREDICTION recorded before the experiment")
    metrics = [p["metric"] for p in doc["predictions"]]
    for m in ("conflicts", "rejected landings", "wasted spend", "blocked time"):
        assert m in metrics
    assert all(p["counts_against"] for p in doc["predictions"])
