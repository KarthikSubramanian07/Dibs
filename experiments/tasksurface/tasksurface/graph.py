"""Static reference graph over surface units, and reachability.

Edge rule (the same for every language):

    u -> v  when v's bare name occurs as an identifier token in u's body.

Comments and string literals are blanked first. A token counts whether it is
a call, an address taken for a callback table, or an attribute access
(``obj.name``), so method calls resolve by name (class hierarchy analysis by
name). When a name is defined in the same file as the reference, only the
same-file definitions are linked (lexical locality, which is how a static C
function or a module-level Python function resolves); otherwise every
definition of that name on the surface is linked.

Bindings: a C table entry ``{"name", (cast) cfunc, ...}`` (CPython method
tables and the like) binds the Python-visible ``name`` to ``cfunc``; a token
``name`` anywhere then also links to ``cfunc``. This is how a Python call such
as ``arr.partition(...)`` reaches the C function that implements it.

Pass-through nodes (file-scope variables such as dispatch tables, macros,
Python module- and class-level assignments) are traversed but never counted:
``u -> table -> f`` makes ``f`` reachable from ``u``. A Python class name
links to that class's ``__init__``, ``__new__`` and ``__post_init__``.

What this misses (under-approximation): calls through function pointers that
are filled at run time without the function's name appearing in a table,
``getattr`` with computed names, and C++ calls through templates whose
instantiated names differ from the template's name. What it adds
(over-approximation): every same-named definition elsewhere, every branch of
every ``#if``, and every branch of every option test. Both directions are
measured against dynamic footprints in the README.
"""

from __future__ import annotations

from collections import defaultdict, deque
from collections.abc import Iterable

from .index import Unit

CTOR_NAMES = ("__init__", "__new__", "__post_init__")


class Graph:
    def __init__(self, units: list[Unit], bindings: dict[str, list[str]] | None = None):
        self.units = {u.uid: u for u in units}
        self.bindings = bindings or {}
        self.by_name: dict[str, list[str]] = defaultdict(list)
        self.class_ctors: dict[str, list[str]] = defaultdict(list)
        for u in units:
            self.by_name[u.name].append(u.uid)
            if u.kind == "method" and u.name in CTOR_NAMES and "." in u.qualname:
                cls = u.qualname.rsplit(".", 1)[0].rsplit(".", 1)[-1]
                self.class_ctors[cls].append(u.uid)
        self.edges: dict[str, set[str]] = {}
        for u in units:
            out: set[str] = set()
            for tok in u.tokens:
                if tok == u.name and u.kind != "var":
                    # A function's own name in its body: recursion; fine to skip.
                    continue
                targets = self.by_name.get(tok)
                if targets:
                    same = [t for t in targets if self.units[t].path == u.path]
                    out.update(same if same else targets)
                for cname in self.bindings.get(tok, ()):
                    out.update(self.by_name.get(cname, ()))
                ctors = self.class_ctors.get(tok)
                if ctors:
                    same = [t for t in ctors if self.units[t].path == u.path]
                    out.update(same if same else ctors)
            out.discard(u.uid)
            self.edges[u.uid] = out

    def callables(self) -> list[str]:
        return [k for k, u in self.units.items() if u.callable]

    def resolve(self, name: str, path: str | None = None) -> list[str]:
        """Units for an entry name: ``name``, ``Class.name`` or ``path#kind:qual``."""
        if "#" in name:
            return [name] if name in self.units else []
        if "." in name:
            hits = [k for k, u in self.units.items() if u.qualname == name or u.qualname.endswith("." + name)]
        else:
            hits = list(self.by_name.get(name, [])) + list(self.class_ctors.get(name, []))
        if path:
            hits = [h for h in hits if self.units[h].path == path or self.units[h].path.startswith(path)]
        return hits

    def reach(self, entries: Iterable[str], banned: Iterable[str] = (), max_depth: int | None = None) -> set[str]:
        """Callable units reachable from ``entries`` without passing ``banned``.

        Depth counts call steps between callables; pass-through nodes do not
        add depth.
        """
        banned = set(banned)
        start = [e for e in entries if e not in banned]
        if max_depth is None:
            seen = set(start)
            dq = deque(start)
            while dq:
                x = dq.popleft()
                for y in self.edges.get(x, ()):
                    if y not in seen and y not in banned:
                        seen.add(y)
                        dq.append(y)
            return {s for s in seen if self.units[s].callable}
        # Depth-limited: exact shortest depth (0-1 BFS: pass-through steps cost
        # 0, callable steps 1). Correction after the pre-registered run: the
        # earlier single-visit BFS kept the first depth found, which depends on
        # set iteration order when pass-through nodes are involved.
        dist = {e: 0 for e in start}
        dq = deque((e, 0) for e in start)
        while dq:
            x, d = dq.popleft()
            if d > dist.get(x, d):
                continue
            for y in self.edges.get(x, ()):
                if y in banned:
                    continue
                w = 1 if self.units[y].callable else 0
                nd = d + w
                if nd > max_depth or nd >= dist.get(y, max_depth + 1):
                    continue
                dist[y] = nd
                (dq.appendleft if w == 0 else dq.append)((y, nd))
        return {s for s in dist if self.units[s].callable}

    def stats(self) -> dict:
        calls = self.callables()
        cset = set(calls)
        e = sum(1 for a in calls for b in self.edges[a] if b in cset)
        return {
            "callables": len(calls),
            "pass_through": len(self.units) - len(calls),
            "direct_edges_between_callables": e,
            "mean_out_degree": round(e / len(calls), 3) if calls else 0.0,
        }
