#!/usr/bin/env python3
"""The lab workload driver: prepare inputs, run, compare, measure.

usage:
  run.py prepare --lab LAB [--git GIT]
  run.py run     --lab LAB --git GIT --out FILE [--units a,b] [--golden FILE]
  run.py compare --golden FILE --observed FILE
  run.py bench   --lab LAB --arm NAME=GIT [--arm NAME=GIT ...] --out FILE
                 [--pairs N] [--warmups N] [--units a,b]

The workload is defined by manifest.json next to this file. It mirrors the
driver of the OptimizationBench task git-history-change-summary
(environment/workload/task.py in https://github.com/replit/optimization-bench):
the same Git arguments and environment, one fresh Git process per commit
batch or merge triple, stdout to a file, and a clock that covers each process
from start to exit and nothing else.
"""
import argparse
import hashlib
import json
import os
import shutil
import signal
import subprocess
import sys
import tempfile
import threading
import time

HERE = os.path.dirname(os.path.abspath(__file__))
MANIFEST = os.path.join(HERE, "manifest.json")

# Environment of every workload process, as in the benchmark driver and runner.
ENV = {
    "LC_ALL": "C.UTF-8", "TZ": "UTC", "GIT_CONFIG_NOSYSTEM": "1",
    "GIT_CONFIG_GLOBAL": "/dev/null", "GIT_ATTR_NOSYSTEM": "1", "GIT_PAGER": "cat",
    "GIT_CONFIG_COUNT": "1", "GIT_CONFIG_KEY_0": "safe.directory",
    "GIT_CONFIG_VALUE_0": "*", "PATH": "/usr/local/bin:/usr/bin:/bin",
}
# A unit takes a few seconds. Anything this slow is a hang.
TIMEOUT_SECONDS = 300
ROLES = ("base", "ours", "theirs")


def say(message):
    print("workload: " + message, file=sys.stderr, flush=True)


def load_manifest():
    with open(MANIFEST, "rb") as stream:
        raw = stream.read()
    return json.loads(raw), hashlib.sha256(raw).hexdigest()


def file_sha256(path):
    digest, size = hashlib.sha256(), 0
    with open(path, "rb") as stream:
        while True:
            block = stream.read(1 << 20)
            if not block:
                return digest.hexdigest(), size
            digest.update(block)
            size += len(block)


def inputs_dir(lab):
    return os.path.join(lab, "inputs")


def check_prepared(lab, manifest_sha256):
    stamp = os.path.join(inputs_dir(lab), "manifest.sha256")
    if not os.path.exists(stamp) or open(stamp).read().strip() != manifest_sha256:
        raise SystemExit("workload: inputs in %s were not prepared from this manifest; run setup.sh" % lab)


def select_units(manifest, names):
    if not names:
        return manifest["units"]
    wanted = names.split(",")
    known = {unit["id"]: unit for unit in manifest["units"]}
    for name in wanted:
        if name not in known:
            raise SystemExit("workload: unknown unit " + name)
    return [known[name] for name in wanted]


# --- prepare -----------------------------------------------------------------

def prepare(lab, git):
    """Write commit lists and extract merge blobs. Untimed, done once at setup.

    As in the benchmark, blobs are extracted by the pristine build and each
    one is hashed again to its object id before use."""
    manifest, manifest_sha256 = load_manifest()
    root = inputs_dir(lab)
    repository = os.path.join(root, "git")
    commits_dir, merge_dir = os.path.join(root, "commits"), os.path.join(root, "merge")
    for directory in (commits_dir, merge_dir):
        if os.path.isdir(directory):
            for parent, _, files in os.walk(directory):
                os.chmod(parent, 0o755)
            shutil.rmtree(directory)
        os.makedirs(directory)
    env = dict(ENV, GIT_OPTIONAL_LOCKS="0", GIT_NO_REPLACE_OBJECTS="1")
    for unit in manifest["units"]:
        if unit["kind"] == "diff-tree":
            with open(os.path.join(commits_dir, unit["id"] + ".txt"), "w") as stream:
                stream.write("".join(commit + "\n" for commit in unit["commits"]))
            continue
        reader = subprocess.Popen([git, "-C", repository, "cat-file", "--batch"], env=env,
                                  stdin=subprocess.PIPE, stdout=subprocess.PIPE)
        total = 0
        for number, triple in enumerate(unit["triples"]):
            directory = os.path.join(merge_dir, "%05d" % number)
            os.makedirs(directory)
            for oid, role in zip(triple["blobs"], ROLES):
                reader.stdin.write(oid.encode() + b"\n")
                reader.stdin.flush()
                header = reader.stdout.readline().split()
                if len(header) != 3 or header[0] != oid.encode() or header[1] != b"blob":
                    raise SystemExit("workload: missing merge blob " + oid)
                size = int(header[2])
                body = reader.stdout.read(size)
                if len(body) != size or reader.stdout.read(1) != b"\n":
                    raise SystemExit("workload: truncated merge blob " + oid)
                if hashlib.sha1(b"blob %d\0" % size + body).hexdigest() != oid:
                    raise SystemExit("workload: merge blob does not match its object id " + oid)
                path = os.path.join(directory, role)
                with open(path, "wb") as stream:
                    stream.write(body)
                os.chmod(path, 0o444)
                total += size
            os.chmod(directory, 0o555)
        reader.stdin.close()
        if reader.wait() != 0:
            raise SystemExit("workload: cat-file failed")
        say("extracted %d merge triples (%d bytes)" % (len(unit["triples"]), total))
    with open(os.path.join(root, "manifest.sha256"), "w") as stream:
        stream.write(manifest_sha256 + "\n")


# --- run ---------------------------------------------------------------------

def warm(lab):
    """Read the object packs once so no timed process pays for cold disk reads.

    The benchmark does the same before its timed steps."""
    objects = os.path.join(inputs_dir(lab), "git", ".git", "objects")
    stores = [objects]
    alternates = os.path.join(objects, "info", "alternates")
    if os.path.exists(alternates):
        stores += [line for line in open(alternates).read().splitlines() if line]
    for store in stores:
        pack = os.path.join(store, "pack")
        if not os.path.isdir(pack):
            continue
        for name in sorted(os.listdir(pack)):
            with open(os.path.join(pack, name), "rb") as stream:
                while stream.read(8 << 20):
                    pass


def timed_process(argv, cwd, stdin_path, env, out_path, err_path):
    """One Git process. The clock covers start to exit. Hashing comes after."""
    with open(out_path, "wb") as out, open(err_path, "wb") as err, \
            open(stdin_path or os.devnull, "rb") as stdin:
        start = time.perf_counter_ns()
        child = subprocess.Popen(argv, cwd=cwd, env=env, stdin=stdin, stdout=out, stderr=err,
                                 start_new_session=True)
        watchdog = threading.Timer(TIMEOUT_SECONDS, os.killpg, (child.pid, signal.SIGKILL))
        watchdog.start()
        try:
            _, status, usage = os.wait4(child.pid, 0)
        finally:
            end = time.perf_counter_ns()
            watchdog.cancel()
    child.returncode = os.waitstatus_to_exitcode(status)
    stdout_sha256, stdout_bytes = file_sha256(out_path)
    stderr_sha256, stderr_bytes = file_sha256(err_path)
    call = {"exit": child.returncode, "stdout_sha256": stdout_sha256, "stdout_bytes": stdout_bytes,
            "stderr_sha256": stderr_sha256, "stderr_bytes": stderr_bytes}
    return call, end - start, int((usage.ru_utime + usage.ru_stime) * 1e9)


def run_unit(lab, unit, git, scratch):
    """All processes of one unit, in manifest order."""
    home, tmp = os.path.join(scratch, "home"), os.path.join(scratch, "tmp")
    os.makedirs(home, exist_ok=True)
    os.makedirs(tmp, exist_ok=True)
    env = dict(ENV, HOME=home, TMPDIR=tmp)
    out, err = os.path.join(scratch, "stdout"), os.path.join(scratch, "stderr")
    root = inputs_dir(lab)
    calls, wall, cpu = [], 0, 0
    if unit["kind"] == "diff-tree":
        argv = [git] + [arg.replace("{repository}", os.path.join(root, "git")) for arg in unit["argv"]]
        steps = [(argv, scratch, os.path.join(root, "commits", unit["id"] + ".txt"))]
    else:
        steps = [([git] + unit["argv"], os.path.join(root, "merge", "%05d" % number), None)
                 for number in range(len(unit["triples"]))]
    for argv, cwd, stdin_path in steps:
        call, wall_ns, cpu_ns = timed_process(argv, cwd, stdin_path, env, out, err)
        calls.append(call)
        wall += wall_ns
        cpu += cpu_ns
    return {"id": unit["id"], "wall_ms": round(wall / 1e6, 3), "cpu_ms": round(cpu / 1e6, 3), "calls": calls}


def scratch_dir(lab):
    parent = os.path.join(lab, "tmp")
    os.makedirs(parent, exist_ok=True)
    return tempfile.mkdtemp(prefix="run-", dir=parent)


def check_git(git):
    git = os.path.abspath(git)
    if not (os.path.isfile(git) and os.access(git, os.X_OK)):
        raise SystemExit("workload: no executable git at " + git)
    return git


def run(lab, git, out, names, golden_path=None):
    """One pass over the workload. With golden outputs given, every unit is
    compared as soon as it ends and the pass stops at the first difference."""
    manifest, manifest_sha256 = load_manifest()
    check_prepared(lab, manifest_sha256)
    git = check_git(git)
    expected = None
    if golden_path:
        golden = json.load(open(golden_path))
        if golden["manifest_sha256"] != manifest_sha256:
            raise SystemExit("workload: golden outputs come from a different manifest; run setup.sh")
        expected = {unit["id"]: unit for unit in golden["units"]}
    warm(lab)
    scratch = scratch_dir(lab)
    units, reason = [], None
    try:
        for unit in select_units(manifest, names):
            units.append(run_unit(lab, unit, git, scratch))
            if expected is not None:
                reason = difference(expected[unit["id"]], units[-1], unit)
                if reason:
                    break
    finally:
        shutil.rmtree(scratch, ignore_errors=True)
    result = {"format": "dibs-lab-outputs-v1", "manifest_sha256": manifest_sha256, "git": git, "units": units}
    with open(out, "w") as stream:
        json.dump(result, stream, indent=1)
        stream.write("\n")
    say("ran %d units in %.0f ms of process time" % (len(units), sum(unit["wall_ms"] for unit in units)))
    if reason:
        print(reason)
        raise SystemExit(1)


# --- compare -----------------------------------------------------------------

def difference(expected_unit, observed_unit, manifest_unit=None):
    """First difference between two results of one unit, or None."""
    name = expected_unit["id"]
    expected, observed = expected_unit["calls"], observed_unit["calls"]
    if len(expected) != len(observed):
        return "unit %s ran %d processes, baseline ran %d" % (name, len(observed), len(expected))
    for index, (want, got) in enumerate(zip(expected, observed)):
        where = "unit %s process %d of %d" % (name, index + 1, len(expected))
        if manifest_unit and manifest_unit["kind"] == "merge-file":
            triple = manifest_unit["triples"][index]
            where += " (%s in merge %s)" % (triple["path"], triple["merge"][:12])
        if got["exit"] != want["exit"]:
            return "%s: exit status %d, baseline %d" % (where, got["exit"], want["exit"])
        if got["stdout_sha256"] != want["stdout_sha256"]:
            return "%s: stdout differs from baseline (%d bytes sha256 %s, baseline %d bytes sha256 %s)" % (
                where, got["stdout_bytes"], got["stdout_sha256"][:16],
                want["stdout_bytes"], want["stdout_sha256"][:16])
        if got["stderr_sha256"] != want["stderr_sha256"]:
            return "%s: stderr differs from baseline (%d bytes, baseline %d bytes)" % (
                where, got["stderr_bytes"], want["stderr_bytes"])
    return None


def compare(golden_path, observed_path):
    golden, observed = json.load(open(golden_path)), json.load(open(observed_path))
    if golden["manifest_sha256"] != observed["manifest_sha256"]:
        return "outputs come from different workload manifests"
    manifest, manifest_sha256 = load_manifest()
    described = {unit["id"]: unit for unit in manifest["units"]} \
        if manifest_sha256 == golden["manifest_sha256"] else {}
    seen = {unit["id"]: unit for unit in observed["units"]}
    for unit in golden["units"]:
        if unit["id"] not in seen:
            return "unit %s was not run" % unit["id"]
        reason = difference(unit, seen[unit["id"]], described.get(unit["id"]))
        if reason:
            return reason
    return None


# --- bench -------------------------------------------------------------------

def bench(lab, arms, out, pairs, warmups, names):
    """Interleaved repeated runs of every arm, unit by unit.

    Within one repetition each unit is run once per arm, back to back, and the
    arm that goes first rotates from one repetition to the next. Every timed
    process is also checked against the golden outputs."""
    manifest, manifest_sha256 = load_manifest()
    check_prepared(lab, manifest_sha256)
    golden = json.load(open(os.path.join(lab, "golden.json")))
    if golden["manifest_sha256"] != manifest_sha256:
        raise SystemExit("workload: golden outputs come from a different manifest; run setup.sh")
    expected = {unit["id"]: unit for unit in golden["units"]}
    arms = [(name, check_git(git)) for name, git in arms]
    units = select_units(manifest, names)
    warm(lab)
    scratch = scratch_dir(lab)
    observations = []
    started = time.time()
    load_before = os.getloadavg()[0]
    try:
        for repetition in range(-warmups, pairs):
            shift = repetition % len(arms)
            order = arms[shift:] + arms[:shift]
            for unit in units:
                for position, (name, git) in enumerate(order):
                    result = run_unit(lab, unit, git, scratch)
                    reason = difference(expected[unit["id"]], result, unit)
                    if reason:
                        say("arm %s: %s" % (name, reason))
                        raise SystemExit(2)
                    observations.append({
                        "repetition": repetition, "warmup": repetition < 0, "unit": unit["id"],
                        "arm": name, "position": position,
                        "wall_ms": result["wall_ms"], "cpu_ms": result["cpu_ms"]})
            label = "warmup" if repetition < 0 else "pair %d of %d" % (repetition + 1, pairs)
            say("%s done (%.0f s elapsed)" % (label, time.time() - started))
    finally:
        shutil.rmtree(scratch, ignore_errors=True)
    result = {
        "format": "dibs-lab-measurements-v1", "manifest_sha256": manifest_sha256,
        "arms": dict(arms), "units": [unit["id"] for unit in units],
        "pairs": pairs, "warmups": warmups, "elapsed_s": round(time.time() - started, 1),
        "cpus": os.cpu_count(),
        "load_average": {"before": round(load_before, 2), "after": round(os.getloadavg()[0], 2)},
        "observations": observations}
    with open(out, "w") as stream:
        json.dump(result, stream, indent=1)
        stream.write("\n")


def main():
    parser = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    commands = parser.add_subparsers(dest="command", required=True)
    sub = commands.add_parser("prepare")
    sub.add_argument("--lab", required=True)
    sub.add_argument("--git")
    sub = commands.add_parser("run")
    sub.add_argument("--lab", required=True)
    sub.add_argument("--git", required=True)
    sub.add_argument("--out", required=True)
    sub.add_argument("--units")
    sub.add_argument("--golden", help="stop with exit status 1 at the first unit that differs from this file")
    sub = commands.add_parser("compare")
    sub.add_argument("--golden", required=True)
    sub.add_argument("--observed", required=True)
    sub = commands.add_parser("bench")
    sub.add_argument("--lab", required=True)
    sub.add_argument("--arm", action="append", required=True, metavar="NAME=GIT")
    sub.add_argument("--out", required=True)
    sub.add_argument("--pairs", type=int, default=7)
    sub.add_argument("--warmups", type=int, default=1)
    sub.add_argument("--units")
    args = parser.parse_args()

    if args.command == "compare":
        reason = compare(args.golden, args.observed)
        if reason:
            print(reason)
            raise SystemExit(1)
        return
    lab = os.path.realpath(args.lab)
    if args.command == "prepare":
        prepare(lab, check_git(args.git or os.path.join(lab, "baseline", "git")))
    elif args.command == "run":
        run(lab, args.git, args.out, args.units, args.golden)
    else:
        arms = [tuple(arm.split("=", 1)) for arm in args.arm]
        if args.pairs < 1 or args.warmups < 0 or any(len(arm) != 2 for arm in arms):
            parser.error("need --pairs >= 1, --warmups >= 0 and arms as NAME=GIT")
        bench(lab, arms, args.out, args.pairs, args.warmups, args.units)


if __name__ == "__main__":
    main()
