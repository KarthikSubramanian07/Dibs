#!/usr/bin/env python3
"""Print the facts about this host that decide what a timing result means.

Standard library only, Linux only. Every value is read from the running
system; a value that cannot be read is reported as null, never guessed.
"""
import json
import os
import platform
import shutil
import subprocess


def read(path):
    try:
        with open(path) as stream:
            return stream.read().strip()
    except OSError:
        return None


def run(*command):
    try:
        done = subprocess.run(command, capture_output=True, text=True, timeout=20)
    except (OSError, subprocess.SubprocessError):
        return None
    return done.stdout.strip() if done.returncode == 0 else None


def lscpu():
    text = run("lscpu", "-J")
    if not text:
        return {}
    rows = {}

    def walk(items):
        for item in items:
            rows[item["field"].rstrip(":")] = item.get("data")
            walk(item.get("children", []))

    walk(json.loads(text)["lscpu"])
    return rows


def main():
    cpu = lscpu()
    cpuinfo = read("/proc/cpuinfo") or ""
    meminfo = dict(line.split(":", 1) for line in (read("/proc/meminfo") or "").splitlines() if ":" in line)
    total_kb = int(meminfo["MemTotal"].split()[0]) if "MemTotal" in meminfo else None
    siblings = sorted({read(f"/sys/devices/system/cpu/cpu{n}/topology/thread_siblings_list") or ""
                       for n in range(os.cpu_count() or 0)})
    disk = shutil.disk_usage(os.getcwd())
    facts = {
        "cpu_model": cpu.get("Model name"),
        "cpu_vendor": cpu.get("Vendor ID"),
        "architecture": platform.machine(),
        "logical_cpus": os.cpu_count(),
        "usable_cpus": len(os.sched_getaffinity(0)),
        "sockets": cpu.get("Socket(s)"),
        "cores_per_socket": cpu.get("Core(s) per socket"),
        "threads_per_core": cpu.get("Thread(s) per core"),
        "thread_sibling_groups": siblings,
        "smt_active": read("/sys/devices/system/cpu/smt/active"),
        "hypervisor_flag": " hypervisor" in cpuinfo,
        "hypervisor_vendor": cpu.get("Hypervisor vendor"),
        "virtualization": run("systemd-detect-virt"),
        "product_name": read("/sys/class/dmi/id/product_name"),
        "memory_total_gib": round(total_kb / 1048576, 2) if total_kb else None,
        "disk_free_gib_cwd": round(disk.free / 2**30, 1),
        "kernel": platform.release(),
        "os": (read("/etc/os-release") or "").split('PRETTY_NAME="')[-1].split('"')[0] or None,
        "cgroup_fs": run("stat", "-fc", "%T", "/sys/fs/cgroup"),
        "docker_server": run("docker", "version", "--format", "{{.Server.Version}}"),
        "kvm_device": os.path.exists("/dev/kvm"),
        "python": platform.python_version(),
        "runner_image": os.environ.get("ImageOS"),
        "runner_image_version": os.environ.get("ImageVersion"),
    }
    print(json.dumps(facts, indent=2))


if __name__ == "__main__":
    main()
