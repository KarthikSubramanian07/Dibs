"""Run one cell: one arm, N agents, one model, one time budget, one seed.

Run 2 (HARNESS_VERSION 3; version 2 ran only the set-aside pilot cell). Every agent works in rounds for the whole budget
and has the same two commands, `land` and `sync`; what is behind them is
the arm:

- none:   no coordination. `land` asks the harness to merge the agent's
          branch into the cell trunk with Git's own line merge. A conflict
          turns the landing down; a clean merge moves the trunk and then the
          quick check runs on it; a failing check is reverted and the change
          goes back to the agent as uncommitted edits. `sync` is `git merge`
          of the trunk, line merge.
- claims: simon keeps claims and every edit goes through the dibs hooks.
          `land` is the same plain Git landing as in none, which also gives
          back the agent's claims; `sync` is `dibs sync`.
- gate:   no claims. `land` is `dibs land` through simon's gate, which checks
          every landing on the merged tree before the trunk moves; `sync`
          is `dibs sync`.
- both:   claims with the hooks, and `dibs land` through the gate.

A Stop hook (collide/stophook.py) sends an agent that ends its turn with
more than a minute left back to work, with the same words in every arm,
until two nudges in a row bring no landing attempt from it. At the budget
the agent is stopped; nothing is landed for it afterwards.

Each cell gets its own trunk branch `cell/<run-id>` in the lab, started at
the lab baseline, so cells never see each other's work. Spend is accounted
per landing and wasted spend as in collide/ledger.py.
"""

from __future__ import annotations

import hashlib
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

from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from collide import events, gitops, ledger, prices, prompt, stophook
from collide.stream import Meter, keep_on_disk

ARMS = ("none", "claims", "gate", "both")
# PROTOCOL section 8: the ablation each arm is, in simon's words.
ABLATION = {"none": "no-claims,no-gate", "claims": "no-gate", "gate": "no-claims", "both": "none"}
HERE = Path(__file__).resolve().parent
HARNESS_VERSION = 4
# Requests that had nothing to land are not landing attempts.
NOT_ATTEMPTS = {"nothing_to_land", "error", "out_of_time"}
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
    bench_runs: int = 3  # 0 skips the bench
    final_check: bool = True
    keep_worktrees: bool = False
    cost_every_s: float = 15.0
    pace: float = 1.0  # fake agent step time
    breaker: int = 3  # fake agent that breaks the build, -1 for none
    lease: str = "120s"
    max_usd_per_agent: float | None = None
    critical_memory_s: float = 30.0
    effort: str = "high"
    stop_hook: bool = True
    drain_s: float = 600.0  # how long to wait for landings in flight at the end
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
    deadline: float = 0.0
    series: list = field(default_factory=list)  # (epoch seconds, estimated micro-dollars)
    pump: threading.Thread | None = None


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


class LandServer:
    """The landing service behind `land` in the arms without a gate: one
    POST /land per landing, answered when the landing is done."""

    def __init__(self, cell: "Cell"):
        self.cell = cell
        outer = self

        class Handler(BaseHTTPRequestHandler):
            def do_POST(self):  # noqa: N802 (http.server naming)
                if self.path != "/land":
                    self.send_error(404)
                    return
                try:
                    body = json.loads(self.rfile.read(int(self.headers.get("Content-Length") or 0)) or b"{}")
                except json.JSONDecodeError:
                    body = {}
                a = outer.cell.agent_named(str(body.get("agent", "")))
                if a is None or not str(body.get("message", "")).strip():
                    doc, code = {"landed": False, "reason": "error", "text": "land: unknown agent or empty message"}, 400
                else:
                    doc, code = outer.cell.plain_land(a, str(body["message"]).strip()), 200
                data = json.dumps(doc).encode()
                self.send_response(code)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)

            def log_message(self, *args):
                pass

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.url = f"http://127.0.0.1:{self.server.server_address[1]}"
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True, name="land-server")
        self.thread.start()

    def stop(self) -> None:
        self.server.shutdown()
        self.server.server_close()


def sha256(path: Path) -> str | None:
    try:
        return hashlib.sha256(Path(path).read_bytes()).hexdigest()
    except OSError:
        return None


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
            self.say("worktree for the plain Git landings")
            self.merger = self.lab.new_worktree(f"{cfg.run_id}-merge", self.trunk_branch, wt_log)
            self.land_server = LandServer(self)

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
        self.write_commands()

    def write_commands(self) -> None:
        """The `land` and `sync` commands every agent has, in a directory put
        first on its PATH."""
        self.bin = self.out / "bin"
        self.bin.mkdir(parents=True, exist_ok=True)
        dibs = shlex.quote(str(self.cfg.dibs))
        if self.gate_on:
            land = f'exec {dibs} land "$@"\n'
        else:
            land = f'exec python3 -I {shlex.quote(str(HERE / "landclient.py"))} "$@"\n'
        if self.cfg.arm == "none":
            sync = (
                f'git -c merge.dibs.driver={shlex.quote(gitops.LINE_MERGE_DRIVER)} merge --no-edit --autostash '
                f'-m "Sync with trunk" "refs/heads/{self.trunk_branch}" && exit 0\n'
                'echo "sync: the trunk conflicts with your worktree in the files above. Resolve the conflicts '
                '(keep both changes where you can), remove the markers, then git add the files and git commit. '
                'Check again before you land." >&2\n'
                'exit 1\n'
            )
        else:
            sync = f'exec {dibs} sync "$@"\n'
        for name, body in (("land", land), ("sync", sync)):
            path = self.bin / name
            path.write_text("#!/bin/sh\n" + body)
            path.chmod(0o755)

    # --- agents ------------------------------------------------------------

    def agent_env(self, a: Agent) -> dict:
        env = dict(os.environ)
        env["PATH"] = f"{self.bin}{os.pathsep}{self.cfg.dibs.parent}{os.pathsep}{env.get('PATH', '')}"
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
        if self.cfg.arm == "none":
            # Git's own line merge for any merge the agent runs itself.
            env.update(gitops.LINE_MERGE_ENV)
        if self.cfg.arm == "gate" and self.emulations:
            env["DIBS_LAND_CLAIM"] = "1"
        env.update({"COLLIDE_AGENT": a.name, "COLLIDE_DEADLINE": f"{a.deadline:.0f}",
                    "COLLIDE_TRUNK": f"refs/heads/{self.trunk_branch}"})
        if getattr(self, "land_server", None):
            env["COLLIDE_URL"] = self.land_server.url
        # What the Stop hook counts attempts in, and where it keeps its count.
        logs = [self.out / "harness-events.jsonl"]
        if self.uses_simon:
            logs.append(self.out / "simon-data" / "events.jsonl")
        env["COLLIDE_EVENTS"] = os.pathsep.join(str(p) for p in logs)
        env["COLLIDE_STOP_STATE"] = str(self.out / "agents" / a.name / "stophook-state.json")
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

    def stop_released(self, a: Agent) -> float | None:
        """Seconds into its run at which the Stop hook let this agent stop
        early (two idle nudges in a row), or None."""
        try:
            state = json.loads((self.out / "agents" / a.name / "stophook-state.json").read_text())
        except (OSError, ValueError):
            return None
        t = state.get("released_at")
        return round(t - a.started, 1) if isinstance(t, (int, float)) else None

    def stop_hook_command(self) -> str:
        return f"python3 -I {shlex.quote(str(HERE / 'stophook.py'))}"

    def agent_command(self, a: Agent, adir: Path) -> list[str]:
        cfg = self.cfg
        if cfg.dry_run:
            cmd = [sys.executable, "-m", "collide.fake_agent", "--tree", str(a.tree), "--index", str(a.index),
                   "--model", cfg.model, "--seed", str(cfg.seed), "--dibs", str(cfg.dibs),
                   "--breaker", str(cfg.breaker), "--pace", str(cfg.pace)]
            if self.claims_on:
                cmd += ["--hook", self.hook_command()]
            return cmd
        text = prompt.build(cfg.arm, cfg.agents, max(1, cfg.budget_s // 60), str(cfg.lab_scripts))
        (adir / "prompt.txt").write_text(text)
        # Each agent sees the task and the lab, not the person's own Claude
        # Code setup: no user settings, hooks or MCP servers, and no saved
        # session. (--bare and --safe-mode would also drop the dibs hook.)
        # --include-partial-messages: the message_delta events carry each
        # turn's exact output count, which the cost of a stopped agent needs.
        # The prompt goes in on standard input (launch), not on the command
        # line: it names check.sh, and an agent that ran `pkill -f check.sh`
        # ended every other agent's Claude Code process in three cells
        # (results/collide/prereg_run3_amendment1.json).
        cmd = [cfg.claude, "-p", "--output-format", "stream-json", "--verbose", "--include-partial-messages",
               "--model", cfg.model, "--permission-mode", "bypassPermissions", "--setting-sources", "project,local",
               "--strict-mcp-config", "--no-session-persistence", "--effort", cfg.effort]
        if cfg.max_usd_per_agent:
            cmd += ["--max-budget-usd", f"{cfg.max_usd_per_agent:g}"]
        # Every arm: no attribution trailers in the agents' commits, no
        # auto-memory carried between cells, and the Stop hook. Arms with
        # claims: the dibs hooks on every edit.
        settings: dict = {"includeCoAuthoredBy": False, "attribution": {"commit": "", "pr": ""},
                          "autoMemoryEnabled": False, "hooks": {}}
        if cfg.stop_hook:
            settings["hooks"]["Stop"] = [{"hooks": [{"type": "command", "command": self.stop_hook_command()}]}]
        if self.claims_on:
            dibs = shlex.quote(str(self.cfg.dibs))
            settings["hooks"]["PreToolUse"] = [{"matcher": "Edit|Write|MultiEdit|NotebookEdit",
                                                "hooks": [{"type": "command", "command": self.hook_command()}]}]
            # Files changed through the shell are checked after the command.
            settings["hooks"]["PostToolUse"] = [{"matcher": "Bash",
                                                 "hooks": [{"type": "command", "command": f"{dibs} hook post-command --auto-claim"}]}]
        path = adir / "settings.json"
        path.write_text(json.dumps(settings, indent=2))
        cmd += ["--settings", str(path)]
        return cmd

    def launch(self, a: Agent) -> None:
        adir = self.out / "agents" / a.name
        adir.mkdir(parents=True, exist_ok=True)
        a.started = time.time()
        a.deadline = a.started + self.cfg.budget_s
        cmd = self.agent_command(a, adir)
        (adir / "command.json").write_text(json.dumps(cmd, indent=1))
        stream = (adir / "stream.jsonl").open("w")
        stderr = (adir / "stderr.log").open("w")
        env = self.agent_env(a)
        if self.cfg.dry_run:
            env["PYTHONPATH"] = f"{HERE.parent}{os.pathsep}{env.get('PYTHONPATH', '')}"
        prompt_file = adir / "prompt.txt"
        stdin = prompt_file.open() if prompt_file.exists() and not self.cfg.dry_run else subprocess.DEVNULL
        a.proc = subprocess.Popen(cmd, cwd=a.tree, env=env, stdout=subprocess.PIPE, stderr=stderr,
                                  stdin=stdin, text=True, start_new_session=True)
        if not self.uses_simon:
            self.log.emit("agent.join", a.name, name=a.name, color=a.index, model=self.cfg.model, scripted=self.cfg.dry_run)
        a.series.append((a.started, 0))

        def pump():
            last = 0
            for line in a.proc.stdout:
                obj = a.meter.feed(line)
                if keep_on_disk(obj):
                    stream.write(line)
                    stream.flush()
                if not obj or obj.get("type") not in ("stream_event", "assistant", "result"):
                    continue
                if obj.get("type") == "stream_event" and (obj.get("event") or {}).get("type") not in ("message_start", "message_delta"):
                    continue
                est = a.meter.snapshot().estimated_micro_usd()
                if est is not None and est != last:
                    a.series.append((time.time(), est))
                    last = est
            stream.close()
            stderr.close()

        a.pump = threading.Thread(target=pump, daemon=True, name=f"pump-{a.name}")
        a.pump.start()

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

    # --- plain Git landings (none and claims) ------------------------------

    def agent_named(self, name: str) -> Agent | None:
        return next((a for a in self.agents if a.name == name), None)

    def plain_land(self, a: Agent, message: str) -> dict:
        """One landing through plain Git, for the arms without a gate. Runs
        under the merge lock, so landings go one at a time, as through the
        gate."""
        t0 = time.time()
        with self.merge_lock:
            try:
                if a.killed or a.ended:
                    # As in simon's gate: a landing still waiting in line
                    # when its agent is stopped is dropped; one already
                    # under way finishes.
                    doc = {"landed": False, "reason": "out_of_time", "text": "Not landed: time is up."}
                else:
                    doc = self._plain_land(a, message)
            except Exception as e:  # report it to the agent; record it
                doc = {"landed": False, "reason": "error", "text": f"land failed in the harness: {e}"}
                self.say(f"{a.name}: land error {e}")
        doc["ms"] = int((time.time() - t0) * 1000)
        self.log.emit("land.plain", a.name, landed=doc["landed"], reason=doc.get("reason", ""),
                      files=doc.get("files", []), message=message[:200], trunk_before=doc.get("trunk_before"),
                      trunk_after=doc.get("trunk_after"), ms=doc["ms"])
        self.say(f"{a.name}: land {'ok' if doc['landed'] else doc.get('reason')}")
        return doc

    def _plain_land(self, a: Agent, message: str) -> dict:
        unmerged = gitops.out(a.tree, "diff", "--name-only", "--diff-filter=U").splitlines()
        if unmerged:
            return {"landed": False, "reason": "unfinished_merge", "files": unmerged,
                    "text": ("Not landed: your worktree has an unfinished merge with conflicts in "
                             f"{', '.join(unmerged)}. Resolve them, git add the files and git commit "
                             "(or give up the merge with git merge --abort), check, and land again.")}
        gitops.commit_all(a.tree, a.name, message)
        trunk = self.lab.branch_commit(self.trunk_branch)
        head = gitops.out(a.tree, "rev-parse", "HEAD")
        if gitops.git(a.tree, "merge-base", "--is-ancestor", head, trunk, check=False).returncode == 0:
            return {"landed": False, "reason": "nothing_to_land",
                    "text": "Nothing to land: everything in your worktree is on the trunk already."}
        quick = None if self.cfg.check == "none" else (self.cfg.check == "quick")
        res = gitops.plain_merge(self.lab, self.merger, self.trunk_branch, a.branch, quick,
                                 self.out / "logs" / f"land-{a.name}.log")
        base = {"files": res.files, "trunk_before": res.trunk_before, "trunk_after": res.trunk_after}
        if res.status == "no_change":
            return {**base, "landed": False, "reason": "nothing_to_land",
                    "text": "Nothing to land: your change makes no difference to the trunk."}
        if res.status == "conflict":
            self.log.emit("merge.conflict", a.name, files=res.files, branch=a.branch, trunk=res.trunk_before)
            return {**base, "landed": False, "reason": "merge_conflict",
                    "text": (f"Not landed: your change conflicts with the trunk in {', '.join(res.files)} "
                             "(Git line merge). Run sync, resolve the conflicts, check, and land again.")}
        if res.status == "clean":
            self.log.emit("merge.clean", a.name, files=res.files, branch=a.branch, trunk_after=res.trunk_after)
            self.log.emit("trunk.green", a.name, trunk=res.trunk_after, check=res.check)
            gitops.git(a.tree, "merge", "-q", "--ff-only", res.trunk_after, check=False)
            released = self.release_claims(a)
            text = (f"Landed: your change to {', '.join(res.files)} is on the trunk ({res.trunk_after[:12]}). "
                    "Your worktree is on the new trunk.")
            if released:
                text += f" Your claims were given back: {', '.join(released)}."
            text += " Start the next round with a different improvement."
            return {**base, "landed": True, "reason": "landed", "released": released, "text": text}
        # check_failed: the trunk moved, the check failed, the harness reverted.
        self.log.emit("merge.clean", a.name, files=res.files, branch=a.branch, trunk_after=res.trunk_before)
        self.log.emit("trunk.broken", a.name, reason=(res.check or {}).get("reason"), check=res.check)
        self.log.emit("trunk.green", a.name, trunk=res.trunk_after, reverted=True)
        change_base = gitops.out(a.tree, "merge-base", head, res.trunk_before)
        clean = gitops.reapply_after_revert(a.tree, change_base, head, res.trunk_after)
        why = (res.check or {}).get("reason") or "the check failed"
        text = (f"Not landed: after your change was merged, the check failed on the trunk ({why}), so it was "
                "reverted. Your worktree is now on the trunk with your change back as uncommitted edits"
                + ("" if clean else ", with conflict markers where it no longer applies cleanly")
                + f". Fix it, run the check, and land again. The check log is {self.out / 'logs' / f'land-{a.name}.log'}.")
        return {**base, "landed": False, "reason": "check_failed", "check": res.check, "text": text}

    def release_claims(self, a: Agent) -> list[str]:
        """In the claims arm a landing gives back the agent's claims, as the
        gate does in the arms with one."""
        if not (self.simon and self.claims_on and a.token):
            return []
        status, doc = self.simon.request("GET", "/v1/map?held=1")
        held = [h.get("entity") for h in (doc or {}).get("holders", []) if h.get("agent") == a.name]
        if not held:
            return []
        status, doc = self.simon.request("DELETE", "/v1/claims", {"entities": held}, token=a.token)
        return list((doc or {}).get("released") or []) if status == 200 else []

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
                      budget_micro_usd=0, run_id=cfg.run_id, dry_run=cfg.dry_run, simulated=cfg.dry_run,
                      harness_version=HARNESS_VERSION, prompt_version=prompt.PROMPT_VERSION)
        try:
            self.setup()
            run_start = time.time()
            for a in self.agents:
                self.launch(a)
            self.say(f"{len(self.agents)} agents running, budget {cfg.budget_s}s")
            self.supervise()
            self.drain()
            self.end_state()
            wall_ms = int((time.time() - run_start) * 1000)
            final = self.wrap_up()
        finally:
            for a in self.agents:
                if a.proc and a.proc.poll() is None:
                    os.killpg(a.proc.pid, signal.SIGKILL)
            if getattr(self, "land_server", None):
                self.land_server.stop()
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
        """Wait for every agent to end on its own or at its budget."""
        cfg = self.cfg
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
                    a.pump.join(timeout=10)
                    self.say(f"{a.name}: ended ({'stopped at the budget' if a.killed else f'exit {code}'})")
                    continue
                if now >= a.deadline:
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
                    if not a.left:
                        self.post_cost(a)
            time.sleep(0.25)

    def drain(self) -> None:
        """Let landings already in flight when the agents stopped finish, so
        a landing is never cut in half. Nothing new is landed."""
        deadline = time.time() + self.cfg.drain_s
        with self.merge_lock:
            pass  # a plain landing in progress holds the lock
        if self.simon:
            while time.time() < deadline:
                evs = events.read(self.out / "simon-data" / "events.jsonl")
                sub = sum(1 for e in evs if e.get("type") == "land.submitted")
                done = sum(1 for e in evs if e.get("type") in ("land.landed", "land.rejected"))
                if done >= sub:
                    break
                time.sleep(2)
            else:
                self.notes.append("a landing was still in flight when the drain timed out")
        for a in self.agents:
            self.post_cost(a)
            if self.simon and not a.left:
                self.simon.request("DELETE", f"/v1/agents/{a.name}", token=a.token)
                a.left = True
            elif not self.simon:
                self.log.emit("agent.leave", a.name, name=a.name)

    def end_state(self) -> None:
        """What each agent left that never landed."""
        trunk = self.lab.branch_commit(self.trunk_branch)
        for a in self.agents:
            state: dict = {}
            try:
                unmerged = gitops.out(a.tree, "diff", "--name-only", "--diff-filter=U").splitlines()
                stat = gitops.out(a.tree, "diff", "--shortstat", trunk)
                head = gitops.out(a.tree, "rev-parse", "HEAD")
                on_trunk = gitops.git(a.tree, "merge-base", "--is-ancestor", head, trunk, check=False).returncode == 0
                changed = gitops.out(a.tree, "diff", "--name-only", trunk).splitlines()
                state = {"unlanded_work": bool(changed) and (gitops.dirty(a.tree) or not on_trunk),
                         "files_differing_from_trunk": changed, "shortstat": stat, "unfinished_merge": unmerged,
                         "head_on_trunk": on_trunk}
            except RuntimeError as e:
                state = {"error": str(e)}
            a.outcome = state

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

    def attempts(self, merged: list[dict]) -> dict[str, list[ledger.Attempt]]:
        """Landing attempts per agent: simon's verdicts in the arms with a
        gate, the harness's plain landings in the others."""
        out: dict[str, list[ledger.Attempt]] = {a.name: [] for a in self.agents}
        for e in merged:
            who = e.get("agent")
            if who not in out:
                continue
            data = e.get("data") or {}
            t = events.ts_seconds(e.get("ts", ""))
            if e["type"] == "land.landed":
                out[who].append(ledger.Attempt(t, True, "landed"))
            elif e["type"] == "land.rejected":
                out[who].append(ledger.Attempt(t, False, data.get("reason", "unknown")))
            elif e["type"] == "land.plain" and data.get("reason") not in NOT_ATTEMPTS:
                out[who].append(ledger.Attempt(t, bool(data.get("landed")), data.get("reason", "")))
        return out

    def summarize(self, wall_ms: int, final: dict) -> dict:
        harness = events.read(self.out / "harness-events.jsonl")
        simon_ev = events.read(self.out / "simon-data" / "events.jsonl") if self.uses_simon else []
        merged = events.merge(harness, simon_ev)
        by_type: dict[str, list[dict]] = {}
        for e in merged:
            by_type.setdefault(e["type"], []).append(e)

        def count(t, pred=lambda e: True):
            return sum(1 for e in by_type.get(t, []) if pred(e))

        tries = self.attempts(merged)
        failed: dict[str, int] = {}
        for lst in tries.values():
            for t in lst:
                if not t.ok:
                    failed[t.reason] = failed.get(t.reason, 0) + 1
        blocked = blocked_time(merged, {a.name: a for a in self.agents})

        per_agent = []
        tot = {"input_tokens": 0, "output_tokens": 0, "cache_read_tokens": 0, "cache_write_tokens": 0}
        spent = wasted = tail = redo = 0
        per_landing: list[int] = []
        sources = set()
        for a in self.agents:
            c = a.meter.snapshot()
            micro, source = c.micro_usd()
            sources.add(source)
            series = list(a.series)
            if series and series[-1][1] != micro:
                series.append((a.ended or time.time(), micro))
            end = max([a.ended or time.time()] + [t.t for t in tries[a.name]])
            acct = ledger.account(series, tries[a.name], a.started, end)
            spent += acct["micro_usd"]
            wasted += acct["micro_usd_wasted"]
            tail += acct["micro_usd_wasted_tail"]
            redo += acct["micro_usd_wasted_redo"]
            per_landing += acct["micro_usd_per_landing"]
            for k in tot:
                tot[k] += getattr(c, k)
            (self.out / "agents" / a.name).mkdir(parents=True, exist_ok=True)
            (self.out / "agents" / a.name / "cost_series.json").write_text(json.dumps(
                {"t0": a.started, "series": [[round(t - a.started, 2), m] for t, m in series],
                 "attempts": [[round(t.t - a.started, 2), t.ok, t.reason] for t in tries[a.name]]}) + "\n")
            per_agent.append({
                "agent": a.name, "model": c.model, "turns": c.turns, "input_tokens": c.input_tokens,
                "output_tokens": c.output_tokens, "cache_read_tokens": c.cache_read_tokens,
                "cache_write_tokens": c.cache_write_tokens, "micro_usd": acct["micro_usd"], "cost_source": source,
                "reported_micro_usd": c.reported_micro_usd, "exact_output_counts": c.exact_output,
                "landings": acct["landings"], "failed_attempts": acct["failed_attempts"],
                "micro_usd_wasted": acct["micro_usd_wasted"], "micro_usd_wasted_tail": acct["micro_usd_wasted_tail"],
                "micro_usd_wasted_redo": acct["micro_usd_wasted_redo"],
                "micro_usd_per_landing": acct["micro_usd_per_landing"],
                "killed_at_budget": a.killed, "exit_code": a.exit_code,
                "wall_ms": int((a.ended - a.started) * 1000) if a.ended else None,
                "blocked_ms": blocked.get(a.name, {}).get("blocked_ms", 0),
                "denials": blocked.get(a.name, {}).get("denials", 0),
                "hook": {"edit_denials": c.denials, "stale_stops": c.stale_stops, "old_copy_blocks": c.old_copy_blocks,
                         "undo_asks": c.undo_asks},
                "stop_hook_blocks": c.stop_blocks,
                "stop_hook_released": self.stop_released(a),
                "end_state": a.outcome, "is_error": c.is_error, "result_text": (c.result_text or "")[:500],
            })
        landed = sum(p["landings"] for p in per_agent)
        bench = final.get("bench") or {}
        return {
            "run_id": self.cfg.run_id, "arm": self.cfg.arm, "agents": self.cfg.agents, "model": self.cfg.model,
            "budget_s": self.cfg.budget_s, "seed": self.cfg.seed, "dry_run": self.cfg.dry_run,
            "simulated": self.cfg.dry_run, "harness_version": HARNESS_VERSION, "prompt_version": prompt.PROMPT_VERSION,
            "landed_changes": landed,
            "landings_per_agent": round(landed / len(self.agents), 3),
            "agents_with_work_on_trunk": sum(1 for p in per_agent if p["landings"]),
            "agents_with_nothing_on_trunk": sum(1 for p in per_agent if not p["landings"]),
            "agents_with_unlanded_work_at_end": sum(1 for a in self.agents if a.outcome.get("unlanded_work")),
            "failed_attempts": sum(failed.values()),
            "failed_by_reason": failed,
            "conflicts": failed.get("merge_conflict", 0),
            "stale_rejections": failed.get("stale", 0),
            "check_failures": failed.get("check_failed", 0),
            "trunk_broken": count("trunk.broken"),
            "claim_denials": count("claim.denied"),
            "claims_granted": count("claim.granted"),
            "edits_blocked": count("edit.blocked"),
            "trunk_moved_outside_gate": count("trunk.moved"),
            "blocked_ms_total": sum(v.get("blocked_ms", 0) for v in blocked.values()),
            # simon's own measure: blocked_ms on each claim.granted, so a
            # wait that never ends in a grant is not in it.
            "blocked_ms_simon": sum((e.get("data") or {}).get("blocked_ms", 0) for e in by_type.get("claim.granted", [])),
            "hook_totals": {k: sum(p["hook"][k] for p in per_agent) for k in ("edit_denials", "stale_stops", "old_copy_blocks", "undo_asks")},
            "stop_hook_blocks": sum(p["stop_hook_blocks"] for p in per_agent),
            "agents_released_by_stop_hook": sum(1 for p in per_agent if p["stop_hook_released"] is not None),
            "tokens": tot,
            "micro_usd_spent": spent,
            "micro_usd_wasted": wasted,
            "micro_usd_wasted_tail": tail,
            "micro_usd_wasted_redo": redo,
            "wasted_share": round(wasted / spent, 4) if spent else None,
            "micro_usd_per_landed_change": round(spent / landed) if landed else None,
            "micro_usd_per_landing_segments": per_landing,
            "aborted": self.aborted,
            "notes": self.notes,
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
            "harness_version": HARNESS_VERSION, "prompt_version": prompt.PROMPT_VERSION,
            "dibs": {"path": str(cfg.dibs), "version": version_of([str(cfg.dibs), "--version"]), "sha256": sha256(cfg.dibs)},
            "simon": {"path": str(cfg.simon), "sha256": sha256(cfg.simon) if self.uses_simon else None, "args": self.simon.args if self.simon else None,
                      "healthz_at_start": getattr(self, "simon_health", None),
                      "switches": sorted(simon_flags(cfg.simon)) if self.uses_simon else None},
            "claude": None if cfg.dry_run else {"path": cfg.claude, "version": version_of([cfg.claude, "--version"])},
            "lab": {"path": str(cfg.lab), "baseline_commit": self.lab.baseline_commit(),
                    "lab_json": self.lab.info(), "cell_branch": self.trunk_branch,
                    "check": cfg.check, "check_command": self.check_command()},
            "prompt": {"source": "paraphrase of OptimizationBench task git-history-change-summary (optimbench-v1.0.0)",
                       "text": prompt.build(cfg.arm, cfg.agents, max(1, cfg.budget_s // 60), str(cfg.lab_scripts))},
            "hook": self.hook_command() or None,
            "stop_hook": self.stop_hook_command() if cfg.stop_hook else None,
            "stop_hook_rule": (f"nudge while more than {stophook.GRACE_S} s are left; let the agent stop after "
                               f"{stophook.MAX_IDLE_NUDGES} nudges in a row with no landing attempt of its own"
                               if cfg.stop_hook else None),
            "commands": {name: (self.bin / name).read_text() for name in ("land", "sync")} if getattr(self, "bin", None) else None,
            "plain_merge": f"merge.dibs.driver={gitops.LINE_MERGE_DRIVER}" if not self.gate_on else None,
            "prices": {"source": prices.PRICE_SOURCE, "assumptions": prices.ASSUMPTIONS,
                       "used_for": "every agent: list prices times the exact token counts of its turns"},
            "wasted_rule": ("spend from an agent's last successful landing (or its start) to its end, plus spend from "
                            "each failed landing attempt to that agent's next successful landing (or its end); "
                            "overlaps count once (collide/ledger.py)"),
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
