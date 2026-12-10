"""Enumerate the code units on a task's editable surface.

Primary source: ``dibs index --json`` (tree-sitter, C and Python). It gives
the byte span of every function, method, file-scope variable and macro.
Files dibs does not parse (C++, NumPy's ``.src`` templates, Cython) go
through a small fallback extractor in this module; each unit records which
extractor produced it, and the summary counts both.

A *unit* is a callable: a C function, a C++ function, a Python function or
method, a Cython ``def``/``cdef``/``cpdef``. Variables and macros are kept
as *pass-through* nodes: they carry references (a dispatch table that names
functions, a macro that expands to a call) but are never counted as units.
"""

from __future__ import annotations

import io
import json
import re
import subprocess
import tokenize
from dataclasses import dataclass, field
from pathlib import Path

CALLABLE_KINDS = {"fn", "method"}
PASS_KINDS = {"var", "macro"}

# C and C++ reserved words. tree-sitter-c recovers from C++ syntax (NumPy's
# vendored SIMD headers) by reporting "functions" and "variables" with these
# names; every body contains them as tokens, so they would become hubs that
# link everything. Units with these names from C-family files are parse
# errors and are dropped. Added after the pre-registered run (see the
# README, "Correction"); Python files are unaffected.
C_RESERVED = set(
    """auto break case char const continue default do double else enum extern float for goto if inline int
    long register restrict return short signed sizeof static struct switch typedef union unsigned void volatile
    while _Bool _Complex _Imaginary _Alignas _Alignof _Atomic _Generic _Noreturn _Static_assert _Thread_local
    alignas alignof and and_eq asm bitand bitor bool catch class compl concept constexpr consteval constinit
    const_cast co_await co_return co_yield decltype delete dynamic_cast explicit export false friend mutable
    namespace new noexcept not not_eq nullptr operator or or_eq private protected public reinterpret_cast
    requires static_assert static_cast template this thread_local throw true try typeid typename using virtual
    wchar_t xor xor_eq defined""".split()
)

C_FAMILY_FALLBACK = {".cpp", ".cc", ".cxx", ".hpp", ".hh", ".hxx", ".src", ".inc", ".in", ".template"}
CYTHON = {".pyx", ".pxd", ".pxi"}

IDENT = re.compile(r"[A-Za-z_@][A-Za-z0-9_@]*")
# A C method-table entry: {"pyname", (cast)cfunc, ...}. Binds a Python-visible
# name to the C function that implements it (PyMethodDef, PyGetSetDef and
# similar tables). Read from the raw text of file-scope tables.
BINDING = re.compile(r'\{\s*"([A-Za-z_]\w*)"\s*,\s*(?:\(\s*[A-Za-z_][\w\s\*]*\)\s*)*\(?\s*&?\s*([A-Za-z_]\w*)')


@dataclass
class Unit:
    uid: str  # path#kind:name
    path: str
    kind: str  # fn | method | var | macro
    name: str  # bare name used for reference matching (last dotted part)
    qualname: str  # Class.method for methods, else name
    start: int  # byte offsets into the file
    end: int
    extractor: str  # dibs | fallback-c | fallback-cython | fallback-python
    tokens: set[str] = field(default_factory=set)

    @property
    def callable(self) -> bool:
        return self.kind in CALLABLE_KINDS


# --------------------------------------------------------------------------
# Comment and string stripping (keeps byte offsets stable)
# --------------------------------------------------------------------------


def strip_c(src: str) -> str:
    """Blank out C/C++ comments and string/char literals, keeping length."""
    out = list(src)
    i, n = 0, len(src)
    while i < n:
        c = src[i]
        if src.startswith("/*", i):
            j = src.find("*/", i + 2)
            j = n if j < 0 else j + 2
            for t in range(i, j):
                if out[t] != "\n":
                    out[t] = " "
            i = j
        elif src.startswith("//", i):
            j = src.find("\n", i)
            j = n if j < 0 else j
            for t in range(i, j):
                out[t] = " "
            i = j
        elif c in "\"'":
            j = i + 1
            while j < n and src[j] != c and src[j] != "\n":
                j += 2 if src[j] == "\\" else 1
            for t in range(i + 1, min(j, n)):
                if out[t] != "\n":
                    out[t] = " "
            i = j + 1
        else:
            i += 1
    return "".join(out)


def strip_python(src: str) -> str:
    """Blank out Python comments and string literals, keeping length.

    Falls back to the C stripper's quote handling if tokenize fails.
    """
    lines = src.splitlines(keepends=True)
    starts = [0]
    for ln in lines:
        starts.append(starts[-1] + len(ln))
    out = list(src)
    try:
        for tok in tokenize.generate_tokens(io.StringIO(src).readline):
            if tok.type in (tokenize.STRING, tokenize.COMMENT) or tok.type == getattr(tokenize, "FSTRING_MIDDLE", -1):
                (sr, sc), (er, ec) = tok.start, tok.end
                a = starts[sr - 1] + sc
                b = starts[er - 1] + ec
                for t in range(a, min(b, len(out))):
                    if out[t] != "\n":
                        out[t] = " "
    except (tokenize.TokenError, IndentationError, SyntaxError):
        return strip_c(src.replace("#", "//"))
    return "".join(out)


# --------------------------------------------------------------------------
# Fallback extractors
# --------------------------------------------------------------------------

_C_DEF = re.compile(r"([A-Za-z_@][A-Za-z0-9_@]*)\s*\(([^;{}()]|\([^;{}()]*\))*\)\s*(const\s*)?(noexcept\s*)?(->\s*[^{;]+)?\{\s*$", re.S)
_C_KEYWORDS = {"if", "for", "while", "switch", "return", "sizeof", "do", "else", "case", "defined", "catch", "NPY_TRY_LOOP"}
_TRANSPARENT = re.compile(r"(namespace\s+[\w:]*\s*|extern\s+\"C\"\s*|extern\s+\"C\+\+\"\s*)\{\s*$")


def fallback_c(path: str, src: str) -> list[Unit]:
    """Brace walker for C-family text that tree-sitter-c does not parse.

    A ``{`` at depth 0 (namespaces and ``extern "C"`` blocks are transparent)
    preceded by ``name(args)`` opens a function; the body runs to the
    matching ``}``. A ``{`` preceded by ``name[] =`` or ``name =`` at depth 0
    opens a table (pass-through variable).
    """
    text = strip_c(src)
    # Blank preprocessor lines (keep length) but remember #define bodies.
    units: list[Unit] = []
    lines = text.split("\n")
    pos = 0
    clean = []
    for ln in lines:
        if ln.lstrip().startswith("#"):
            m = re.match(r"\s*#\s*define\s+([A-Za-z_@][\w@]*)", ln)
            if m:
                units.append(Unit(f"{path}#macro:{m.group(1)}", path, "macro", m.group(1), m.group(1), pos, pos + len(ln), "fallback-c"))
            clean.append(" " * len(ln))
        else:
            clean.append(ln)
        pos += len(ln) + 1
    # Continuation lines of macros stay in the text; harmless for the walker
    # because they rarely contain braces at depth 0.
    t = "\n".join(clean)
    depth = 0  # depth counting only non-transparent braces
    stack: list[bool] = []  # True when the brace is transparent
    i, n = 0, len(t)
    last = 0
    while i < n:
        c = t[i]
        if c == "{":
            head = t[last:i + 1]
            if depth == 0 and _TRANSPARENT.search(head):
                stack.append(True)
            else:
                if depth == 0:
                    tail = head[-600:]
                    m = None
                    for m2 in _C_DEF.finditer(tail):
                        m = m2
                    vm = re.search(r"([A-Za-z_@][\w@]*)\s*(\[[^\]]*\]\s*)*=\s*\{\s*$", tail)
                    # Find body end.
                    j, d = i + 1, 1
                    while j < n and d:
                        if t[j] == "{":
                            d += 1
                        elif t[j] == "}":
                            d -= 1
                        j += 1
                    if vm:
                        name = vm.group(1)
                        units.append(Unit(f"{path}#var:{name}", path, "var", name, name, i, j, "fallback-c"))
                    elif m and m.group(1) not in _C_KEYWORDS:
                        name = m.group(1)
                        units.append(Unit(f"{path}#fn:{name}", path, "fn", name, name, i - (len(tail) - m.start()), j, "fallback-c"))
                    i = j
                    last = j
                    continue
                stack.append(False)
                depth += 1
        elif c == "}":
            if stack:
                tr = stack.pop()
                if not tr:
                    depth -= 1
        elif c == ";" and depth == 0:
            last = i + 1
        i += 1
        if c in "};":
            last = i
    return _dedupe(units)


_PYX_DEF = re.compile(r"^([ \t]*)(?:async\s+)?(?:cpdef|cdef|def)\s+(?:inline\s+)?(?:[\w\.\[\]\*, ]+\s+)??\**([A-Za-z_]\w*)\s*\(", re.M)
_PYX_CLASS = re.compile(r"^([ \t]*)(?:cdef\s+)?class\s+([A-Za-z_]\w*)", re.M)


def fallback_cython(path: str, src: str) -> list[Unit]:
    units = []
    classes = [(len(m.group(1).expandtabs()), m.start(), m.group(2)) for m in _PYX_CLASS.finditer(src)]
    for m in _PYX_DEF.finditer(src):
        ind = len(m.group(1).expandtabs())
        name = m.group(2)
        # Extent: until the next non-blank line with indentation <= ind.
        nl = src.find("\n", m.end())
        j = len(src) if nl < 0 else nl + 1
        while j < len(src):
            e = src.find("\n", j)
            e = len(src) if e < 0 else e
            line = src[j:e]
            if line.strip() and not line.lstrip().startswith("#"):
                if len(line) - len(line.lstrip()) <= ind:
                    break
            j = e + 1
        owner = None
        for cind, cpos, cname in classes:
            if cpos < m.start() and cind < ind:
                owner = cname
        kind = "method" if owner else "fn"
        qual = f"{owner}.{name}" if owner else name
        units.append(Unit(f"{path}#{kind}:{qual}", path, kind, name, qual, m.start(), min(j, len(src)), "fallback-cython"))
    return _dedupe(units)


def _dedupe(units: list[Unit]) -> list[Unit]:
    seen: dict[str, int] = {}
    out = []
    for u in units:
        if u.uid in seen:
            seen[u.uid] += 1
            u.uid = f"{u.uid}~{seen[u.uid]}"
        else:
            seen[u.uid] = 1
        out.append(u)
    return out


# --------------------------------------------------------------------------
# dibs index
# --------------------------------------------------------------------------


def dibs_index(dibs: str, root: Path, files: list[str], chunk: int = 400) -> dict:
    """Run ``dibs index --json`` over ``files`` (relative to ``root``)."""
    out = {"files": [], "entities": []}
    for i in range(0, len(files), chunk):
        part = files[i:i + chunk]
        res = subprocess.run([dibs, "index", "--json", *part], cwd=root, capture_output=True, text=True, check=True)
        doc = json.loads(res.stdout)
        out["files"].extend(doc["files"])
        out["entities"].extend(doc["entities"])
    return out


def index_surface(dibs: str, root: Path, files: list[str]) -> tuple[list[Unit], dict]:
    """Return all units (callables and pass-through nodes) and a report."""
    doc = dibs_index(dibs, root, files)
    lang = {f["path"]: f.get("language") for f in doc["files"]}
    report = {"files": len(files), "by_extractor": {}, "dibs_error_nodes": 0, "files_without_units": 0}
    bindings: dict[str, set[str]] = {}
    units: list[Unit] = []
    by_path: dict[str, list[dict]] = {}
    for e in doc["entities"]:
        by_path.setdefault(e["path"], []).append(e)
    for f in doc["files"]:
        report["dibs_error_nodes"] += f.get("error_nodes", 0)
    for rel in files:
        p = root / rel
        raw = p.read_bytes()
        src = raw.decode("utf-8", errors="replace")
        ext = p.suffix
        file_units: list[Unit] = []
        if lang.get(rel) in ("c", "python"):
            for e in by_path.get(rel, []):
                if e["kind"] not in CALLABLE_KINDS | PASS_KINDS:
                    continue
                qual = e["name"]
                bare = qual.rsplit(".", 1)[-1]
                file_units.append(Unit(e["id"], rel, e["kind"], bare, qual, e["start_byte"], e["end_byte"], "dibs"))
            stripped = strip_python(src) if lang[rel] == "python" else strip_c(src)
            # dibs reports byte offsets; map them to character offsets.
            byte_at = [0]
            for ch in src:
                byte_at.append(byte_at[-1] + len(ch.encode("utf-8", errors="replace")))
            import bisect

            for u in file_units:
                a = bisect.bisect_left(byte_at, u.start)
                b = bisect.bisect_left(byte_at, u.end)
                u.tokens = set(IDENT.findall(stripped[a:b]))
            if lang[rel] == "c":
                # Supplement: tree-sitter-c loses definitions behind macros such
                # as `SQLITE_API int f(...)`. Add the brace walker's functions
                # and tables that dibs did not report for this file. Their
                # offsets are character offsets into `src`.
                known = {(u.kind if u.kind != "method" else "fn", u.name) for u in file_units}
                extra = [x for x in fallback_c(rel, src) if (x.kind, x.name) not in known and x.kind in ("fn", "var")]
                for x in extra:
                    x.extractor = "fallback-c-supplement"
                    x.tokens = set(IDENT.findall(stripped[x.start:x.end]))
                    # Convert to byte offsets for the binding scan below.
                    x.start, x.end = byte_at[x.start], byte_at[min(x.end, len(src))]
                file_units.extend(_dedupe(extra))
        elif ext in C_FAMILY_FALLBACK or (ext in (".h", ".c") and lang.get(rel) is None):
            file_units = fallback_c(rel, src)
            text = strip_c(src)
            for u in file_units:
                u.tokens = set(IDENT.findall(text[u.start:u.end]))
        elif ext in CYTHON:
            file_units = fallback_cython(rel, src)
            text = strip_python(src)
            for u in file_units:
                u.tokens = set(IDENT.findall(text[u.start:u.end]))
        if ext not in (".py",) + tuple(CYTHON):
            rawtext = src
            for u in file_units:
                if u.kind == "var":
                    seg = rawtext[u.start:u.end] if u.extractor not in ("dibs", "fallback-c-supplement") else raw[u.start:u.end].decode("utf-8", errors="replace")
                    for py, cf in BINDING.findall(seg):
                        if py != cf:
                            bindings.setdefault(py, set()).add(cf)
        if lang.get(rel) != "python" and ext not in CYTHON:
            dropped = [u for u in file_units if u.name in C_RESERVED or not u.name]
            if dropped:
                report["dropped_reserved_word_units"] = report.get("dropped_reserved_word_units", 0) + len(dropped)
                file_units = [u for u in file_units if not (u.name in C_RESERVED or not u.name)]
        if not any(u.callable for u in file_units):
            report["files_without_units"] += 1
        for u in file_units:
            report["by_extractor"].setdefault(u.extractor, {"callables": 0, "pass_through": 0})
            report["by_extractor"][u.extractor]["callables" if u.callable else "pass_through"] += 1
        units.extend(file_units)
    report["bindings"] = {k: sorted(v) for k, v in sorted(bindings.items())}
    report["binding_count"] = sum(len(v) for v in bindings.values())
    report["callables"] = sum(1 for u in units if u.callable)
    report["pass_through"] = sum(1 for u in units if not u.callable)
    return units, report
