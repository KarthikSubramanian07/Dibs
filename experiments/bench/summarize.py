#!/usr/bin/env python3
"""Turn one bench-judge output directory into a short report and a compact record.

    summarize.py <out-dir> [--json FILE] [--markdown FILE]
                 [--run-url URL] [--run-id ID] [--commit SHA] [--ref REF]

Nothing here computes a score. Every number is copied from files the judge
or the host wrote. A field the run did not produce is null.
"""
import argparse
import json
from pathlib import Path

LABEL = (
    "Not an official OptimizationBench score. This is the benchmark's own judge "
    "(release optimbench-v1.0.0, provisional mode, pinned task image) run on a "
    "host that does not match the benchmark's scoring configuration. The "
    "benchmark specifies an Intel x86-64 machine with 8 dedicated judge CPUs, "
    "16 GiB and SMT off, and reports claimable:false anywhere else. Correctness "
    "verdicts carry over to any host. Timings, speedups and OptimScore from "
    "this host are diagnostic only and must not be compared with, or quoted "
    "next to, numbers from the reference machine."
)


def load(path):
    try:
        return json.loads(Path(path).read_text())
    except (OSError, ValueError):
        return None


def text(path):
    try:
        return Path(path).read_text()
    except OSError:
        return None


def pick(mapping, *keys):
    return {key: (mapping or {}).get(key) for key in keys}


IMAGE_CHECK_LABEL = (
    "Not a judge result and not a score. This is the public check that the task's "
    "own instruction.md gives an agent, run inside the pinned task image without "
    "network: rebuild, compare the seven public outputs byte for byte, run the nine "
    "selected upstream suites. It uses no held-out inputs and measures no time."
)


def image_check(out):
    log = text(Path(out) / "image-check.log")
    if log is None:
        return None
    lines = log.rstrip().splitlines()
    totals = {}
    for line in lines:
        parts = line.split()
        if len(parts) == 2 and parts[0] in ("fixed", "success", "failed", "broken", "total") and parts[1].isdigit():
            totals[parts[0]] = int(parts[1])
    return {"scope": "the task image's own public check from instruction.md; not the judge",
            "public_check_passed": "PUBLIC CHECK PASSED" in lines,
            "upstream_suites": totals or None,
            "upstream_suites_exit_note": next((line for line in lines if line.startswith("UPSTREAM SUITES EXIT")), None)}


def record(out, args):
    out = Path(out)
    result = load(out / "result/result.json")
    measurements = load(out / "result/measurements.json")
    facts = load(out / "run-facts.json") or {}
    host = load(out / "host-facts.json")
    outer = load(out / "outer-host-facts.json")
    vm = load(out / "vm-facts.json")
    blocked = (text(out / "blocked-at.txt") or "").strip() or facts.get("blocked_at")
    score = None
    if result is not None:
        score = pick(result, "status", "correct", "claimable", "provisional", "mode", "public_only",
                     "speedup", "optim_score", "score_basis", "candidate_ci95", "cpu_ratio",
                     "timing_performed", "aa_sampling_performed", "upstream_gate", "gate_profile",
                     "needs_review", "flagged_gates", "reasons", "cpu_class", "seed", "protocol",
                     "source_sha256", "build_sha256", "reference_build_sha256", "image")
        score["claimability_reasons"] = (result.get("claimability") or {}).get("reasons")
        score["quality_noisy"] = (result.get("quality") or {}).get("noisy")
        score["aa_precision_passed"] = (result.get("aa_precision") or {}).get("passed")
        score["aa_noise_floor"] = result.get("aa_noise_floor")
        score["generic_gates_status"] = (result.get("generic_gates") or {}).get("status")
        score["cpu_correctness_gate_passed"] = (result.get("cpu_correctness_gate") or {}).get("passed")
        score["judge_host"] = pick(result.get("host"), "model", "kernel", "architecture",
                                   "online_cpu_count", "available_cpu_count", "pinning_took_effect",
                                   "requested_cores", "virtualization")
    if measurements is not None and score is not None:
        score["aa_passed"] = measurements.get("aa_passed")
        score["diagnostic_only"] = measurements.get("diagnostic_only")
    return {
        "schema": "dibs-bench-judge-result-v1",
        "label": IMAGE_CHECK_LABEL if facts.get("mode") == "image-check" else LABEL,
        "task": facts.get("task"),
        "candidate": facts.get("candidate"),
        "mode": facts.get("mode"),
        "host_kind": "kvm-guest-on-hosted-runner" if vm else "hosted-runner",
        "run_url": args.run_url, "run_id": args.run_id, "commit": args.commit, "ref": args.ref,
        "benchmark": facts.get("benchmark"),
        "task_image": facts.get("task_image"),
        "blocked_at": blocked or None,
        "judge_exit_code": facts.get("judge_exit_code"),
        "score": score,
        "judge_summary_txt": text(out / "result/summary.txt"),
        "image_check": image_check(out),
        "host": host, "outer_host": outer, "vm": vm,
        "stages": facts.get("stages"),
    }


def markdown(value):
    host, outer, vm, score = value["host"] or {}, value["outer_host"], value["vm"], value["score"]
    lines = [f"## bench-judge: {value['candidate']} ({value['mode']})", "", f"> {value['label']}", ""]
    lines += ["### Host", "", "| Fact | Where the judge ran |" + (" Machine underneath |" if outer else ""),
              "| --- | --- |" + (" --- |" if outer else "")]
    rows = [("CPU model", "cpu_model"), ("Vendor", "cpu_vendor"), ("Logical CPUs", "logical_cpus"),
            ("Threads per core", "threads_per_core"), ("Memory (GiB)", "memory_total_gib"),
            ("Virtualization", "virtualization"), ("Kernel", "kernel"), ("Docker", "docker_server")]
    for title, key in rows:
        lines.append(f"| {title} | {host.get(key)} |" + (f" {outer.get(key)} |" if outer else ""))
    if vm:
        lines += ["", f"The judge ran inside a KVM guest: {vm['oversubscription']}, "
                      f"{vm['guest_memory_mib']} MiB. The guest's CPUs take turns on the host's."]
    lines += ["", "### Judge", ""]
    if value["blocked_at"]:
        lines.append(f"The pipeline stopped before the judge finished, at stage `{value['blocked_at']}`.")
    if value["image_check"]:
        lines += ["This run did not call the judge. It ran the task image's own public check.",
                  "", f"Public outputs match: `{value['image_check']['public_check_passed']}`", "",
                  f"Upstream suites (TAP totals): `{json.dumps(value['image_check']['upstream_suites'])}`"]
    elif score is None:
        lines.append("The judge wrote no result.json.")
    else:
        lines += ["| Field | Value |", "| --- | --- |"]
        for key in ("status", "correct", "claimable", "public_only", "timing_performed", "speedup",
                    "optim_score", "score_basis", "candidate_ci95", "quality_noisy", "aa_passed",
                    "aa_precision_passed", "upstream_gate", "generic_gates_status",
                    "cpu_correctness_gate_passed", "flagged_gates", "claimability_reasons", "reasons"):
            if score.get(key) is not None:
                lines.append(f"| {key} | `{json.dumps(score[key])}` |")
        lines.append(f"| judge exit code | `{value['judge_exit_code']}` |")
    if value["judge_summary_txt"]:
        lines += ["", "What the judge printed (summary.txt):", "", "```", value["judge_summary_txt"].rstrip(), "```"]
    if value["stages"]:
        lines += ["", "### Stages", "", "| Stage | Exit | Seconds |", "| --- | --- | --- |"]
        lines += [f"| {row['stage']} | {row['exit_code']} | {row['seconds']} |" for row in value["stages"]]
    return "\n".join(lines) + "\n"


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("out")
    parser.add_argument("--json")
    parser.add_argument("--markdown")
    parser.add_argument("--run-url")
    parser.add_argument("--run-id")
    parser.add_argument("--commit")
    parser.add_argument("--ref")
    args = parser.parse_args()
    value = record(args.out, args)
    if args.json:
        Path(args.json).parent.mkdir(parents=True, exist_ok=True)
        Path(args.json).write_text(json.dumps(value, indent=2) + "\n")
    report = markdown(value)
    if args.markdown:
        with open(args.markdown, "a") as stream:
            stream.write(report)
    else:
        print(report)


if __name__ == "__main__":
    main()
