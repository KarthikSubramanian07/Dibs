"""List prices, used only to estimate the cost of an agent that was stopped
before Claude Code printed its own total.

Claude Code's final `result` line carries `total_cost_usd`. That number is
used whenever it exists. An agent stopped at its time budget never prints
it, so its cost is estimated from the token counts in its stream with the
prices below, and the summary says which agents were estimated.

Source: Anthropic list prices per million tokens as published in the Claude
API reference (cached 2026-11-03), first-party API. Input, output and cache
read are published there. Two values are assumptions and are marked so: the
price of writing the 5-minute cache, taken as 1.25 times input, and the
cache read price for Haiku 5.5, taken as 0.1 times input.
"""

from __future__ import annotations

from dataclasses import dataclass

PRICE_SOURCE = "Anthropic first-party list prices per MTok (Claude API reference, cached 2026-11-03)"
ASSUMPTIONS = [
    "cache write (5 minute) priced at 1.25x input",
    "Haiku 5.5 cache read priced at 0.1x input",
]


@dataclass(frozen=True)
class Price:
    """Dollars per million tokens."""

    input: float
    output: float
    cache_read: float
    cache_write: float


def _p(inp: float, out: float, cache_read: float | None = None) -> Price:
    return Price(inp, out, cache_read if cache_read is not None else inp * 0.1, inp * 1.25)


# Matched by substring of the model id, first match wins.
TABLE: list[tuple[str, Price]] = [
    ("fable", _p(8.0, 40.0, 0.20)),
    ("mythos", _p(8.0, 40.0, 0.20)),
    ("opus", _p(4.0, 20.0, 0.20)),
    ("sonnet", _p(2.0, 10.0, 0.10)),
    ("haiku", _p(0.10, 0.50)),
]


def price_for(model: str) -> Price | None:
    m = (model or "").lower()
    for key, price in TABLE:
        if key in m:
            return price
    return None


def micro_usd(model: str, input_tokens: int, output_tokens: int, cache_read: int, cache_write: int) -> int | None:
    """Estimated cost in millionths of a dollar, or None for an unknown model."""
    p = price_for(model)
    if p is None:
        return None
    # price per MTok == micro-dollars per token
    total = (
        input_tokens * p.input
        + output_tokens * p.output
        + cache_read * p.cache_read
        + cache_write * p.cache_write
    )
    return int(round(total))
