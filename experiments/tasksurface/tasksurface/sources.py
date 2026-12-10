"""Pinned inputs: the benchmark at its tag and each task's upstream source.

Everything is fetched into a cache directory outside the repository
(``$TASKSURFACE_CACHE``, default ``~/.cache/dibs-tasksurface``), checked
against the SHA-256 the benchmark pins, and treated as data: nothing from the
benchmark or the upstream projects is imported or executed by the static
analysis.
"""

from __future__ import annotations

import hashlib
import os
import subprocess
import tarfile
import urllib.request
from pathlib import Path

BENCH_URL = "https://github.com/replit/optimization-bench.git"
BENCH_TAG = "optimbench-v1.0.0"
BENCH_COMMIT = "c119e10b36b824a244ee01aa879b99ebfccf5bc8"

# From each task's environment/source.lock.json at BENCH_COMMIT.
SOURCES = {
    "git": {
        "url": "https://codeload.github.com/git/git/tar.gz/a018953688f1b10bddf91bff8747068f5f4746a4",
        "sha256": "898ecd505bcec4390b3b7b2c1882509af3f11f3b62c56147d19f01e2a4e81355",
        "version": "Git 2.56.0 (a018953)",
    },
    "sqlite": {
        "url": "https://codeload.github.com/sqlite/sqlite/tar.gz/57520227c95396ce39ba6ecaac8d475b78dd3964",
        "sha256": "11e88a37e198edb4895357a160651017da0fe9cf83e4a988503e35d9bb2d97b8",
        "version": "SQLite 57520227",
    },
    "sqlglot": {
        "url": "https://codeload.github.com/tobymao/sqlglot/tar.gz/5d16fa83bfb8f3582eaffa4b99c7d05a061d8a76",
        "sha256": "d553b6eddad6e7bdeb55b05a54e722e230b3a0cf2c3ce06cdd8558677d5dadd9",
        "version": "SQLGlot 30.21.0 (5d16fa8)",
    },
    "numpy": {
        "url": "https://files.pythonhosted.org/packages/95/b0/c7453d0b6e2073c3264468b106ee1563750cecc910965e67357e3698c83e/numpy-2.5.4.tar.gz",
        "sha256": "9a94cf751c9ad8ebaa835bcd3d40dacf8534ad086b88c38029b65123c7999d2a",
        "version": "NumPy 2.5.4 sdist",
    },
}


def cache_dir() -> Path:
    d = Path(os.environ.get("TASKSURFACE_CACHE", Path.home() / ".cache" / "dibs-tasksurface"))
    d.mkdir(parents=True, exist_ok=True)
    return d


def sha256(path: Path) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def source(name: str) -> Path:
    """Download, verify and extract one pinned upstream source; return its root."""
    spec = SOURCES[name]
    root = cache_dir() / "src" / name
    stamp = root / ".tasksurface-sha256"
    if stamp.exists() and stamp.read_text().strip() == spec["sha256"]:
        return root
    tgz = cache_dir() / f"{name}.tar.gz"
    if not tgz.exists() or sha256(tgz) != spec["sha256"]:
        urllib.request.urlretrieve(spec["url"], tgz)
    got = sha256(tgz)
    if got != spec["sha256"]:
        raise RuntimeError(f"{name}: sha256 {got} does not match the pin {spec['sha256']}")
    root.mkdir(parents=True, exist_ok=True)
    with tarfile.open(tgz) as tf:
        for m in tf.getmembers():
            parts = Path(m.name).parts[1:]
            if not parts or m.issym() or m.islnk() or ".." in parts:
                continue
            m.name = str(Path(*parts))
            tf.extract(m, root, filter="data")
    stamp.write_text(spec["sha256"])
    return root


def bench() -> Path:
    """The benchmark repository at the pinned commit (LFS bodies not fetched)."""
    root = cache_dir() / "optimization-bench"
    env = dict(os.environ, GIT_LFS_SKIP_SMUDGE="1")
    if not (root / ".git").exists():
        root.mkdir(parents=True, exist_ok=True)
        subprocess.run(["git", "init", "-q"], cwd=root, check=True, env=env)
        subprocess.run(["git", "remote", "add", "origin", BENCH_URL], cwd=root, check=True, env=env)
    head = subprocess.run(["git", "rev-parse", "HEAD"], cwd=root, capture_output=True, text=True, env=env)
    if head.stdout.strip() != BENCH_COMMIT:
        subprocess.run(["git", "fetch", "-q", "--depth", "1", "origin", BENCH_COMMIT], cwd=root, check=True, env=env)
        subprocess.run(["git", "checkout", "-q", BENCH_COMMIT], cwd=root, check=True, env=env)
    return root
