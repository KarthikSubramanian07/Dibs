"""The editable surface of each task, exactly as the task's release.json defines it.

The rule below restates ``allowed()`` from the benchmark's
``judge/source_policy.py`` at the pinned commit (we read it as data and do
not import or run the benchmark's code). It is applied to a walk of the
pinned upstream source tree, the same way the judge's ``snapshot()`` walks
the candidate's source roots.
"""

from __future__ import annotations

import fnmatch
import json
import os
from pathlib import Path, PurePosixPath

LIBC_HEADERS = {
    x + ".h"
    for x in (
        "assert complex ctype errno fenv float inttypes iso646 limits locale math setjmp signal "
        "stdalign stdarg stdatomic stdbool stddef stdint stdio stdlib stdnoreturn string tgmath "
        "threads time uchar unistd wchar wctype zlib zconf"
    ).split()
} | {"sitecustomize.py", "usercustomize.py"}


def load_policy(bench: Path, task: str) -> dict:
    doc = json.loads((bench / "tasks" / task / "release.json").read_text())
    return doc.get("source_policy", doc)


def allowed(name: str, policy: dict) -> bool:
    path = PurePosixPath(name)
    if path.is_absolute() or any(p in ("..", ".git", "node_modules", "__pycache__") for p in path.parts):
        return False
    exts = policy["allowed_extensions"]
    if path.suffix not in exts and not any(e.count(".") > 1 and name.endswith(e) for e in exts):
        return False
    if policy.get("allowed_files") is not None and name not in policy["allowed_files"]:
        return False
    if policy.get("allowed_files") is None and any(p in ("openssl", "bits", "sys", "linux", "python3", "node:") for p in path.parts):
        return False
    if path.name in LIBC_HEADERS:
        return False
    if not any(r == "." or name.startswith(r.rstrip("/") + "/") for r in policy["source_roots"]):
        return False
    return not any(fnmatch.fnmatchcase(name, p) or fnmatch.fnmatchcase(path.name, p) for p in policy.get("protected_paths", []))


def editable_files(src: Path, policy: dict) -> list[str]:
    out = []
    for root in policy["source_roots"]:
        folder = src / root
        if not folder.exists():
            continue
        for base, dirs, names in os.walk(folder, followlinks=False):
            dirs[:] = sorted(d for d in dirs if d not in (".git", "node_modules", "__pycache__"))
            for fn in sorted(names):
                rel = (Path(base) / fn).relative_to(src).as_posix()
                if allowed(rel, policy):
                    out.append(rel)
    return sorted(out)
