"""Reading Claude Code's `--output-format stream-json --verbose` output.

Each line is one JSON object. The ones that matter here:

- `{"type": "system", "subtype": "init", "model": ...}` names the model.
- `{"type": "assistant", "message": {"id", "model", "usage": {...}}}` is one
  model turn. A turn with several content blocks can arrive as several
  lines with the same message id and the same usage. That usage is the one
  from the start of the message: its output count is a few tokens, not the
  final count (run 1 of the collide experiment undercounted output about
  sevenfold this way).
- With `--include-partial-messages`, `{"type": "stream_event", "event":
  {...}}` wraps the raw API stream. `message_start` carries the message id
  and its input and cache counts; `message_delta` carries the final output
  count of the message in flight. These are exact: they add up to the
  totals on the result line.
- `{"type": "result", "total_cost_usd": ..., "usage": {...}}` ends the run
  with Claude Code's own totals. An agent stopped at its time budget never
  writes one.

The meter keeps one usage record per message id and sums them. The
estimated cost (list prices times tokens) is what the collide harness uses
for every agent in run 2, so that agents stopped at the budget and agents
that ended on their own are costed the same way; the reported cost is kept
next to it when there is one.
"""

from __future__ import annotations

import json
import threading
from dataclasses import dataclass, field

from collide import prices

FIELDS = ("input_tokens", "output_tokens", "cache_read_tokens", "cache_write_tokens")
API_FIELD = {"input_tokens": "input_tokens", "output_tokens": "output_tokens",
             "cache_read_tokens": "cache_read_input_tokens", "cache_write_tokens": "cache_creation_input_tokens"}

# Text in a tool result that marks what the dibs hooks said to the agent.
HOOK_MARKERS = {
    "denials": "Edit stopped by dibs",
    "stale_stops": "older than the trunk",
    "old_copy_blocks": "on an old copy",
    "undo_asks": "undo your change",
}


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
    stale_stops: int = 0
    old_copy_blocks: int = 0
    undo_asks: int = 0
    stop_blocks: int = 0  # times the Stop hook sent the agent back to work
    exact_output: bool = False  # output counts came from message_delta

    def estimated_micro_usd(self) -> int | None:
        return prices.micro_usd(self.model, self.input_tokens, self.output_tokens,
                                self.cache_read_tokens, self.cache_write_tokens)

    def micro_usd(self) -> tuple[int, str]:
        """Cost and where it came from: "estimated" (list prices times the
        exact token counts), or "reported" when the model has no price."""
        est = self.estimated_micro_usd()
        if est is not None:
            return est, "estimated"
        if self.reported_micro_usd is not None:
            return self.reported_micro_usd, "reported"
        return 0, "unknown_model"


@dataclass
class Meter:
    """Thread-safe running totals for one agent's stream."""

    counters: Counters = field(default_factory=Counters)
    usage: dict[str, dict[str, int]] = field(default_factory=dict)
    current: str | None = None  # message id of the message being streamed
    lock: threading.Lock = field(default_factory=threading.Lock)
    bad_lines: int = 0
    anon: int = 0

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

    def _record(self, mid: str, usage: dict, final: bool) -> None:
        rec = self.usage.get(mid)
        if rec is None:
            rec = self.usage[mid] = {k: 0 for k in FIELDS}
            self.counters.turns += 1
        for k in FIELDS:
            v = usage.get(API_FIELD[k])
            if isinstance(v, int):
                # message_delta repeats the cumulative counts of the
                # message; the largest seen is the final one.
                rec[k] = max(rec[k], v)
        if final:
            self.counters.exact_output = True
        self._total()

    def _total(self) -> None:
        c = self.counters
        for k in FIELDS:
            setattr(c, k, sum(r[k] for r in self.usage.values()))

    def _apply(self, obj: dict) -> None:
        c = self.counters
        kind = obj.get("type")
        if kind == "system" and obj.get("subtype") == "init":
            c.model = obj.get("model") or c.model
        elif kind == "stream_event":
            if obj.get("parent_tool_use_id"):
                return  # a subagent's stream; its turns come as assistant lines
            ev = obj.get("event") or {}
            if ev.get("type") == "message_start":
                msg = ev.get("message") or {}
                self.current = msg.get("id") or f"anon-{self.anon}"
                self.anon += 1
                if msg.get("model"):
                    c.model = msg["model"]
                self._record(self.current, msg.get("usage") or {}, False)
            elif ev.get("type") == "message_delta" and self.current:
                self._record(self.current, ev.get("usage") or {}, True)
        elif kind == "assistant":
            msg = obj.get("message") or {}
            mid = msg.get("id")
            if msg.get("model") and not obj.get("parent_tool_use_id"):
                c.model = msg["model"]
            if not mid:
                mid = f"anon-{self.anon}"
                self.anon += 1
            self._record(mid, msg.get("usage") or {}, False)
        elif kind == "user":
            content = (obj.get("message") or {}).get("content") or []
            for block in content if isinstance(content, list) else []:
                if not isinstance(block, dict):
                    continue
                if block.get("type") == "tool_result":
                    text = json.dumps(block.get("content"))
                    for name, marker in HOOK_MARKERS.items():
                        if marker in text:
                            setattr(c, name, getattr(c, name) + 1)
                elif block.get("type") == "text" and str(block.get("text", "")).startswith("Stop hook feedback"):
                    c.stop_blocks += 1
        elif kind == "result":
            cost = obj.get("total_cost_usd")
            if isinstance(cost, (int, float)):
                c.reported_micro_usd = int(round(cost * 1_000_000))
            usage = obj.get("usage") or {}
            if usage and not self.usage:
                # A stream with no turns of its own (a fake agent's, say):
                # take the result's totals.
                self._record("result", usage, True)
            c.is_error = bool(obj.get("is_error"))
            c.result_text = obj.get("result") if isinstance(obj.get("result"), str) else None

    def snapshot(self) -> Counters:
        with self.lock:
            return Counters(**self.counters.__dict__)


def keep_on_disk(obj: dict | None) -> bool:
    """Which lines of the stream the harness writes to stream.jsonl. The
    partial-message deltas (every few tokens of text) are dropped; the
    message_start and message_delta events, which carry usage, are kept."""
    if obj is None:
        return True
    if obj.get("type") != "stream_event":
        return True
    return (obj.get("event") or {}).get("type") in ("message_start", "message_delta")
