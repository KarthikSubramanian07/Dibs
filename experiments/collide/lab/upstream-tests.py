#!/usr/bin/env python3
"""Run selected upstream Git test scripts and compare outcomes per test.

usage:
  upstream-tests.py run --tree TREE --out FILE [--scratch DIR] [--jobs N]
                        [--skip SPEC] SCRIPT...
  upstream-tests.py compare --pristine FILE --observed FILE

`run` executes each script from TREE/t against the Git built in TREE and
records, for every test in it, the number, the title and the outcome. The
task this lab mirrors requires that outcomes stay as they are on the pristine
source, failures included, so `compare` checks for identical outcomes rather
than for success.

As in the task's own command, the scripts run with GIT_TEST_INSTALLED and
GIT_EXEC_PATH set to the tree. That also means they never go through
bin-wrappers, whose scripts carry absolute paths.
"""
import argparse
import concurrent.futures
import json
import os
import re
import shutil
import subprocess
import sys
import time

RESULT = re.compile(r"^(ok|not ok) (\d+)(?: - (.*)| (# skip .*))?$")
TIMEOUT_SECONDS = 900


def outcome(word, rest):
    rest = rest or ""
    if word == "ok":
        if rest.startswith("# skip"):
            return "skip"
        if rest.endswith("# TODO known breakage vanished"):
            return "fixed"
        return "pass"
    if rest.endswith("# TODO known breakage"):
        return "known-breakage"
    return "fail"


def run_script(tree, script, scratch, skip):
    env = {key: value for key, value in os.environ.items()
           if not key.startswith("GIT_") and key not in ("TEST_OUTPUT_DIRECTORY", "HARNESS_ACTIVE")}
    env.update({
        "GIT_TEST_INSTALLED": tree, "GIT_EXEC_PATH": tree,
        "TEST_OUTPUT_DIRECTORY": scratch, "TERM": "dumb",
    })
    if skip:
        env["GIT_SKIP_TESTS"] = skip
    started = time.perf_counter()
    try:
        done = subprocess.run(["/bin/sh", "./" + script], cwd=os.path.join(tree, "t"), env=env,
                              stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                              stderr=subprocess.STDOUT, timeout=TIMEOUT_SECONDS)
        code, text = done.returncode, done.stdout.decode("utf-8", "replace")
    except subprocess.TimeoutExpired as expired:
        code, text = -1, (expired.stdout or b"").decode("utf-8", "replace") + "\n# timed out\n"
    tests = []
    for line in text.splitlines():
        match = RESULT.match(line)
        if match:
            word, number, rest = match.group(1), match.group(2), match.group(3) or match.group(4)
            title = re.sub(r"^# skip | # TODO known breakage( vanished)?$", "", rest or "")
            tests.append({"n": int(number), "title": title, "outcome": outcome(word, rest)})
    counts = {}
    for test in tests:
        counts[test["outcome"]] = counts.get(test["outcome"], 0) + 1
    summary = ", ".join("%d %s" % (counts[key], key) for key in sorted(counts)) or "no tests ran"
    return script, {"exit": code, "ms": int((time.perf_counter() - started) * 1000),
                    "summary": summary, "tests": tests}, text


def run(args):
    tree = os.path.realpath(args.tree)
    for script in args.scripts:
        if not os.path.isfile(os.path.join(tree, "t", script)):
            raise SystemExit("upstream-tests: no such script t/" + script)
    if not os.access(os.path.join(tree, "git"), os.X_OK):
        raise SystemExit("upstream-tests: %s has no built git" % tree)
    scratch = os.path.realpath(args.scratch or os.path.join(tree, "t"))
    if args.scratch:
        shutil.rmtree(scratch, ignore_errors=True)
        os.makedirs(scratch)
    scripts = {}
    with concurrent.futures.ThreadPoolExecutor(max_workers=args.jobs) as pool:
        jobs = [pool.submit(run_script, tree, script, scratch, args.skip) for script in args.scripts]
        for job in jobs:
            script, result, text = job.result()
            scripts[script] = result
            with open(os.path.join(scratch, script + ".log"), "w") as stream:
                stream.write(text)
            print("upstream-tests: %s: %s (exit %d, %d ms)" % (
                script, result["summary"], result["exit"], result["ms"]), file=sys.stderr)
    with open(args.out, "w") as stream:
        json.dump({"format": "dibs-lab-tests-v1", "skip": args.skip or "", "scripts": scripts}, stream, indent=1)
        stream.write("\n")
    if args.scratch and not args.keep:
        # Keep the per-script logs, drop the trash directories.
        for name in os.listdir(scratch):
            if not name.endswith(".log"):
                shutil.rmtree(os.path.join(scratch, name), ignore_errors=True)


def compare(args):
    pristine = json.load(open(args.pristine))["scripts"]
    observed = json.load(open(args.observed))["scripts"]
    for script, want in pristine.items():
        got = observed.get(script)
        if got is None:
            return "%s was not run" % script
        want_tests = {test["n"]: test for test in want["tests"]}
        got_tests = {test["n"]: test for test in got["tests"]}
        for number, test in want_tests.items():
            seen = got_tests.get(number)
            if seen is None:
                return "%s test %d (%s) did not run; pristine outcome is %s" % (
                    script, number, test["title"], test["outcome"])
            if seen["title"] != test["title"]:
                return "%s test %d changed identity" % (script, number)
            if seen["outcome"] != test["outcome"]:
                return "%s test %d (%s): %s, pristine outcome is %s" % (
                    script, number, test["title"], seen["outcome"], test["outcome"])
        if len(got_tests) != len(want_tests):
            return "%s ran %d tests, pristine ran %d" % (script, len(got_tests), len(want_tests))
        if got["exit"] != want["exit"]:
            return "%s exited with %d, pristine exit is %d" % (script, got["exit"], want["exit"])
    return None


def main():
    parser = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    commands = parser.add_subparsers(dest="command", required=True)
    sub = commands.add_parser("run")
    sub.add_argument("--tree", required=True)
    sub.add_argument("--out", required=True)
    sub.add_argument("--scratch", help="directory for trash directories and logs (default: TREE/t)")
    sub.add_argument("--keep", action="store_true", help="keep trash directories")
    sub.add_argument("--jobs", type=int, default=4)
    sub.add_argument("--skip", help="value for GIT_SKIP_TESTS")
    sub.add_argument("scripts", nargs="+", metavar="SCRIPT")
    sub = commands.add_parser("compare")
    sub.add_argument("--pristine", required=True)
    sub.add_argument("--observed", required=True)
    args = parser.parse_args()
    if args.command == "run":
        run(args)
    else:
        reason = compare(args)
        if reason:
            print(reason)
            raise SystemExit(1)


if __name__ == "__main__":
    main()
