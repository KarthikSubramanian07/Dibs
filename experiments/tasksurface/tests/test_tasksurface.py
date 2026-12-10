"""Tests for the task surface metrics, graph, verdict rule and code mapping.

    cd experiments/tasksurface && python3 -m unittest discover -s tests -v

No network, no upstream sources: everything runs on small hand-made inputs.
"""

from __future__ import annotations

import importlib.util
import itertools
import math
import random
import sys
import types
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent))

from tasksurface import metrics as M  # noqa: E402
from tasksurface.dynamic import map_code  # noqa: E402
from tasksurface.graph import Graph  # noqa: E402
from tasksurface.index import C_RESERVED, Unit, strip_c, strip_python  # noqa: E402
from tasksurface.verdict import decide, rounded_order  # noqa: E402

REPO = HERE.parents[2]


def load_model_capacity():
    """Load model/dibs_model/capacity.py with its frontier import stubbed.

    capacity.py imports ``.frontier`` (which needs NumPy and SciPy) only for
    a type used by its report code; the closed form does not touch it.
    """
    pkg = types.ModuleType("dibs_model")
    pkg.__path__ = [str(REPO / "model" / "dibs_model")]
    frontier = types.ModuleType("dibs_model.frontier")

    class Overlap:  # minimal stand-in for the dataclass
        def __init__(self, *a, **k):
            pass

    frontier.Overlap = Overlap
    sys.modules.setdefault("dibs_model", pkg)
    sys.modules.setdefault("dibs_model.frontier", frontier)
    spec = importlib.util.spec_from_file_location("dibs_model.capacity", REPO / "model" / "dibs_model" / "capacity.py")
    mod = importlib.util.module_from_spec(spec)
    sys.modules["dibs_model.capacity"] = mod
    spec.loader.exec_module(mod)
    return mod


def brute_q(na: int, nb: int, shared: int, k: int) -> float:
    """Enumerate every pair of edit sets (small sizes only)."""
    a = list(range(na))
    b = list(range(na - shared, na - shared + nb))
    ka, kb = min(k, na), min(k, nb)
    hit = tot = 0
    for ea in itertools.combinations(a, ka):
        sa = set(ea)
        for eb in itertools.combinations(b, kb):
            tot += 1
            hit += bool(sa.intersection(eb))
    return hit / tot


class TestClosedForm(unittest.TestCase):
    def test_capacity_matches_model(self):
        cap = load_model_capacity()
        for q in (1e-5, 0.000648, 0.0023, 0.0047, 0.01376, 0.05, 0.121, 0.3, 0.7):
            for theta in (0.1, 0.5):
                self.assertEqual(M.capacity(q, theta), cap.capacity(q, theta), (q, theta))

    def test_capacity_definition(self):
        for q in (0.001, 0.01, 0.121, 0.5):
            n = M.capacity(q, 0.5)
            self.assertLessEqual(M.any_collision(q, n), 0.5 + 1e-12)
            self.assertGreater(M.any_collision(q, n + 1), 0.5)

    def test_capacity_edges(self):
        self.assertIsNone(M.capacity(0.0))
        self.assertEqual(M.capacity(1.0), 1)
        with self.assertRaises(ValueError):
            M.tolerated_pairs(0.1, 1.0)


class TestCollision(unittest.TestCase):
    def test_q_pair_exact_against_enumeration(self):
        for na, nb, shared, k in [(5, 5, 5, 1), (5, 5, 2, 2), (6, 4, 3, 3), (7, 7, 0, 3), (4, 6, 4, 2), (3, 3, 3, 5)]:
            self.assertAlmostEqual(M.q_pair(na, nb, shared, k), brute_q(na, nb, shared, k), places=12)

    def test_q_pair_known_values(self):
        self.assertAlmostEqual(M.q_pair(100, 100, 100, 1), 0.01)
        self.assertEqual(M.q_pair(50, 50, 0, 3), 0.0)
        self.assertEqual(M.q_pair(3, 3, 3, 3), 1.0)
        with self.assertRaises(ValueError):
            M.q_pair(3, 3, 4, 1)

    def test_q_team_includes_same_workload_pairs(self):
        fp = {"a": set(range(10)), "b": set(range(10, 20))}
        self.assertEqual(M.q_diff(fp, 1), 0.0)
        self.assertAlmostEqual(M.q_team(fp, 1), (0.1 + 0.1) / 4)


class TestEffectiveWorkloads(unittest.TestCase):
    def test_identical_footprints_are_one_job(self):
        fp = {w: set(range(30)) for w in "abcde"}
        self.assertAlmostEqual(M.n_eff_jaccard(fp), 1.0)
        self.assertAlmostEqual(M.n_eff_spectral(fp), 1.0)
        self.assertAlmostEqual(M.n_eff_union(fp), 1.0)

    def test_disjoint_footprints_are_w_jobs(self):
        fp = {w: set(range(i * 10, i * 10 + 10)) for i, w in enumerate("abcd")}
        self.assertAlmostEqual(M.n_eff_jaccard(fp), 4.0)
        self.assertAlmostEqual(M.n_eff_spectral(fp), 4.0)
        self.assertAlmostEqual(M.n_eff_union(fp), 4.0)

    def test_bounds_on_random_footprints(self):
        rng = random.Random(7)
        for _ in range(50):
            w = rng.randint(2, 8)
            fp = {i: set(rng.sample(range(60), rng.randint(1, 40))) for i in range(w)}
            for f in (M.n_eff_jaccard, M.n_eff_spectral):
                v = f(fp)
                self.assertGreaterEqual(v, 1.0 - 1e-9)
                self.assertLessEqual(v, w + 1e-9)

    def test_small_cases(self):
        self.assertEqual(M.n_eff_jaccard({"a": {1}}), 1.0)
        self.assertEqual(M.n_eff_jaccard({}), 0.0)
        self.assertEqual(M.n_eff_union({}), 0.0)
        self.assertAlmostEqual(M.n_eff_jaccard({"a": {1, 2}, "b": {2, 3}}), 2 / (1 + 1 / 3))

    def test_set_measures(self):
        a, b = {1, 2, 3, 4}, {3, 4, 5}
        self.assertAlmostEqual(M.jaccard(a, b), 2 / 5)
        self.assertAlmostEqual(M.shared_share(a, b), 0.5)
        self.assertAlmostEqual(M.cosine(a, b), 2 / math.sqrt(12))
        self.assertEqual(M.jaccard(set(), set()), 1.0)


class TestRanks(unittest.TestCase):
    def test_spearman_and_kendall(self):
        self.assertAlmostEqual(M.spearman([1, 2, 3, 4], [10, 20, 30, 40]), 1.0)
        self.assertAlmostEqual(M.spearman([1, 2, 3, 4], [4, 3, 2, 1]), -1.0)
        # The observed case: ends swapped, middle kept.
        self.assertAlmostEqual(M.spearman([1.003, 1.063, 1.041, 1.214], [4.59, 1.34, 1.21, 1.03]), -0.8)
        self.assertAlmostEqual(M.kendall_tau([1, 2, 3], [1, 3, 2]), 1 / 3)

    def test_ranks_ties(self):
        self.assertEqual(M.ranks([5, 5, 1]), [1.5, 1.5, 3.0])


class TestVerdictRule(unittest.TestCase):
    P = ["numpy", "sqlite", "sqlglot", "git"]

    def test_holds_partial_fails(self):
        self.assertEqual(decide(self.P, [], self.P), "holds")
        self.assertEqual(decide(["numpy", "sqlglot", "sqlite", "git"], [], self.P), "partial")
        self.assertEqual(decide(["git", "sqlite", "sqlglot", "numpy"], [], self.P), "fails")
        self.assertEqual(decide(["sqlite", "numpy", "sqlglot", "git"], [], self.P), "fails")

    def test_ties_break_a_match(self):
        # A tie in the middle spoils the exact match but not the ends.
        vals = {"numpy": 3.0, "sqlite": 2.0004, "sqlglot": 2.0001, "git": 1.0}
        order, ties = rounded_order(vals)
        self.assertEqual(ties, [["sqlite", "sqlglot"]])
        self.assertEqual(decide(order, ties, self.P), "partial")
        # A tie at the top means NumPy is not first.
        vals = {"numpy": 2.0004, "sqlite": 2.0001, "sqlglot": 1.5, "git": 1.0}
        order, ties = rounded_order(vals)
        self.assertEqual(decide(order, ties, self.P), "fails")

    def test_observed_values(self):
        order, ties = rounded_order({"numpy": 1.003, "sqlite": 1.063, "sqlglot": 1.041, "git": 1.214})
        self.assertEqual(order, ["git", "sqlite", "sqlglot", "numpy"])
        self.assertEqual(decide(order, ties, self.P), "fails")


def unit(path, kind, name, tokens, qual=None, start=0, end=0):
    return Unit(uid=f"{path}#{kind}:{qual or name}", path=path, kind=kind, name=name, qualname=qual or name,
                start=start, end=end, extractor="test", tokens=set(tokens))


class TestGraph(unittest.TestCase):
    def setUp(self):
        self.units = [
            unit("a.c", "fn", "entry", {"helper", "table", "shared"}),
            unit("a.c", "fn", "helper", {"leaf"}),
            unit("a.c", "var", "table", {"via_table"}),
            unit("a.c", "fn", "via_table", set()),
            unit("a.c", "fn", "leaf", set()),
            unit("a.c", "fn", "shared", set()),
            unit("b.c", "fn", "shared", {"far"}),
            unit("b.c", "fn", "far", set()),
            unit("c.py", "method", "__init__", {"leaf"}, qual="Thing.__init__"),
            unit("c.py", "fn", "make", {"Thing"}),
        ]
        self.g = Graph(self.units)

    def test_same_file_definition_wins(self):
        r = self.g.reach(["a.c#fn:entry"])
        self.assertIn("a.c#fn:shared", r)
        self.assertNotIn("b.c#fn:shared", r)
        self.assertNotIn("b.c#fn:far", r)

    def test_pass_through_is_traversed_not_counted(self):
        r = self.g.reach(["a.c#fn:entry"])
        self.assertIn("a.c#fn:via_table", r)
        self.assertNotIn("a.c#var:table", r)

    def test_banned_and_depth(self):
        r = self.g.reach(["a.c#fn:entry"], banned=["a.c#fn:helper"])
        self.assertNotIn("a.c#fn:leaf", r)
        r1 = self.g.reach(["a.c#fn:entry"], max_depth=1)
        self.assertIn("a.c#fn:helper", r1)
        self.assertNotIn("a.c#fn:leaf", r1)

    def test_depth_is_shortest_and_order_free(self):
        # entry -> p (pass-through) -> x is depth 1; entry -> m -> x is depth 2.
        units = [unit("d.c", "fn", "entry", {"p", "m"}), unit("d.c", "var", "p", {"x"}),
                 unit("d.c", "fn", "m", {"x", "n"}), unit("d.c", "fn", "n", {"far"}),
                 unit("d.c", "fn", "x", {"y"}), unit("d.c", "fn", "y", set()), unit("d.c", "fn", "far", set())]
        for perm in itertools.permutations(range(len(units))):
            g = Graph([units[i] for i in perm])
            r = g.reach(["d.c#fn:entry"], max_depth=2)
            self.assertIn("d.c#fn:y", r)  # entry -> x (1) -> y (2)
            self.assertNotIn("d.c#fn:far", r)  # entry -> m -> n -> far is depth 3
            if perm[0] > 2:
                break

    def test_class_name_links_constructor(self):
        r = self.g.reach(["c.py#fn:make"])
        self.assertIn("c.py#method:Thing.__init__", r)


class TestStripping(unittest.TestCase):
    def test_c_comments_and_strings_blanked_length_kept(self):
        src = 'int f(void) { /* call g() */ return h("g()"); } // g\n'
        out = strip_c(src)
        self.assertEqual(len(out), len(src))
        self.assertNotIn("g", out.replace("f(void)", ""))
        self.assertIn("h(", out)

    def test_python_strings_blanked(self):
        src = 'def f():\n    """calls g"""\n    return h("g")  # g\n'
        out = strip_python(src)
        self.assertEqual(len(out), len(src))
        self.assertNotIn("g", out.replace("def f", ""))

    def test_reserved_words_cover_parse_error_names(self):
        for w in ("if", "return", "decltype", "typename", "while"):
            self.assertIn(w, C_RESERVED)
        self.assertNotIn("diff", C_RESERVED)


class TestCodeMapping(unittest.TestCase):
    spans = {"m.py": [(10, 30, "m.py#method:A.run", "A.run"), (12, 14, "m.py#fn:inner", "inner"),
                      (40, 50, "m.py#method:A.go", "A.go")]}

    def test_decorated_function_maps_by_name(self):
        # Python reports the decorator line (38); the unit starts at def (40).
        self.assertEqual(map_code(self.spans, "m.py", 38, "A.go"), "m.py#method:A.go")

    def test_lambda_maps_to_innermost_enclosing_unit(self):
        self.assertEqual(map_code(self.spans, "m.py", 13, "A.run.<locals>.<lambda>"), "m.py#fn:inner")

    def test_module_code_is_unmapped(self):
        self.assertIsNone(map_code(self.spans, "m.py", 1, "<module>"))
        self.assertIsNone(map_code(self.spans, "other.py", 5, "f"))


if __name__ == "__main__":
    unittest.main()
