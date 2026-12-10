"""Workloads of each task and their entry points on the editable surface.

Workloads are the separately timed units of the pinned task
(``tests/judge.json`` ``performance_units`` for NumPy, SQLite and Git;
the four equally weighted families of ``task.json`` for SQLGlot).

Entry rule, the same for every task:

    The entry set of a workload is the set of surface callables named by the
    calls the task's protected driver makes inside the timed region, plus,
    where the library selects an implementation by a fixed string option
    stated in the task (SQLGlot's read and write dialect), every callable of
    the modules that implement that option.

Option pruning rule: where surface code tests a fixed workload option to
choose between alternative surface functions, the unchosen alternatives are
removed together with what is reachable only through them. Identified at
function level for Git (diff algorithm; whitespace hashing). None identified
for the other three tasks; static reach there includes every branch.

Every name below was read from the driver source at the pinned commit; the
comments give the driver line it came from.
"""

from __future__ import annotations

import re
from pathlib import Path

# --------------------------------------------------------------------------
# Git: tasks/git-history-change-summary/environment/workload/task.py
# Six units run `git diff-tree` (Git's diff.c calls xdl_diff through
# xdiff-interface.c, outside the surface); merge-file calls xdl_merge.
# --------------------------------------------------------------------------

GIT_ALGO = {
    "myers": ["xdl_do_patience_diff", "xdl_do_histogram_diff"],
    "histogram": ["xdl_do_patience_diff"],
    "patience": ["xdl_do_histogram_diff"],
}
GIT_EXACT_WS = ["xdl_hash_record_with_whitespace"]  # no whitespace flag: verbatim hashing only
GIT_IGNORE_WS = ["xdl_hash_record_verbatim"]  # --ignore-all-space: whitespace-aware hashing only

GIT = {
    "patch-myers": {"entries": ["xdl_diff"], "banned": GIT_ALGO["myers"] + GIT_EXACT_WS,
                    "driver": "diff-tree --stdin -p --diff-algorithm=myers"},
    "shortstat-myers": {"entries": ["xdl_diff"], "banned": GIT_ALGO["myers"] + GIT_EXACT_WS,
                        "driver": "diff-tree --stdin --shortstat --diff-algorithm=myers"},
    "patch-histogram": {"entries": ["xdl_diff"], "banned": GIT_ALGO["histogram"] + GIT_EXACT_WS,
                        "driver": "diff-tree --stdin -p --diff-algorithm=histogram"},
    "patch-ignore-all-space": {"entries": ["xdl_diff"], "banned": GIT_ALGO["myers"] + GIT_IGNORE_WS,
                               "driver": "diff-tree --stdin -p --diff-algorithm=myers --ignore-all-space"},
    "patch-patience": {"entries": ["xdl_diff"], "banned": GIT_ALGO["patience"] + GIT_EXACT_WS,
                       "driver": "diff-tree --stdin -p --diff-algorithm=patience"},
    "patch-full-context": {"entries": ["xdl_diff"], "banned": GIT_ALGO["myers"] + GIT_EXACT_WS,
                           "driver": "diff-tree --stdin -p --diff-algorithm=myers -U32767"},
    "merge-file": {"entries": ["xdl_merge"], "banned": GIT_ALGO["myers"] + GIT_EXACT_WS,
                   "driver": "merge-file -p -L ours -L base -L theirs (default algorithm myers)"},
}

# --------------------------------------------------------------------------
# NumPy: environment/workload/task.py (warm batch) and driver/textio.py (suite)
# Operators are mapped to the ufunc that implements them ("-" -> subtract).
# --------------------------------------------------------------------------

NUMPY = {
    "warm-batch": {"entries": ["quantile", "asarray"], "driver": "task.py:188 np.asarray(np.quantile(array, **args))"},
    "interp-equalize": {"entries": ["interp", "reshape"], "driver": "textio.py _interp_run: np.interp(img.flat, xp, fp).reshape(img.shape)"},
    "busday-calendar": {"entries": ["busday_count", "busday_offset", "is_busday"], "driver": "textio.py _busday_run"},
    "random-dists": {"entries": ["Generator", "PCG64", "binomial", "gamma", "poisson", "normal", "sqrt", "abs"],
                     "driver": "textio.py _random_run"},
    "loadtxt-csv": {"entries": ["loadtxt"], "driver": "textio.py _loadtxt_run"},
    "datetime-iso": {"entries": ["astype", "subtract"], "driver": "textio.py _datetime_run: astype('datetime64[ms]'), (de - ds), astype('timedelta64[s]'), astype('datetime64[D]'), astype('S')"},
    "float-format": {"entries": ["astype"], "driver": "textio.py _float_run: x64.astype(str), x32.astype(str)"},
}

# Sensitivity only: the operations list of task.json, one workload per
# operation exercised by a timed unit or by the published operations list
# (strings-text and genfromtxt-catalog are correctness-only and excluded).
NUMPY_OPERATIONS = {
    "quantile": ["quantile"],
    "argsort-stable": ["argsort"],
    "argsort-datetime": ["argsort"],
    "lexsort": ["lexsort"],
    "searchsorted-edges": ["searchsorted"],
    "searchsorted-unique": ["searchsorted", "unique"],
    "unique-values": ["unique_values"],
    "unique-inverse": ["unique_inverse"],
    "unique-axis0": ["unique"],
    "interp": ["interp"],
    "busday": ["busday_count", "busday_offset", "is_busday"],
    "random": ["Generator", "PCG64", "binomial", "gamma", "poisson", "normal"],
    "loadtxt": ["loadtxt"],
    "datetime": ["astype", "subtract"],
    "float-format": ["astype"],
}

# --------------------------------------------------------------------------
# SQLite: environment/workload/driver/*.c. The API calls come from the unit's
# .c file and the helper headers it includes (resolved at run time by
# sqlite_api_names). The feature entries are the functions that implement the
# SQL features the unit's statements name.
# --------------------------------------------------------------------------

SQLITE = {
    "ranked-documents": {"driver": "search.c", "features": ["sqlite3Fts5Init"], "sql": "FTS5 MATCH ... ORDER BY rank"},
    "integrity-check": {"driver": "ichk.c", "features": ["sqlite3Pragma", "sqlite3BtreeIntegrityCheck"], "sql": "PRAGMA integrity_check"},
    "tatoeba-create-index": {"driver": "cidx.c", "features": ["sqlite3CreateIndex"], "sql": "CREATE INDEX x3"},
    "usgs-geojson-json": {"driver": "usgs.c", "features": ["sqlite3RegisterJsonFunctions", "sqlite3JsonVtabRegister"], "sql": "->>, json_each, json_group_array, json_object, json_array_length"},
    "storms-printf-report": {"driver": "storms.c", "features": ["printfFunc", "sqlite3_str_vappendf"], "sql": "printf(), format()"},
    "geonames-rtree": {"driver": "rtree.c", "features": ["sqlite3RtreeInit"], "sql": "R*Tree join"},
    "decimal-ledger": {"driver": "dec.c", "features": ["sqlite3_decimal_init"], "sql": "decimal_sum, decimal_mul"},
    "percentile": {"driver": "pct.c", "features": ["percentStep", "percentFinal", "percentValue", "percentInverse", "percentCompute", "percentSort"], "sql": "median, percentile, percentile_cont, percentile_disc"},
    "fkey-cascade": {"driver": "fkc.c", "features": ["sqlite3FkCheck", "sqlite3FkActions", "sqlite3CodeRowTrigger"], "sql": "DELETE with ON DELETE CASCADE and triggers on a deserialized image"},
    "gtfs-departure-join": {"driver": "gtfs.c", "features": ["sqlite3WhereBegin", "sqlite3CodeRhsOfIN"], "sql": "four-way JOIN, NOT IN subquery"},
    "ghcn-window-series": {"driver": "ghcn.c", "features": ["sqlite3WindowCodeStep", "sqlite3WindowFunctions"], "sql": "avg/max/sum/rank/ntile/lag OVER windows"},
}
# Sensitivity only: the article counts 12 SQLite workloads; the pinned task
# times 11 and keeps its namesake plant-facets batch as correctness only.
SQLITE_FACETS = {"distinct-plant-facets": {"driver": "facets.c", "features": [], "sql": "country-filtered SELECT, BINARY collation, LIMIT 31"}}

API = re.compile(r"\bsqlite3_[a-z0-9_]+\b")
INCLUDE = re.compile(r'#\s*include\s+"([^"]+)"')


def sqlite_api_names(driver_dir: Path, driver: str) -> list[str]:
    """sqlite3_* names in the unit's driver file and the local headers it includes."""
    seen, todo, names = set(), [driver], set()
    while todo:
        f = todo.pop()
        if f in seen or not (driver_dir / f).exists():
            continue
        seen.add(f)
        text = (driver_dir / f).read_text(errors="replace")
        names |= set(API.findall(text))
        todo.extend(INCLUDE.findall(text))
    return sorted(names)


# --------------------------------------------------------------------------
# SQLGlot: environment/workload/driver/{child,optimizer,analysis_*}.py
# --------------------------------------------------------------------------

# read='bigquery' selects BigQuery's dialect and parser; write='duckdb'
# selects DuckDB's dialect and generator.
SQLGLOT_TRANSPILE_DIALECT_MODULES = [
    "sqlglot/dialects/bigquery.py", "sqlglot/parsers/bigquery.py",
    "sqlglot/dialects/duckdb.py", "sqlglot/generators/duckdb.py",
]

SQLGLOT = {
    "transpile": {"entries": ["transpile"], "modules": SQLGLOT_TRANSPILE_DIALECT_MODULES,
                  "driver": "child.py: sqlglot.transpile(text, read='bigquery', write='duckdb', ...)"},
    "optimizer": {"entries": ["parse_one", "normalize_identifiers", "quote_identifiers", "optimize", "sql"], "modules": [],
                  "driver": "optimizer.py: parse_one, normalize_identifiers, quote_identifiers, optimize(rules=RULES), .sql()"},
    "lineage": {"entries": ["parse_one", "copy", "qualify", "build_scope", "lineage"], "modules": [],
                "driver": "analysis_lineage.py: parse_one, copy, qualify, build_scope, lineage"},
    "diff": {"entries": ["transpile", "parse_one", "diff"], "modules": [],
             "driver": "analysis_diff.py: transpile(read=d, write=d), parse_one, diff"},
}

TASKS = {
    "numpy": {"bench_task": "numpy-quantile", "source": "numpy", "workloads": NUMPY},
    "sqlite": {"bench_task": "sqlite-distinct-plant-facets", "source": "sqlite", "workloads": SQLITE},
    "sqlglot": {"bench_task": "sqlglot-mozilla-transpile", "source": "sqlglot", "workloads": SQLGLOT},
    "git": {"bench_task": "git-history-change-summary", "source": "git", "workloads": GIT},
}
