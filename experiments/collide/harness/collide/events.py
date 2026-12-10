"""Events in the format of PROTOCOL.md section 8.

The harness writes its own events (run.start, merge.*, trunk.*, cost.sample
in the arm without simon, run.end). In arms with simon, simon writes the
claim, edit and land events. At the end the two logs are merged by time into
one `events.jsonl` with fresh sequence numbers, so every arm can be replayed
the same way. simon's raw log is kept next to it, untouched.
"""

from __future__ import annotations

import json
import threading
from datetime import datetime, timezone
from pathlib import Path


def now_ts() -> str:
    t = datetime.now(timezone.utc)
    return t.strftime("%Y-%m-%dT%H:%M:%S.") + f"{t.microsecond // 1000:03d}Z"


def ts_seconds(ts: str) -> float:
    """Epoch seconds of an RFC 3339 timestamp; 0 when it does not parse."""
    try:
        return datetime.fromisoformat(ts.replace("Z", "+00:00")).timestamp()
    except ValueError:
        return 0.0


class Log:
    """The harness's own event log, written as it goes."""

    def __init__(self, path: Path):
        self.path = path
        self.lock = threading.Lock()
        self.seq = 0
        path.parent.mkdir(parents=True, exist_ok=True)
        self.file = path.open("a", encoding="utf-8")

    def emit(self, type_: str, agent: str | None = None, entities: list[str] | None = None, **data) -> dict:
        with self.lock:
            self.seq += 1
            event = {"seq": self.seq, "ts": now_ts(), "type": type_}
            if agent:
                event["agent"] = agent
            if entities:
                event["entities"] = entities
            event["data"] = data
            self.file.write(json.dumps(event, separators=(",", ":"), sort_keys=False) + "\n")
            self.file.flush()
            return event

    def close(self) -> None:
        with self.lock:
            self.file.close()


def read(path: Path) -> list[dict]:
    if not path.exists():
        return []
    out = []
    for line in path.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if line:
            out.append(json.loads(line))
    return out


# simon's own run markers describe simon's process, not the cell. The
# harness writes the cell's run.start and run.end, so simon's are left out
# of the merged log (they stay in simon-events.jsonl).
DROP_FROM_SIMON = {"run.start", "run.end"}


def merge(harness: list[dict], simon: list[dict]) -> list[dict]:
    """One log ordered by time, harness run.start first and run.end last.
    Ties keep simon's order before the harness's, and each source keeps its
    own order."""
    tagged = []
    for i, e in enumerate(simon):
        if e.get("type") in DROP_FROM_SIMON:
            continue
        tagged.append((e.get("ts", ""), 0, i, e))
    for i, e in enumerate(harness):
        tagged.append((e.get("ts", ""), 1, i, e))

    def rank(item):
        ts, src, i, e = item
        t = e.get("type")
        bucket = 0 if t == "run.start" and src == 1 else (2 if t == "run.end" and src == 1 else 1)
        return (bucket, ts, src, i)

    merged = []
    for seq, (_, src, _, e) in enumerate(sorted(tagged, key=rank), start=1):
        e = dict(e)
        e["seq"] = seq
        merged.append(e)
    return merged


def write(path: Path, events: list[dict]) -> None:
    with path.open("w", encoding="utf-8") as f:
        for e in events:
            f.write(json.dumps(e, separators=(",", ":")) + "\n")
