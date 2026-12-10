"""Checks of docs/paper/make_inputs.py against the repository's result files.

Run from the repository root:

    uv run --project model python -m pytest docs/paper/tests
"""

from __future__ import annotations

import importlib.util
import json
import threading
import time
from pathlib import Path

import pytest

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[2]


def fresh():
    """A new copy of make_inputs with empty number tables."""
    spec = importlib.util.spec_from_file_location("make_inputs_under_test", HERE.parent / "make_inputs.py")
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def pct(s: str) -> float:
    return float(s.rstrip("%"))


def test_read_json_waits_for_a_file_being_rewritten(tmp_path, monkeypatch):
    m = fresh()
    monkeypatch.setattr(m, "ROOT", tmp_path)
    p = tmp_path / "r.json"
    p.write_text("")
    body = json.dumps({"ok": 1})

    def write_later():
        time.sleep(0.2)
        p.write_text(body)

    t = threading.Thread(target=write_later)
    t.start()
    doc = m.read_json(p, tries=40, wait=0.05)
    t.join()
    assert doc == {"ok": 1}
    import hashlib

    assert m._HASH["r.json"] == hashlib.sha256(body.encode()).hexdigest()


def test_read_json_gives_up_on_a_broken_file(tmp_path, monkeypatch):
    m = fresh()
    monkeypatch.setattr(m, "ROOT", tmp_path)
    p = tmp_path / "bad.json"
    p.write_text("{")
    with pytest.raises(SystemExit):
        m.read_json(p, tries=2, wait=0)


def test_put_refuses_two_values_for_one_key():
    m = fresh()
    m.put("k", "1", "src", "field")
    m.put("k", "1", "src", "field")
    with pytest.raises(SystemExit):
        m.put("k", "2", "src", "field")


@pytest.fixture(scope="module")
def built():
    m = fresh()
    m.do_published(m.published())
    m.do_model()
    m.do_capacity()
    m.do_fleet_conflicts()
    m.do_replay()
    m.do_prereg()
    m.do_collide()
    m.do_tasksurface()
    return m


def test_every_number_is_a_string_without_long_dashes(built):
    for k, v in built.N.items():
        assert isinstance(v, str), k
        assert "—" not in v and "–" not in v, k


def test_repositories_sharing_a_name_get_distinct_keys(built):
    repos = [r["repo"] for r in built.TABLES["capacity"]]
    names = [r.split("/")[1] for r in repos]
    for r, name in zip(repos, names, strict=True):
        slug = name if names.count(name) == 1 else r.replace("/", "_")
        assert built.N[f"fleet.{slug}.topics"]


def test_fleet_conflict_shares_add_up(built):
    N = built.N
    if N.get("conflicts.status") != "returned":
        pytest.skip("conflicts.json not on disk")

    def num(k):
        return int(N[k].replace(",", ""))

    assert num("conflicts.real_conflicts_same_entity") + num("conflicts.real_conflicts_different_entities") == num(
        "conflicts.real_conflicts_parsed")
    for k in ("same", "cost"):
        assert pct(N[f"conflicts.{k}.lo"]) <= pct(N[f"conflicts.{k}"]) <= pct(N[f"conflicts.{k}.hi"])
    rows = built.TABLES["fleet_engines"]
    files = num("conflicts.eng.files")
    for r in rows:
        assert r["clean"] + r["conflict"] + r["error"] <= files
        assert r["match"] + r["differ"] <= r["clean"]


def test_collide_table_has_every_cell_and_every_verdict(built):
    N = built.N
    summary = json.loads((ROOT / "results/collide/summary.json").read_text())
    real = [c for c in summary["cells"] if not c.get("simulated")]
    assert len(built.TABLES["collide_cells"]) == len(real) == int(N["collide.cells"])
    total = sum(int(N[f"collide.v.{k}"]) for k in ("held", "failed", "inconclusive"))
    assert total == int(N["collide.v.total"]) == len(built.TABLES["collide_verdicts"])
    prereg = {r["metric"] for r in built.TABLES["prereg"]}
    assert {v["metric"] for v in built.TABLES["collide_verdicts"]} == prereg


def test_task_surface_rows_match_the_published_points(built):
    if built.N.get("ts.status") != "done":
        pytest.skip("task-surface summary not on disk")
    rows = {r["task"]: r for r in built.TABLES["tasksurface"]}
    assert set(rows) == {"NumPy", "SQLite", "SQLGlot", "Git"}
    assert rows["NumPy"]["speedup"] == built.N["pub.numpy.opus.32.speedup"] + "x"
