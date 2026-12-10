"""Cost per landing and wasted spend, from an agent's running cost and its
landing attempts. Run 2 of the collide experiment pre-registers these rules
(results/collide/prereg_run2.json):

- An agent's running cost is a step function: the estimated cost of all its
  model turns so far, sampled each time a turn's usage arrives.
- A landing attempt is a successful landing or a failed one. Requests that
  had nothing to land are not attempts.
- The cost of a landed change is the spend from the agent's previous
  successful landing (or its start) to this one.
- Wasted spend is the spend in the union of these windows:
  the tail, from the agent's last successful landing (or its start, if it
  never landed) to its end, which is work that never landed; and for each
  failed attempt, from that attempt to the agent's next successful landing
  (or its end), which is work redone after a rejection.
  Overlapping windows count once.
"""

from __future__ import annotations

from bisect import bisect_right
from dataclasses import dataclass


@dataclass
class Attempt:
    t: float
    ok: bool
    reason: str = ""


def cost_at(series: list[tuple[float, int]], t: float) -> int:
    """The running cost at time t: the last sample at or before t."""
    times = [s[0] for s in series]
    i = bisect_right(times, t)
    return series[i - 1][1] if i else 0


def windows(attempts: list[Attempt], start: float, end: float) -> tuple[list[tuple[float, float]], float]:
    """The wasted windows, merged, and where the tail starts."""
    ok_times = sorted(a.t for a in attempts if a.ok and start <= a.t <= end)
    tail_start = ok_times[-1] if ok_times else start
    spans = [(tail_start, end)]
    for a in attempts:
        if a.ok or not (start <= a.t <= end):
            continue
        nxt = next((t for t in ok_times if t > a.t), end)
        spans.append((a.t, nxt))
    spans.sort()
    merged: list[list[float]] = []
    for s, e in spans:
        if merged and s <= merged[-1][1]:
            merged[-1][1] = max(merged[-1][1], e)
        else:
            merged.append([s, e])
    return [(s, e) for s, e in merged], tail_start


def account(series: list[tuple[float, int]], attempts: list[Attempt], start: float, end: float) -> dict:
    """Spend, wasted spend (tail and redo) and the cost of each landed
    change, all in micro-dollars."""
    total = cost_at(series, end) if series else 0
    spans, tail_start = windows(attempts, start, end)
    wasted = sum(max(0, cost_at(series, e) - cost_at(series, s)) for s, e in spans)
    tail = max(0, total - cost_at(series, tail_start))
    landed = sorted(a.t for a in attempts if a.ok and start <= a.t <= end)
    per_landing = []
    prev = 0
    for t in landed:
        c = cost_at(series, t)
        per_landing.append(c - prev)
        prev = c
    failed = sum(1 for a in attempts if not a.ok and start <= a.t <= end)
    return {
        "micro_usd": total,
        "micro_usd_wasted": wasted,
        "micro_usd_wasted_tail": tail,
        "micro_usd_wasted_redo": wasted - tail,
        "landings": len(landed),
        "failed_attempts": failed,
        "micro_usd_per_landing": per_landing,
    }
