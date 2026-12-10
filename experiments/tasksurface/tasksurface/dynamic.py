"""Dynamic footprints: the surface functions each workload actually executes.

This is the validation planned in ``results/tasksurface/prereg.json``
(``validation_plan``). It does not change the verdict. It answers one
question: are the static footprints a fair stand-in for what runs?

    python -m tasksurface.dynamic git --git-build DIR [--repo DIR]
    python -m tasksurface.dynamic sqlglot

Git: a copy of the pinned Git source built with clang source coverage
(``-fprofile-instr-generate -fcoverage-mapping``); each of the seven
workload commands runs on stand-in inputs, and a surface function counts as
executed when its coverage count is positive.

SQLGlot: each of the four families runs in its own fresh interpreter, with
``sys.monitoring`` recording every Python function that starts. Functions
first run while importing are kept apart from functions run by the
workload's calls, because the static entry rule starts at the driver's
calls, not at import.

Inputs are stand-ins, because the timed inputs of three SQLGlot families and
of every Git unit are held out or fetched at build time:

* Git: the history of this repository up to the pre-registration commit
  (every commit for the six ``diff-tree`` units; 40 file version triples
  for ``merge-file``).
* SQLGlot transpile: the public BigQuery inputs of the pinned task.
* SQLGlot optimizer, lineage and diff: the TPC-H queries and schema that ship
  with the pinned SQLGlot source (``tests/fixtures/optimizer/tpc-h``).
"""

from __future__ import annotations

import argparse
import json
import os
import re
import subprocess
import sys
import tempfile
from pathlib import Path

PRE_REGISTRATION_COMMIT = "e95f93f"
MERGE_TRIPLES = 40
TRANSPILE_DOCS = 80

# --------------------------------------------------------------------------
# Shared: units, line spans, comparison
# --------------------------------------------------------------------------


def surface_units(task: str):
    from . import run, sources, surface, workloads
    from .graph import Graph
    from .index import index_surface

    spec = workloads.TASKS[task]
    src = sources.source(spec["source"])
    bench = sources.bench()
    policy = surface.load_policy(bench, spec["bench_task"])
    files = surface.editable_files(src, policy)
    units, report = index_surface(run.dibs_binary(), src, files)
    g = Graph(units, report.pop("bindings"))
    _, fps = run.analyse(task, run.dibs_binary(), bench)
    return src, bench, g, fps["primary"]


def line_spans(g, src: Path) -> dict[str, list[tuple[int, int, str, str]]]:
    """path -> [(first line, last line, uid, qualname)] for callable units."""
    out: dict[str, list] = {}
    texts: dict[str, str] = {}
    for uid in g.callables():
        u = g.units[uid]
        if u.path not in texts:
            texts[u.path] = (src / u.path).read_text(encoding="utf-8", errors="replace")
        t = texts[u.path]
        a = t.count("\n", 0, u.start) + 1
        b = t.count("\n", 0, u.end) + 1
        out.setdefault(u.path, []).append((a, b, uid, u.qualname))
    return out


def map_code(spans: dict, path: str, line: int, qualname: str) -> str | None:
    rows = spans.get(path)
    if not rows:
        return None
    clean = qualname.replace("<locals>.", "")
    # Decorated definitions: Python's first line is the first decorator, the
    # unit starts at "def". Prefer the same qualified name just below.
    named = [r for r in rows if r[3] == clean and line <= r[0] <= line + 30]
    if named:
        return min(named, key=lambda r: r[0] - line)[2]
    inside = [r for r in rows if r[0] <= line <= r[1]]
    if inside:
        return min(inside, key=lambda r: r[1] - r[0])[2]
    return None


def compare(static: dict[str, list[str]], dynamic: dict[str, set[str]], callables: set[str]) -> dict:
    from .run import overlap_block

    per = {}
    for w, d in dynamic.items():
        s = set(static[w]) & callables
        d = d & callables
        inter = len(s & d)
        per[w] = {
            "static": len(s), "dynamic": len(d), "both": inter,
            "recall": round(inter / len(d), 4) if d else None,
            "precision": round(inter / len(s), 4) if s else None,
            "dynamic_not_static": sorted(d - s)[:25],
        }
    return {"per_workload": per, "dynamic_overlap": overlap_block({w: d & callables for w, d in dynamic.items()})}


# --------------------------------------------------------------------------
# Git
# --------------------------------------------------------------------------

GIT_ENV = {
    "LC_ALL": "C", "TZ": "UTC", "GIT_CONFIG_NOSYSTEM": "1", "GIT_CONFIG_GLOBAL": "/dev/null",
    "GIT_ATTR_NOSYSTEM": "1", "GIT_PAGER": "cat",
}
GIT_COMMON = ["diff-tree", "--stdin", "-r", "--root", "--no-renames", "--no-ext-diff", "--no-textconv", "--no-color"]
GIT_UNITS = {
    "patch-myers": ["--diff-algorithm=myers", "-p", "--binary", "--full-index"],
    "shortstat-myers": ["--diff-algorithm=myers", "--shortstat"],
    "patch-histogram": ["--diff-algorithm=histogram", "-p", "--binary", "--full-index"],
    "patch-ignore-all-space": ["--diff-algorithm=myers", "-p", "--ignore-all-space"],
    "patch-patience": ["--diff-algorithm=patience", "-p"],
    "patch-full-context": ["--diff-algorithm=myers", "-p", "-U32767"],
}


def _git(args, cwd):
    return subprocess.run(["git", *args], cwd=cwd, check=True, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL).stdout


def git_inputs(repo: Path, work: Path) -> tuple[Path, list[Path]]:
    """Commit list for diff-tree and version triples for merge-file."""
    commits = _git(["rev-list", "--reverse", PRE_REGISTRATION_COMMIT], repo).decode().split()
    stdin = work / "commits.txt"
    stdin.write_text("".join(c + "\n" for c in commits))
    names = _git(["log", "--format=", "--name-only", PRE_REGISTRATION_COMMIT, "--", "*.py", "*.rs", "*.md", "*.ts", "*.tsx"],
                 repo).decode().split()
    ranked = sorted(set(names), key=lambda n: (-names.count(n), n))
    triples = []
    for path in ranked:
        revs = _git(["log", "--format=%H", PRE_REGISTRATION_COMMIT, "--", path], repo).decode().split()
        blobs = []
        for r in revs:
            try:
                blobs.append(_git(["rev-parse", f"{r}:{path}"], repo).decode().strip())
            except subprocess.CalledProcessError:
                continue
        for i in range(0, len(blobs) - 2, 3):
            d = work / f"merge-{len(triples):03d}"
            d.mkdir()
            # Newest first in the log: theirs is the newest, base the oldest.
            for name, oid in zip(("theirs", "ours", "base"), blobs[i:i + 3]):
                (d / name).write_bytes(_git(["cat-file", "-p", oid], repo))
            triples.append(d)
            if len(triples) >= MERGE_TRIPLES:
                return stdin, triples
    return stdin, triples


def git_dynamic(build: Path, repo: Path, src: Path) -> tuple[dict[str, dict[str, int]], dict]:
    binary = build / "git"
    profdata_tool = subprocess.run(["xcrun", "-f", "llvm-profdata"], capture_output=True, text=True).stdout.strip() or "llvm-profdata"
    cov_tool = subprocess.run(["xcrun", "-f", "llvm-cov"], capture_output=True, text=True).stdout.strip() or "llvm-cov"
    counts: dict[str, dict[str, int]] = {}
    with tempfile.TemporaryDirectory() as tmp:
        work = Path(tmp)
        stdin, triples = git_inputs(repo, work)
        meta = {"commits": len(stdin.read_text().split()), "merge_triples": len(triples)}
        for unit in [*GIT_UNITS, "merge-file"]:
            prof = work / unit
            prof.mkdir()
            env = {**os.environ, **GIT_ENV, "LLVM_PROFILE_FILE": str(prof / "%p.profraw")}
            if unit == "merge-file":
                for d in triples:
                    subprocess.run([str(binary), "merge-file", "-p", "-L", "ours", "-L", "base", "-L", "theirs",
                                    "ours", "base", "theirs"], cwd=d, env=env, stdout=subprocess.DEVNULL)
            else:
                with open(stdin) as fh:
                    subprocess.run([str(binary), "--no-pager", "-C", str(repo), *GIT_COMMON, *GIT_UNITS[unit]],
                                   stdin=fh, env=env, stdout=subprocess.DEVNULL, check=True)
            raws = sorted(str(p) for p in prof.glob("*.profraw"))
            merged = prof / "merged.profdata"
            subprocess.run([profdata_tool, "merge", "-sparse", "-o", str(merged), *raws], check=True)
            exp = subprocess.run([cov_tool, "export", "-skip-expansions", "-instr-profile", str(merged), str(binary),
                                  str(build / "xdiff")], check=True, capture_output=True).stdout
            fns = json.loads(exp)["data"][0]["functions"]
            counts[unit] = {}
            for f in fns:
                path = os.path.relpath(f["filenames"][0], build)
                name = f["name"].split(":")[-1]
                counts[unit][f"{path}:{name}"] = f["count"]
    return counts, meta


def git_main(args) -> dict:
    src, _bench, g, fps = surface_units("git")
    by_key = {f"{g.units[u].path}:{g.units[u].name}": u for u in g.callables()}
    counts, meta = git_dynamic(Path(args.git_build).resolve(), Path(args.repo).resolve(), src)
    dynamic, unmatched = {}, set()
    for unit, rows in counts.items():
        dynamic[unit] = set()
        for key, c in rows.items():
            uid = by_key.get(key)
            if uid is None:
                unmatched.add(key)
            elif c > 0:
                dynamic[unit].add(uid)
    callables = set(g.callables())
    return {
        "task": "git",
        "method": "clang source coverage of the pinned Git source; executed = coverage count > 0",
        "inputs": {"repository": "this repository's history up to the pre-registration commit",
                   "pre_registration_commit": PRE_REGISTRATION_COMMIT, **meta},
        "coverage_functions_in_xdiff_not_on_surface": sorted(k for k in unmatched if k.startswith("xdiff/")),
        "run": compare(fps["full_reach"], dynamic, callables),
        "run_vs_depth3": compare(fps["near_reach_depth3"], dynamic, callables)["per_workload"],
    }


# --------------------------------------------------------------------------
# SQLGlot
# --------------------------------------------------------------------------

CHILD = r'''
import json, sys
src, family, inputs_path, out_path = sys.argv[1:5]
sys.path.insert(0, src)
mon = sys.monitoring
TOOL = 5
mon.use_tool_id(TOOL, "tasksurface")
phase = {"name": "import"}
seen = {"import": set(), "run": set()}
def on_start(code, offset):
    if code.co_filename.startswith(src):
        seen[phase["name"]].add((code.co_filename[len(src) + 1:], code.co_firstlineno, code.co_qualname))
    return mon.DISABLE
mon.register_callback(TOOL, mon.events.PY_START, on_start)
mon.set_events(TOOL, mon.events.PY_START)

import sqlglot
from sqlglot.optimizer import RULES, optimize
from sqlglot.optimizer.normalize_identifiers import normalize_identifiers
from sqlglot.optimizer.qualify_columns import quote_identifiers
from sqlglot.optimizer.qualify import qualify
from sqlglot.optimizer.scope import build_scope
from sqlglot.lineage import lineage
import sqlglot.diff

inputs = json.load(open(inputs_path))
phase["name"] = "run"
mon.restart_events()
errors = 0

if family == "transpile":
    for text in inputs["docs"]:
        try:
            sqlglot.transpile(text, read="bigquery", write="duckdb", pretty=False,
                              error_level=sqlglot.ErrorLevel.RAISE, unsupported_level=sqlglot.ErrorLevel.RAISE)
        except Exception:
            errors += 1
elif family == "optimizer":
    for sql in inputs["queries"]:
        try:
            tree = sqlglot.parse_one(sql, read=inputs["dialect"], error_level=sqlglot.ErrorLevel.RAISE)
            normalize_identifiers(tree, dialect=inputs["dialect"])
            quote_identifiers(tree, dialect=inputs["dialect"])
            out = optimize(tree, schema=inputs["schema"], dialect=inputs["dialect"], rules=RULES,
                           infer_schema=True, quote_identifiers=True, db=None, catalog=None)
            out.sql(dialect=inputs["dialect"], pretty=False)
        except Exception:
            errors += 1
elif family == "lineage":
    for sql in inputs["queries"]:
        try:
            caller = sqlglot.parse_one(sql, read=inputs["dialect"], error_level=sqlglot.ErrorLevel.RAISE)
            query = qualify(caller.copy(), dialect=inputs["dialect"], db=None, catalog=None, schema=inputs["schema"],
                            expand_alias_refs=True, expand_stars=True, infer_schema=True, isolate_tables=False,
                            qualify_columns=True, allow_partial_qualification=False, validate_qualify_columns=False,
                            quote_identifiers=True, identify=True, canonicalize_table_aliases=False,
                            on_qualify=None, sql=None)
            scope = build_scope(query)
            for p in query.selects:
                lineage(p.alias_or_name, sql=query, schema=None, sources=None, dialect=inputs["dialect"],
                        scope=scope, trim_selects=False, copy=False, on_node=None)
        except Exception:
            errors += 1
elif family == "diff":
    d = inputs["dialect"]
    def prepare(sql):
        text = sqlglot.transpile(sql, read=d, write=d, pretty=True, comments=False)[0]
        return sqlglot.parse_one(text, read=d)
    qs = inputs["queries"]
    for a, b in zip(qs, qs[1:] + qs[:1]):
        try:
            sqlglot.diff(prepare(a), prepare(b), matchings=None, delta_only=False, f=0.6, t=0.6, dialect=d)
        except Exception:
            errors += 1
mon.set_events(TOOL, 0)
json.dump({k: sorted(v) for k, v in seen.items()} | {"errors": errors}, open(out_path, "w"))
'''


def sqlglot_inputs(src: Path, bench: Path) -> dict[str, dict]:
    task = bench / "tasks" / "sqlglot-mozilla-transpile" / "environment" / "workload" / "inputs"
    manifest = json.loads((task / "manifest.json").read_text())
    docs = []
    for doc in manifest["splits"]["train"][0]["docs"]:
        p = task / "files" / doc["sha256"]
        if p.exists():
            docs.append(p.read_text(encoding="utf-8"))
        if len(docs) >= TRANSPILE_DOCS:
            break
    fixture = (src / "tests" / "fixtures" / "optimizer" / "tpc-h" / "tpc-h.sql").read_text(encoding="utf-8")
    body = "\n".join(line for line in fixture.splitlines() if line and not line.startswith("--"))
    stmts = body.split(";")
    queries = [stmts[i].strip() for i in range(0, len(stmts) - 1, 2)]
    queries = [re.sub(r"^(#.*\n)+", "", q) for q in queries]
    helpers = (src / "tests" / "helpers.py").read_text(encoding="utf-8")
    m = re.search(r"^TPCH_SCHEMA = (\{.*?^\})", helpers, re.S | re.M)
    import ast
    schema = ast.literal_eval(m.group(1))
    tpch = {"queries": queries, "schema": schema, "dialect": "duckdb"}
    return {"transpile": {"docs": docs}, "optimizer": tpch, "lineage": tpch, "diff": tpch}


def sqlglot_main(args) -> dict:
    src, bench, g, fps = surface_units("sqlglot")
    spans = line_spans(g, src)
    inputs = sqlglot_inputs(src, bench)
    run_sets, all_sets, info = {}, {}, {}
    with tempfile.TemporaryDirectory() as tmp:
        child = Path(tmp) / "child.py"
        child.write_text(CHILD)
        for family, data in inputs.items():
            ip, op = Path(tmp) / f"{family}.in.json", Path(tmp) / f"{family}.out.json"
            ip.write_text(json.dumps(data))
            env = {k: v for k, v in os.environ.items() if not k.startswith("PYTHON")}
            subprocess.run([sys.executable, "-I", str(child), str(src), family, str(ip), str(op)],
                           check=True, cwd=tmp, env=env)
            res = json.loads(op.read_text())
            sets, unmapped = {}, {"import": [], "run": []}
            for ph in ("import", "run"):
                sets[ph] = set()
                for path, line, qn in res[ph]:
                    uid = map_code(spans, path, line, qn)
                    if uid:
                        sets[ph].add(uid)
                    else:
                        unmapped[ph].append(f"{path}:{line}:{qn}")
            run_sets[family] = sets["run"]
            all_sets[family] = sets["run"] | sets["import"]
            info[family] = {"inputs": len(data.get("docs", data.get("queries", []))), "errors": res["errors"],
                            "functions_run": len(sets["run"]), "functions_import_only": len(sets["import"] - sets["run"]),
                            "code_objects_unmapped": {ph: len(v) for ph, v in unmapped.items()},
                            "unmapped_run_sample": sorted(unmapped["run"])[:15]}
    callables = set(g.callables())
    return {
        "task": "sqlglot",
        "method": "sys.monitoring PY_START in a fresh interpreter per family; code objects mapped to surface units",
        "inputs": {"transpile": f"first {TRANSPILE_DOCS} public BigQuery inputs of the pinned task",
                   "optimizer, lineage, diff": "TPC-H queries and schema from the pinned SQLGlot test fixtures (stand-ins)",
                   "per_family": info},
        "run": compare(fps["full_reach"], run_sets, callables),
        "run_vs_depth3": compare(fps["near_reach_depth3"], run_sets, callables)["per_workload"],
        "run_and_import": compare(fps["full_reach"], all_sets, callables),
    }


def main(argv: list[str] | None = None) -> int:
    from .run import REPO

    ap = argparse.ArgumentParser()
    ap.add_argument("task", choices=["git", "sqlglot"])
    ap.add_argument("--git-build", help="Git source tree built with clang coverage")
    ap.add_argument("--repo", default=str(REPO), help="repository whose history feeds the Git units")
    ap.add_argument("--out", default=str(REPO / "results" / "tasksurface"))
    args = ap.parse_args(argv)
    res = git_main(args) if args.task == "git" else sqlglot_main(args)
    res["schema"] = "dibs-tasksurface/dynamic/v1"
    path = Path(args.out) / f"dynamic_{args.task}.json"
    path.write_text(json.dumps(res, indent=1))
    o = res["run"]["dynamic_overlap"]
    print(f"[tasksurface] dynamic {args.task}: sizes={o['footprint_sizes']} n_eff={o['n_eff']} "
          f"q_team3={o['q_team']['3']} H50={o['headcount_50']['q_team']['3']}", file=sys.stderr)
    for w, r in res["run"]["per_workload"].items():
        print(f"  {w}: static={r['static']} dynamic={r['dynamic']} recall={r['recall']} precision={r['precision']}",
              file=sys.stderr)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
