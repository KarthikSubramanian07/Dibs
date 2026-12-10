#!/usr/bin/env python3
"""Turn lab measurements into speedups with bootstrap intervals.

usage: stats.py MEASUREMENTS.json [--candidate ARM] [--control ARM]
                [--resamples N] [--seed N]

Input is the file written by `workload/run.py bench`. For each unit the
speedup of an arm over the arm "base" is the ratio of medians:
median(base time) / median(arm time). The overall figure weights the units
equally, as the benchmark does: it is the geometric mean of the unit
speedups.

Intervals are 95 percent percentile intervals from a paired bootstrap.
Repetitions are resampled with replacement, keeping the base and arm
observations of one repetition together, independently for each unit, and
the statistic is recomputed for every resample.

The control arm is the baseline measured a second time in the same session
(A/A). Its interval is the noise floor: a candidate whose interval does not
clear it has not been shown to be faster.
"""
import argparse
import json
import math
import random
import statistics
import sys


def percentile(ordered, fraction):
    position = fraction * (len(ordered) - 1)
    low = int(math.floor(position))
    high = min(low + 1, len(ordered) - 1)
    return ordered[low] + (ordered[high] - ordered[low]) * (position - low)


def series(measurements, arm, unit, metric):
    rows = [row for row in measurements["observations"]
            if row["arm"] == arm and row["unit"] == unit and not row["warmup"]]
    rows.sort(key=lambda row: row["repetition"])
    return [row[metric] for row in rows]


def comparison(measurements, arm, metric, resamples, generator):
    """Speedup of `arm` over the arm "base", per unit and overall."""
    units, logs, draws = {}, [], [0.0] * resamples
    for unit in measurements["units"]:
        base = series(measurements, "base", unit, metric)
        other = series(measurements, arm, unit, metric)
        if len(base) != len(other) or not base:
            raise SystemExit("stats: arms base and %s have unequal observations for %s" % (arm, unit))
        count = len(base)
        point = statistics.median(base) / statistics.median(other)
        ratios = []
        for draw in range(resamples):
            picks = [generator.randrange(count) for _ in range(count)]
            ratio = (statistics.median([base[i] for i in picks]) /
                     statistics.median([other[i] for i in picks]))
            ratios.append(ratio)
            draws[draw] += math.log(ratio)
        ratios.sort()
        units[unit] = {
            "speedup": round(point, 4),
            "ci95": [round(percentile(ratios, 0.025), 4), round(percentile(ratios, 0.975), 4)],
            "base_median_ms": round(statistics.median(base), 1),
            "arm_median_ms": round(statistics.median(other), 1),
        }
        logs.append(math.log(point))
    overall = sorted(math.exp(total / len(logs)) for total in draws)
    return {
        "overall": {"speedup": round(math.exp(sum(logs) / len(logs)), 4),
                    "ci95": [round(percentile(overall, 0.025), 4), round(percentile(overall, 0.975), 4)]},
        "units": units,
    }


def verdict(candidate, noise):
    low, high = candidate["overall"]["ci95"]
    floor_low, floor_high = noise["overall"]["ci95"] if noise else (1.0, 1.0)
    if low > max(1.0, floor_high):
        return "faster: the interval clears 1 and the A/A noise floor"
    if high < min(1.0, floor_low):
        return "slower: the interval lies below 1 and the A/A noise floor"
    return "no difference shown: the interval does not clear the A/A noise floor"


def table(title, result, out):
    print(title, file=out)
    print("  %-24s %9s %9s %8s  %s" % ("unit", "base ms", "arm ms", "speedup", "95% interval"), file=out)
    for unit, row in result["units"].items():
        print("  %-24s %9.1f %9.1f %8.3f  [%.3f, %.3f]" % (
            unit, row["base_median_ms"], row["arm_median_ms"], row["speedup"], *row["ci95"]), file=out)
    print("  %-24s %9s %9s %8.3f  [%.3f, %.3f]" % (
        "overall (equal weight)", "", "", result["overall"]["speedup"], *result["overall"]["ci95"]), file=out)


def main():
    parser = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    parser.add_argument("measurements")
    parser.add_argument("--candidate", default="cand")
    parser.add_argument("--control", default="base2")
    parser.add_argument("--resamples", type=int, default=10000)
    parser.add_argument("--seed", type=int, default=1)
    args = parser.parse_args()
    measurements = json.load(open(args.measurements))
    arms = measurements["arms"]
    result = {
        "format": "dibs-lab-bench-v1",
        "judge": "local lab, not the official benchmark judge",
        "pairs": measurements["pairs"], "warmups": measurements["warmups"],
        "resamples": args.resamples, "arms": arms, "elapsed_s": measurements.get("elapsed_s"),
        "cpus": measurements.get("cpus"), "load_average": measurements.get("load_average"),
    }
    out = sys.stderr
    load = measurements.get("load_average")
    if load and measurements.get("cpus"):
        busy = max(load["before"], load["after"]) > 0.75 * measurements["cpus"]
        result["machine_busy"] = busy
        print("load average %.1f before and %.1f after, on %d CPUs" % (
            load["before"], load["after"], measurements["cpus"]), file=out)
        if busy:
            print("the machine was busy: expect wide wall clock intervals, and give the CPU time "
                  "tables more weight or measure again when it is idle", file=out)
    for role, arm in (("candidate", args.candidate), ("noise_floor", args.control)):
        if arm not in arms:
            result[role] = None
            continue
        generator = random.Random(args.seed)
        wall = comparison(measurements, arm, "wall_ms", args.resamples, generator)
        cpu = comparison(measurements, arm, "cpu_ms", args.resamples, generator)
        result[role] = {"arm": arm, "wall": wall, "cpu": cpu}
        label = "candidate against baseline" if role == "candidate" else "baseline against baseline (A/A noise floor)"
        table("%s, wall clock, %d pairs" % (label, measurements["pairs"]), wall, out)
        table("%s, CPU time (user + system), reported and not scored" % label, cpu, out)
    if result["candidate"]:
        # The task scores wall clock, so that verdict comes first. The CPU time
        # verdict is the steadier one on a machine that is doing other work.
        for key, metric, label in (("verdict", "wall", "wall clock"), ("verdict_cpu", "cpu", "CPU time")):
            noise = result["noise_floor"][metric] if result["noise_floor"] else None
            result[key] = verdict(result["candidate"][metric], noise)
            print("verdict (%s): %s" % (label, result[key]), file=out)
    if result["noise_floor"]:
        for metric, label in (("wall", "wall clock"), ("cpu", "CPU time")):
            low, high = result["noise_floor"][metric]["overall"]["ci95"]
            result["noise_floor"]["overall_%s_width_pct" % metric] = round((high - low) * 100, 2)
            print("A/A noise floor, overall %s: [%.3f, %.3f], width %.1f percentage points" % (
                label, low, high, (high - low) * 100), file=out)
    print(json.dumps(result))


if __name__ == "__main__":
    main()
