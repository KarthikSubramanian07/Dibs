"""Reading Claude Code's `--output-format stream-json --verbose` output.

Each line is one JSON object. The ones that matter here:

- `{"type": "system", "subtype": "init", "model": ...}` names the model.
- `{"type": "assistant", "message": {"id", "model", "usage": {...}}}` is one
  model turn. A turn with several content blocks can arrive as several
  lines with the same message id and the same usage, so usage is counted
  once per message id.
- `{"type": "result", "total_cost_usd": ..., "usage": {...}}` ends the run
  with Claude Code's own totals.

The meter keeps cumulative counters. When the result line arrives its
totals replace the running sums: they are the agent's own numbers.
"""

from __future__ import annotations

import json
import threading
from dataclasses import dataclass, field

from collide import prices


@dataclass
class Counters:
    model: str = ""
    input_tokens: int = 0
    output_tokens: int = 0
    cache_read_tokens: int = 0
    cache_write_tokens: int = 0
    turns: int = 0
    # Cost as Claude Code reported it, in micro-dollars, once the result
    # line has arrived.
    reported_micro_usd: int | None = None
    is_error: bool | None = None
    result_text: str | None = None
    denials: int = 0  # tool results that came back from a denied hook

    def micro_usd(self) -> tuple[int, str]:
        """Cost and where it came from: "reported" or "estimated"."""
        if self.reported_micro_usd is not None:
            return self.reported_micro_usd, "reported"
        est = prices.micro_usd(
            self.model,
            self.input_tokens,
            self.output_tokens,
            self.cache_read_tokens,
            self.cache_write_tokens,
        )
        return (est or 0), ("estimated" if est is not None else "unknown_model")


@dataclass
class Meter:
    """Thread-safe running totals for one agent's stream."""

    counters: Counters = field(default_factory=Counters)
    seen: set[str] = field(default_factory=set)
    lock: threading.Lock = field(default_factory=threading.Lock)
    bad_lines: int = 0

    def feed(self, line: str) -> dict | None:
        line = line.strip()
        if not line:
            return None
        try:
            obj = json.loads(line)
        except json.JSONDecodeError:
            with self.lock:
                self.bad_lines += 1
            return None
        if not isinstance(obj, dict):
            return None
        with self.lock:
            self._apply(obj)
        return obj

    def _apply(self, obj: dict) -> None:
        c = self.counters
        kind = obj.get("type")
        if kind == "system" and obj.get("subtype") == "init":
            c.model = obj.get("model") or c.model
        elif kind == "assistant":
            msg = obj.get("message") or {}
            mid = msg.get("id")
            if msg.get("model"):
                c.model = msg["model"]
            if mid and mid in self.seen:
                return
            if mid:
                self.seen.add(mid)
            usage = msg.get("usage") or {}
            c.turns += 1
            c.input_tokens += int(usage.get("input_tokens") or 0)
            c.output_tokens += int(usage.get("output_tokens") or 0)
            c.cache_read_tokens += int(usage.get("cache_read_input_tokens") or 0)
            c.cache_write_tokens += int(usage.get("cache_creation_input_tokens") or 0)
        elif kind == "user":
            for block in ((obj.get("message") or {}).get("content") or []):
                if isinstance(block, dict) and block.get("type") == "tool_result":
                    text = json.dumps(block.get("content"))
                    if "Edit stopped by dibs" in text:
                        c.denials += 1
        elif kind == "result":
            usage = obj.get("usage") or {}
            if usage:
                c.input_tokens = int(usage.get("input_tokens") or 0)
                c.output_tokens = int(usage.get("output_tokens") or 0)
                c.cache_read_tokens = int(usage.get("cache_read_input_tokens") or 0)
                c.cache_write_tokens = int(usage.get("cache_creation_input_tokens") or 0)
            cost = obj.get("total_cost_usd")
            if isinstance(cost, (int, float)):
                c.reported_micro_usd = int(round(cost * 1_000_000))
            c.is_error = bool(obj.get("is_error"))
            c.result_text = obj.get("result") if isinstance(obj.get("result"), str) else None

    def snapshot(self) -> Counters:
        with self.lock:
            return Counters(**self.counters.__dict__)
