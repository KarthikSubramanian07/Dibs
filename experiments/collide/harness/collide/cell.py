"""Run one cell: one arm, N agents, one model, one time budget, one seed.

Arms:

- none:   no coordination. Agents work blind. When an agent finishes, its
          branch is merged into the cell trunk with plain Git, in the order
          agents finish. A conflict abandons the branch. A clean merge goes
          onto the trunk and the check runs; a failing check is reverted.
- claims: simon keeps claims and every edit goes through the dibs PreToolUse
          hook (with --auto-claim). No gate: branches are merged at the end
          with plain Git exactly as in `none`.
- gate:   no claims. Agents land through simon's gate (`dibs land`), which
          checks every landing on the merged tree before the trunk moves.
- both:   claims with the hook, and landing through the gate.

Each cell gets its own trunk branch `cell/<run-id>` in the lab, started at
the lab baseline, so cells never see each other's work.

An agent's spend is "wasted" when none of its changes reached the trunk.
"""

from __future__ import annotations

import json
import os
import platform
import shlex
import signal
import socket
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.request
from dataclasses import dataclass, field
from pathlib import Path

from collide import events, gitops, prices, prompt
from collide.stream import Meter

ARMS = ("none", "claims", "gate", "both")
# PROTOCOL section 8: the ablation each arm is, in simon's words.
ABLATION = {"none": "no-claims,no-gate", "claims": "no-gate", "gate": "no-claims", "both": "none"}
HERE = Path(__file__).resolve().parent
REPO = HERE.parents[3]


@dataclass
class Config:
    arm: str
    agents: int
    model: str
    budget_s: int
    seed: int
    run_id: str
    out_root: Path
    lab: Path
    lab_scripts: Path
    dibs: Path
    simon: Path
    claude: str = "claude"
    dry_run: bool = False
    check: str = "quick"  # quick | full | none
    bench_runs: int = 5  # 0 skips the bench
    final_check: bool = True
    keep_worktrees: bool = False
    cost_every_s: float = 15.0
    pace: float = 1.0  # fake agent step time
    breaker: int = 3  # fake agent that breaks the build, -1 for none
    lease: str = "120s"
    max_usd_per_agent: float | None = None
    critical_memory_s: float = 30.0
    effort: str = "high"
    command: list[str] = field(default_factory=list)


@dataclass
class Agent:
    name: str
    index: int
    tree: Path | None = None
    branch: str = ""
    token: str = ""
    proc: subprocess.Popen | None = None
    meter: Meter = field(default_factory=Meter)
    started: float = 0.0
    ended: float = 0.0
    killed: bool = False
    exit_code: int | None = None
    outcome: dict = field(default_factory=dict)
    left: bool = False


class Simon:
    """A simon process for one cell."""

    def __init__(self, cfg: Config, trunk_branch: str, data: Path, check_cmd: str, log: Path, flags: list[str]):
        self.port = free_port()
        self.url = f"http://127.0.0.1:{self.port}"
        self.data = data
        args = [str(cfg.simon), "--repo", str(cfg.lab / "trunk.git"), "--trunk", trunk_branch,
                "--check", check_cmd, "--listen", f"127.0.0.1:{self.port}", "--data", str(data),
                "--dibs", str(cfg.dibs), "--lease", cfg.lease, "--keep-scratch", "--check-timeout", "15m", *flags]
        self.args = args
        self.log = log.open("a")
        env = dict(os.environ, DIBS_LAB=str(cfg.lab))
        self.proc = subprocess.Popen(args, stdout=self.log, stderr=subprocess.STDOUT, env=env)
        deadline = time.time() + 60
        while time.time() < deadline:
            try:
                if self.get("/v1/healthz").get("ok"):
                    return
            except OSError:
                pass
            if self.proc.poll() is not None:
                raise RuntimeError(f"simon exited with {self.proc.returncode}; see {log}")
            time.sleep(0.2)
        raise RuntimeError(f"simon did not come up; see {log}")

    def request(self, method: str, path: str, body: dict | None = None, token: str | None = None, timeout: float = 30) -> tuple[int, dict]:
        data = json.dumps(body).encode() if body is not None else None
        req = urllib.request.Request(self.url + path, data=data, method=method)
        req.add_header("Content-Type", "application/json")
        if token:
            req.add_header("Authorization", f"Bearer {token}")
        try:
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                return resp.status, json.loads(resp.read() or b"null")
        except urllib.error.HTTPError as e:
            return e.code, json.loads(e.read() or b"null")

    def get(self, path: str) -> dict:
        return self.request("GET", path)[1]

    def stop(self) -> None:
        if self.proc.poll() is None:
            self.proc.send_signal(signal.SIGINT)
            try:
                self.proc.wait(timeout=60)
            except subprocess.TimeoutExpired:
                self.proc.kill()
                self.proc.wait()
        self.log.close()


def free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def simon_flags(simon: Path) -> set[str]:
    """Which optional switches this simon build has."""
    proc = subprocess.run([str(simon), "--help"], capture_output=True, text=True)
    text = proc.stdout + proc.stderr
    return {flag for flag in ("no-claims", "no-gate") if f"-{flag}" in text}


def version_of(cmd: list[str]) -> str:
    try:
        proc = subprocess.run(cmd, capture_output=True, text=True, timeout=30)
        return (proc.stdout or proc.stderr).strip().splitlines()[0] if (proc.stdout or proc.stderr).strip() else ""
    except (OSError, subprocess.TimeoutExpired):
        return ""


class Cell:
    def __init__(self, cfg: Config):
        if cfg.arm not in ARMS:
            raise ValueError(f"arm must be one of {ARMS}")
        self.cfg = cfg
        self.out = cfg.out_root / cfg.run_id
        if self.out.exists() and any(self.out.iterdir()):
            raise SystemExit(f"{self.out} already exists; pick another --run-id")
        self.out.mkdir(parents=True, exist_ok=True)
        self.lab = gitops.Lab(cfg.lab, cfg.lab_scripts)
        self.log = events.Log(self.out / "harness-events.jsonl")
        self.trunk_branch = f"cell/{cfg.run_id}"
        self.agents = [Agent(name=f"a{i}", index=i) for i in range(cfg.agents)]
        self.simon: Simon | None = None
        self.notes: list[str] = []
        self.emulations: list[str] = []
        self.merge_lock = threading.Lock()
        self.merger: Path | None = None
        self.uses_simon = cfg.arm != "none"
        self.claims_on = cfg.arm in ("claims", "both")
        self.gate_on = cfg.arm in ("gate", "both")
        self.t0 = 0.0
        self.memory: list[dict] = []
        self.aborted: str | None = None

    # --- setup -----------------------------------------------------------

    def say(self, text: str) -> None:
        stamp = time.strftime("%H:%M:%S")
        line = f"[{stamp}] {self.cfg.run_id}: {text}"
        print(line, file=sys.stderr, flush=True)
        with (self.out / "harness.log").open("a") as f:
            f.write(line + "\n")

    def check_command(self) -> str:
        if self.cfg.check == "none":
            return "true"
        quick = " --quick" if self.cfg.check == "quick" else ""
        return f"{shlex.quote(str(self.cfg.lab_scripts / 'check.sh'))}{quick} ."

    def setup(self) -> None:
        cfg = self.cfg
        baseline = self.lab.baseline_commit()
        self.lab.create_branch(self.trunk_branch, baseline)
        self.base = baseline
        wt_log = self.out / "logs" / "worktrees.log"
        wt_log.parent.mkdir(parents=True, exist_ok=True)
        for a in self.agents:
            wt_name = f"{cfg.run_id}-{a.name}"
            self.say(f"worktree for {a.name}")
            a.tree = self.lab.new_worktree(wt_name, self.trunk_branch, wt_log)
            a.branch = f"agent/{wt_name}"
        if not self.gate_on:
            self.say("worktree for the plain Git merges")
            self.merger = self.lab.new_worktree(f"{cfg.run_id}-merge", self.trunk_branch, wt_log)

        if self.uses_simon:
            flags_known = simon_flags(cfg.simon)
            flags = []
            if cfg.arm == "gate":
                if "no-claims" in flags_known:
                    flags.append("--no-claims")
                else:
                    self.emulations.append(
                        "gate arm: this simon has no --no-claims switch, so each `dibs land` claims its footprint "
                        "just before landing and gives it back after (DIBS_LAND_CLAIM=1). Agents hold no claims while they work."
                    )
            if cfg.arm == "claims" and "no-gate" in flags_known:
                flags.append("--no-gate")
            check_cmd = self.check_command() if self.gate_on else "true"
            self.simon = Simon(cfg, self.trunk_branch, self.out / "simon-data", check_cmd, self.out / "logs" / "simon.log", flags)
            self.say(f"simon at {self.simon.url} ({' '.join(flags) or 'no switches'})")
            self.simon_health = self.simon.get("/v1/healthz")
            for a in self.agents:
                status, body = self.simon.request("POST", "/v1/agents", {"name": a.name, "model": cfg.model})
                if status != 200:
                    raise RuntimeError(f"join {a.name}: {status} {body}")
                a.token = body["token"]

    # --- agents ------------------------------------------------------------

    def agent_env(self, a: Agent) -> dict:
        env = dict(os.environ)
        env["PATH"] = f"{self.cfg.dibs.parent}{os.pathsep}{env.get('PATH', '')}"
        env["DIBS_BIN"] = str(self.cfg.dibs)
        # Agents commit as themselves, not as whoever owns the machine.
        env.update({"GIT_AUTHOR_NAME": a.name, "GIT_COMMITTER_NAME": a.name,
                    "GIT_AUTHOR_EMAIL": f"{a.name}@agents.dibs.invalid",
                    "GIT_COMMITTER_EMAIL": f"{a.name}@agents.dibs.invalid"})
        if self.simon:
            env.update({"DIBS_URL": self.simon.url, "DIBS_AGENT": a.name, "DIBS_TOKEN": a.token})
        else:
            for k in ("DIBS_URL", "DIBS_AGENT", "DIBS_TOKEN"):
                env.pop(k, None)
            env["DIBS_AGENT"] = a.name  # only a name, for the fake agent's messages
        if self.cfg.arm == "gate" and self.emulations:
            env["DIBS_LAND_CLAIM"] = "1"
        # Agents must not attach to the Claude Code session that started the
        # harness (its session id, messaging socket and so on), and must run
        # on the signed-in plan, never on an API key from the environment.
        for k in list(env):
            if k.startswith(("CLAUDE", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN")):
                env.pop(k)
        # No auto-memory: what one cell's agents learn must not reach the next cell.
        env["CLAUDE_CODE_DISABLE_AUTO_MEMORY"] = "1"
        return env

    def hook_command(self) -> str:
        return f"{shlex.quote(str(self.cfg.dibs))} hook pre-edit --auto-claim" if self.claims_on else ""

    def agent_command(self, a: Agent, adir: Path) -> list[str]:
        cfg = self.cfg
        if cfg.dry_run:
            cmd = [sys.executable, "-m", "collide.fake_agent", "--tree", str(a.tree), "--index", str(a.index),
                   "--model", cfg.model, "--seed", str(cfg.seed), "--dibs", str(cfg.dibs),
                   "--breaker", str(cfg.breaker), "--pace", str(cfg.pace)]
            if self.claims_on:
                cmd += ["--hook", self.hook_command()]
            if self.gate_on:
                cmd.append("--land")
            return cmd
        text = prompt.build(cfg.arm, cfg.agents, max(1, cfg.budget_s // 60), str(cfg.lab_scripts))
        (adir / "prompt.txt").write_text(text)
        # Each agent sees the task and the lab, not the person's own Claude
        # Code setup: no user settings, hooks or MCP servers, and no saved
        # session. (--bare and --safe-mode would also drop the dibs hook.)
        cmd = [cfg.claude, "-p", text, "--output-format", "stream-json", "--verbose", "--model", cfg.model,
               "--permission-mode", "bypassPermissions", "--setting-sources", "project,local",
               "--strict-mcp-config", "--no-session-persistence", "--effort", cfg.effort]
        if cfg.max_usd_per_agent:
            cmd += ["--max-budget-usd", f"{cfg.max_usd_per_agent:g}"]
        # Every arm: no attribution trailers in the agents' commits and no
        # auto-memory carried between cells. Arms
        # with claims: the dibs hook on every edit.
        settings: dict = {"includeCoAuthoredBy": False, "attribution": {"commit": "", "pr": ""},
                          "autoMemoryEnabled": False}
        if self.claims_on:
            dibs = shlex.quote(str(self.cfg.dibs))
            settings["hooks"] = {
                "PreToolUse": [{"matcher": "Edit|Write|MultiEdit|NotebookEdit",
                                "hooks": [{"type": "command", "command": self.hook_command()}]}],
                # Files changed through the shell are checked after the command.
                "PostToolUse": [{"matcher": "Bash",
                                 "hooks": [{"type": "command", "command": f"{dibs} hook post-command --auto-claim"}]}],
            }
        path = adir / "settings.json"
        path.write_text(json.dumps(settings, indent=2))
        cmd += ["--settings", str(path)]
        return cmd

    def launch(self, a: Agent) -> None:
        adir = self.out / "agents" / a.name
        adir.mkdir(parents=True, exist_ok=True)
        cmd = self.agent_command(a, adir)
        (adir / "command.json").write_text(json.dumps(cmd, indent=1))
        stream = (adir / "stream.jsonl").open("w")
        stderr = (adir / "stderr.log").open("w")
        env = self.agent_env(a)
        if self.cfg.dry_run:
            env["PYTHONPATH"] = f"{HERE.parent}{os.pathsep}{env.get('PYTHONPATH', '')}"
        a.started = time.time()
        a.proc = subprocess.Popen(cmd, cwd=a.tree, env=env, stdout=subprocess.PIPE, stderr=stderr,
                                  stdin=subprocess.DEVNULL, text=True, start_new_session=True)
        if not self.uses_simon:
            self.log.emit("agent.join", a.name, name=a.name, color=a.index, model=self.cfg.model, scripted=self.cfg.dry_run)

        def pump():
            for line in a.proc.stdout:
                stream.write(line)
                stream.flush()
                a.meter.feed(line)
            stream.close()
            stderr.close()

        threading.Thread(target=pump, daemon=True, name=f"pump-{a.name}").start()

    def post_cost(self, a: Agent) -> None:
        c = a.meter.snapshot()
        micro, source = c.micro_usd()
        counters = {"model": c.model or self.cfg.model, "input_tokens": c.input_tokens, "output_tokens": c.output_tokens,
                    "cache_read_tokens": c.cache_read_tokens, "micro_usd": micro,
                    "wall_ms": int(((a.ended or time.time()) - a.started) * 1000)}
        if self.simon and a.token and not a.left:
            self.simon.request("POST", "/v1/cost", counters, token=a.token)
        elif not self.simon:
            self.log.emit("cost.sample", a.name, **counters, cache_write_tokens=c.cache_write_tokens, source=source)

    # --- finishing an agent ------------------------------------------------

    def finish(self, a: Agent) -> None:
        """Called once per agent, in the order they finish, one at a time."""
        with self.merge_lock:
            self.post_cost(a)
            try:
                if self.gate_on:
                    a.outcome = self.final_land(a)
                else:
                    a.outcome = self.final_merge(a)
            except Exception as e:  # keep the cell going; record what broke
                a.outcome = {"status": "harness_error", "error": str(e)}
                self.say(f"{a.name}: harness error {e}")
            self.say(f"{a.name}: {a.outcome.get('status')}")
            if self.simon and not a.left:
                self.post_cost(a)
                self.simon.request("DELETE", f"/v1/agents/{a.name}", token=a.token)
                a.left = True
            elif not self.simon:
                self.log.emit("agent.leave", a.name, name=a.name)

    def final_merge(self, a: Agent) -> dict:
        committed = gitops.commit_all(a.tree, a.name, f"Work of {a.name}")
        quick = None if self.cfg.check == "none" else (self.cfg.check == "quick")
        res = gitops.plain_merge(self.lab, self.merger, self.trunk_branch, a.branch, quick, self.out / "logs" / f"merge-{a.name}.log")
        base = {"status": res.status, "committed_leftovers": committed, "files": res.files,
                "trunk_before": res.trunk_before, "trunk_after": res.trunk_after}
        if res.status == "conflict":
            self.log.emit("merge.conflict", a.name, files=res.files, branch=a.branch, trunk=res.trunk_before)
        elif res.status == "clean":
            self.log.emit("merge.clean", a.name, files=res.files, branch=a.branch, trunk_after=res.trunk_after)
            self.log.emit("trunk.green", a.name, trunk=res.trunk_after, check=res.check)
        elif res.status == "check_failed":
            self.log.emit("merge.clean", a.name, files=res.files, branch=a.branch, trunk_after=res.trunk_before)
            self.log.emit("trunk.broken", a.name, reason=(res.check or {}).get("reason"), check=res.check)
            self.log.emit("trunk.green", a.name, trunk=res.trunk_after, reverted=True)
            base["check"] = res.check
        return base

    def submitted_commits(self) -> set[str]:
        evs = events.read(self.out / "simon-data" / "events.jsonl")
        return {(e.get("data") or {}).get("commit") for e in evs if e.get("type") == "land.submitted"}

    def dibs(self, a: Agent, *args: str, timeout: float = 1800) -> tuple[int, dict]:
        proc = subprocess.run([str(self.cfg.dibs), "--json", *args], cwd=a.tree, env=self.agent_env(a),
                              capture_output=True, text=True, timeout=timeout)
        lines = proc.stdout.strip().splitlines()
        try:
            doc = json.loads(lines[-1]) if lines else {}
        except json.JSONDecodeError:
            doc = {"raw": proc.stdout[-2000:]}
        return proc.returncode, doc

    def final_land(self, a: Agent) -> dict:
        aborted = gitops.abort_unfinished_merge(a.tree)
        if aborted:
            self.say(f"{a.name}: left a merge with conflicts in {', '.join(aborted)}; aborted it")
        trunk = self.lab.branch_commit(self.trunk_branch)
        ahead = gitops.ahead_of(a.tree, trunk) if not gitops.dirty(a.tree) else 1
        unlanded = gitops.dirty(a.tree) or (ahead > 0 and gitops.git(a.tree, "merge-base", "--is-ancestor", "HEAD", trunk, check=False).returncode != 0)
        if not unlanded:
            return {"status": "nothing_left"}
        head = gitops.out(a.tree, "rev-parse", "HEAD")
        if not gitops.dirty(a.tree) and head in self.submitted_commits():
            # The agent already put this exact commit through the gate and
            # it was turned away; landing it again would only repeat that.
            return {"status": "already_rejected", "commit": head}
        steps = []
        code, doc = self.dibs(a, "land", "-m", f"Final work of {a.name}")
        steps.append({"land": doc.get("reason") or ("landed" if code == 0 else doc.get("error"))})
        if code != 0 and doc.get("reason") in ("stale", "merge_conflict"):
            scode, sdoc = self.dibs(a, "sync")
            steps.append({"sync": sdoc.get("status") or sdoc.get("error")})
            if scode == 0:
                code, doc = self.dibs(a, "land", "-m", f"Final work of {a.name}, after sync")
                steps.append({"land": doc.get("reason") or ("landed" if code == 0 else doc.get("error"))})
            elif sdoc.get("status") == "conflict":
                self.log.emit("merge.conflict", a.name, stage="final sync", files=sdoc.get("conflicts", []))
                gitops.git(a.tree, "merge", "--abort", check=False)
        status = "landed" if code == 0 else f"rejected:{doc.get('reason') or 'error'}"
        return {"status": status, "steps": steps, "harness_landed": True, "aborted_merge": aborted}

    # --- the run ---------------------------------------------------------

    def run(self) -> dict:
        cfg = self.cfg
        started_wall = events.now_ts()
        self.t0 = time.time()
        # PROTOCOL section 8 and the web app know two arms: "plain" (no
        # coordinator) and "dibs" (simon, with ablation saying what is off).
        # simon check-trace audits claims and the gate only in a "dibs" run.
        lease_ms = int(float(cfg.lease.rstrip("s")) * 1000) if self.uses_simon else 0
        self.log.emit("run.start", arm="dibs" if self.uses_simon else "plain", cell_arm=cfg.arm,
                      lease_ms=lease_ms, agents=cfg.agents, model=cfg.model, budget_s=cfg.budget_s,
                      seed=cfg.seed, repo="xdiff lab", trunk=self.lab.baseline_commit(), branch=self.trunk_branch,
                      claims_required=self.claims_on, check_required=self.gate_on, ablation=ABLATION[cfg.arm],
                      budget_micro_usd=0, run_id=cfg.run_id, dry_run=cfg.dry_run, simulated=cfg.dry_run)
        try:
            self.setup()
            run_start = time.time()
            for a in self.agents:
                self.launch(a)
            self.say(f"{len(self.agents)} agents running, budget {cfg.budget_s}s")
            self.supervise()
            wall_ms = int((time.time() - run_start) * 1000)
            final = self.wrap_up()
        finally:
            for a in self.agents:
                if a.proc and a.proc.poll() is None:
                    os.killpg(a.proc.pid, signal.SIGKILL)
            if self.simon:
                self.simon.stop()
        summary = self.summarize(wall_ms, final)
        self.log.emit("run.end", **{k: summary[k] for k in ("landed_changes", "conflicts", "micro_usd_spent", "micro_usd_wasted", "final_trunk")})
        self.log.close()
        self.write_outputs(summary, started_wall)
        if not cfg.keep_worktrees:
            self.cleanup()
        return summary

    def memory_sample(self) -> dict:
        """macOS memory pressure (1 normal, 2 warning, 4 critical) and swap
        used in MB."""
        sample = {"t": round(time.time() - self.t0, 1)}
        try:
            sample["pressure"] = int(subprocess.run(["sysctl", "-n", "kern.memorystatus_vm_pressure_level"],
                                                    capture_output=True, text=True, timeout=5).stdout.strip())
            swap = subprocess.run(["sysctl", "-n", "vm.swapusage"], capture_output=True, text=True, timeout=5).stdout
            sample["swap_used_mb"] = float(swap.split("used = ")[1].split("M")[0])
        except (OSError, ValueError, IndexError, subprocess.TimeoutExpired):
            pass
        return sample

    def supervise(self) -> None:
        cfg = self.cfg
        finisher_q: list[Agent] = []
        cv = threading.Condition()
        done_flag = {"stop": False}

        def finisher():
            while True:
                with cv:
                    while not finisher_q and not done_flag["stop"]:
                        cv.wait()
                    if not finisher_q and done_flag["stop"]:
                        return
                    a = finisher_q.pop(0)
                self.finish(a)

        worker = threading.Thread(target=finisher, name="finisher")
        worker.start()
        last_cost = time.time()
        last_mem = 0.0
        critical_since: float | None = None
        pending = set(a.name for a in self.agents)
        term_sent: dict[str, float] = {}
        while pending:
            now = time.time()
            for a in self.agents:
                if a.name not in pending:
                    continue
                code = a.proc.poll()
                if code is not None:
                    a.exit_code = code
                    a.ended = now
                    pending.discard(a.name)
                    with cv:
                        finisher_q.append(a)
                        cv.notify()
                    continue
                if now - a.started > cfg.budget_s:
                    if a.name not in term_sent:
                        self.say(f"{a.name}: time budget reached, stopping it")
                        a.killed = True
                        term_sent[a.name] = now
                        os.killpg(a.proc.pid, signal.SIGTERM)
                    elif now - term_sent[a.name] > 15:
                        os.killpg(a.proc.pid, signal.SIGKILL)
            if now - last_mem >= 5:
                last_mem = now
                sample = self.memory_sample()
                self.memory.append(sample)
                if sample.get("pressure", 0) >= 4:
                    critical_since = critical_since or now
                else:
                    critical_since = None
                if critical_since and now - critical_since >= cfg.critical_memory_s and not self.aborted:
                    self.aborted = f"memory pressure critical for {cfg.critical_memory_s:.0f}s; all agents stopped"
                    self.say(self.aborted)
                    self.log.emit("run.aborted", reason=self.aborted, memory=sample)
                    for a in self.agents:
                        if a.name in pending and a.name not in term_sent:
                            a.killed = True
                            term_sent[a.name] = now
                            os.killpg(a.proc.pid, signal.SIGTERM)
            if now - last_cost >= cfg.cost_every_s:
                last_cost = now
                for a in self.agents:
                    # Keeps the claims of a finished agent alive until its
                    # merge, since any request from the holder renews them.
                    if not a.left:
                        self.post_cost(a)
            time.sleep(0.25)
        with cv:
            done_flag["stop"] = True
            cv.notify()
        worker.join()

    def wrap_up(self) -> dict:
        cfg = self.cfg
        final = {"trunk": self.lab.branch_commit(self.trunk_branch)}
        need_tree = cfg.final_check or cfg.bench_runs > 0
        if need_tree and final["trunk"] != self.base:
            tree = self.lab.new_worktree(f"{cfg.run_id}-final", self.trunk_branch, self.out / "logs" / "worktrees.log")
            self.final_tree = tree
            if cfg.final_check:
                self.say("full check of the final trunk")
                final["check"] = self.lab.check(tree, quick=False, log=self.out / "logs" / "final-check.log")
            if cfg.bench_runs > 0:
                self.say(f"bench of the final trunk, {cfg.bench_runs} runs")
                final["bench"] = self.lab.bench(tree, cfg.bench_runs, self.out / "logs" / "final-bench.log")
        elif final["trunk"] == self.base:
            final["note"] = "the trunk did not move; nothing to check or measure"
        return final

    # --- results ---------------------------------------------------------

    def summarize(self, wall_ms: int, final: dict) -> dict:
        harness = events.read(self.out / "harness-events.jsonl")
        simon_ev = events.read(self.out / "simon-data" / "events.jsonl") if self.uses_simon else []
        merged = events.merge(harness, simon_ev)
        by_type: dict[str, list[dict]] = {}
        for e in merged:
            by_type.setdefault(e["type"], []).append(e)

        def count(t, pred=lambda e: True):
            return sum(1 for e in by_type.get(t, []) if pred(e))

        reached = {e.get("agent") for e in by_type.get("land.landed", [])}
        reached |= {e.get("agent") for e in by_type.get("merge.clean", [])
                    if not any(b.get("agent") == e.get("agent") for b in by_type.get("trunk.broken", []))}
        rejected: dict[str, int] = {}
        for e in by_type.get("land.rejected", []):
            r = (e.get("data") or {}).get("reason", "unknown")
            rejected[r] = rejected.get(r, 0) + 1
        blocked = blocked_time(merged, {a.name: a for a in self.agents})

        per_agent = []
        wasted_tokens = {"input_tokens": 0, "output_tokens": 0, "cache_read_tokens": 0, "cache_write_tokens": 0}
        tot = {"input_tokens": 0, "output_tokens": 0, "cache_read_tokens": 0, "cache_write_tokens": 0}
        spent = wasted = 0
        sources = set()
        for a in self.agents:
            c = a.meter.snapshot()
            micro, source = c.micro_usd()
            sources.add(source)
            spent += micro
            ok = a.name in reached
            if not ok:
                wasted += micro
                for k in wasted_tokens:
                    wasted_tokens[k] += getattr(c, k)
            for k in tot:
                tot[k] += getattr(c, k)
            per_agent.append({
                "agent": a.name, "model": c.model, "turns": c.turns, "input_tokens": c.input_tokens,
                "output_tokens": c.output_tokens, "cache_read_tokens": c.cache_read_tokens,
                "cache_write_tokens": c.cache_write_tokens, "micro_usd": micro, "cost_source": source,
                "reached_trunk": ok, "killed_at_budget": a.killed, "exit_code": a.exit_code,
                "wall_ms": int((a.ended - a.started) * 1000) if a.ended else None,
                "blocked_ms": blocked.get(a.name, {}).get("blocked_ms", 0),
                "denials": blocked.get(a.name, {}).get("denials", 0), "hook_denials_seen": c.denials,
                "final": a.outcome, "is_error": c.is_error, "result_text": (c.result_text or "")[:500],
            })
        conflicts = count("merge.conflict") + rejected.get("merge_conflict", 0)
        bench = final.get("bench") or {}
        return {
            "run_id": self.cfg.run_id, "arm": self.cfg.arm, "agents": self.cfg.agents, "model": self.cfg.model,
            "budget_s": self.cfg.budget_s, "seed": self.cfg.seed, "dry_run": self.cfg.dry_run,
            "simulated": self.cfg.dry_run,
            "landed_changes": count("land.landed") + count("merge.clean") - count("trunk.broken"),
            "agents_with_work_on_trunk": len(reached & {a.name for a in self.agents}),
            "agents_with_nothing_on_trunk": len({a.name for a in self.agents} - reached),
            "conflicts": conflicts,
            "stale_rejections": rejected.get("stale", 0),
            "check_failures": count("trunk.broken") + rejected.get("check_failed", 0),
            "rejected_landings": sum(rejected.values()),
            "rejected_by_reason": rejected,
            "trunk_broken": count("trunk.broken"),
            "claim_denials": count("claim.denied"),
            "edits_blocked": count("edit.blocked"),
            "blocked_ms_total": sum(v.get("blocked_ms", 0) for v in blocked.values()),
            # simon's own measure: blocked_ms on each claim.granted, so a
            # wait that never ends in a grant is not in it.
            "blocked_ms_simon": sum((e.get("data") or {}).get("blocked_ms", 0) for e in by_type.get("claim.granted", [])),
            "tokens": tot,
            "micro_usd_spent": spent,
            "micro_usd_wasted": wasted,
            "wasted_share": round(wasted / spent, 4) if spent else None,
            "tokens_wasted": wasted_tokens,
            "aborted": self.aborted,
            "memory": {"max_pressure": max((m.get("pressure", 0) for m in self.memory), default=None),
                       "max_swap_used_mb": max((m.get("swap_used_mb", 0) for m in self.memory), default=None),
                       "samples": len(self.memory)},
            "cost_sources": sorted(sources),
            "wall_ms": wall_ms,
            "final_trunk": final.get("trunk"),
            "final_check": final.get("check"),
            "final_bench": bench or None,
            "final_note": final.get("note"),
            "agents_detail": per_agent,
            "emulations": self.emulations,
        }

    def write_outputs(self, summary: dict, started: str) -> None:
        harness = events.read(self.out / "harness-events.jsonl")
        simon_ev = events.read(self.out / "simon-data" / "events.jsonl") if self.uses_simon else []
        if simon_ev:
            events.write(self.out / "simon-events.jsonl", simon_ev)
        merged = events.merge(harness, simon_ev)
        if self.cfg.dry_run:
            # The fake agents join simon over HTTP like real ones, so simon
            # cannot tell. Mark them here, as PROTOCOL section 8 asks.
            for e in merged:
                if e.get("agent"):
                    e.setdefault("data", {})["scripted"] = True
        events.write(self.out / "events.jsonl", merged)
        if self.uses_simon and (self.out / "simon-data" / "receipts.jsonl").exists():
            (self.out / "receipts.jsonl").write_bytes((self.out / "simon-data" / "receipts.jsonl").read_bytes())
        cfg = self.cfg
        meta = {
            "run_id": cfg.run_id, "arm": cfg.arm, "agents": cfg.agents, "model": cfg.model, "budget_s": cfg.budget_s,
            "seed": cfg.seed, "dry_run": cfg.dry_run,
            "simulated": "yes: scripted fake agents, synthetic token counts and costs" if cfg.dry_run else "no",
            "command": cfg.command, "started": started, "ended": events.now_ts(),
            "repo_commit": gitops.out(REPO, "rev-parse", "HEAD"),
            "repo_dirty": bool(gitops.out(REPO, "status", "--porcelain", "--", "crates", "simon", "experiments/collide")),
            "dibs": {"path": str(cfg.dibs), "version": version_of([str(cfg.dibs), "--version"])},
            "simon": {"path": str(cfg.simon), "args": self.simon.args if self.simon else None,
                      "healthz_at_start": getattr(self, "simon_health", None),
                      "switches": sorted(simon_flags(cfg.simon)) if self.uses_simon else None},
            "claude": None if cfg.dry_run else {"path": cfg.claude, "version": version_of([cfg.claude, "--version"])},
            "lab": {"path": str(cfg.lab), "baseline_commit": self.lab.baseline_commit(),
                    "lab_json": self.lab.info(), "cell_branch": self.trunk_branch,
                    "check": cfg.check, "check_command": self.check_command()},
            "prompt": {"source": "paraphrase of OptimizationBench task git-history-change-summary (optimbench-v1.0.0)",
                       "text": prompt.build(cfg.arm, cfg.agents, max(1, cfg.budget_s // 60), str(cfg.lab_scripts))},
            "hook": self.hook_command() or None,
            "prices": {"source": prices.PRICE_SOURCE, "assumptions": prices.ASSUMPTIONS,
                       "used_for": "agents without a reported total_cost_usd only"},
            "wasted_rule": "an agent's spend is wasted when none of its changes reached the trunk",
            "emulations": self.emulations,
            "platform": {"python": sys.version.split()[0], "system": platform.platform(), "machine": platform.machine()},
        }
        (self.out / "meta.json").write_text(json.dumps(meta, indent=2) + "\n")
        (self.out / "summary.json").write_text(json.dumps(summary, indent=2) + "\n")

    def cleanup(self) -> None:
        for a in self.agents:
            if a.tree:
                self.lab.remove_worktree(a.tree, a.branch)
        if self.merger:
            self.lab.remove_worktree(self.merger, f"agent/{self.cfg.run_id}-merge")
        if getattr(self, "final_tree", None):
            self.lab.remove_worktree(self.final_tree, f"agent/{self.cfg.run_id}-final")
        # simon's scratch worktree for the gate, with a whole build in it.
        scratch = self.out / "simon-data" / "scratch" / "kept"
        if scratch.exists():
            self.lab.remove_worktree(scratch, None)
        gitops.git(self.lab.trunk_git, "worktree", "prune", check=False)


def blocked_time(merged: list[dict], agents: dict[str, Agent]) -> dict[str, dict]:
    """Per agent: time from a claim denial or blocked edit until that agent's
    next granted claim (or the end of its run), and the number of denials.
    Overlapping waits count once."""
    out: dict[str, dict] = {}
    waiting_since: dict[str, float] = {}
    from collide.events import ts_seconds
    for e in merged:
        who = e.get("agent")
        if not who:
            continue
        t = ts_seconds(e.get("ts", ""))
        rec = out.setdefault(who, {"blocked_ms": 0, "denials": 0})
        if e["type"] in ("claim.denied", "edit.blocked"):
            rec["denials"] += 1
            waiting_since.setdefault(who, t)
        elif e["type"] in ("claim.granted", "agent.leave") and who in waiting_since:
            rec["blocked_ms"] += int((t - waiting_since.pop(who)) * 1000)
    for who, since in waiting_since.items():
        a = agents.get(who)
        end = a.ended if a and a.ended else since
        out[who]["blocked_ms"] += max(0, int((end - since) * 1000))
    return out
