"""Per-hop attempt ledger in keys.db.

Additive table ``hop_attempts``. This module does not ALTER ``keys`` or
``usage_events``. A row is one fallback send: no request body, no response
body, and no provider key.

Rows older than ``HOP_ATTEMPT_RETENTION_S`` (7 days) are deleted. The table
is also capped at ``HOP_ATTEMPT_MAX_ROWS`` newest rows.
"""

from __future__ import annotations

import contextlib
import sqlite3
import time
from dataclasses import dataclass
from pathlib import Path

from openmw.openvault.vault.parks import clip_error_text

HOP_ATTEMPT_RETENTION_S = 7 * 24 * 60 * 60
HOP_ATTEMPT_MAX_ROWS = 2000
#: Trailing window used to skip or deprioritize a slow/failed hop.
HOP_LATENCY_WINDOW_S = 15 * 60
HOP_LATENCY_SAMPLE_CAP = 20
#: NVIDIA p50 is ~14s; hops at or above that recent median are "slow".
SLOW_HOP_MS = 14_000
SLOW_HOP_MIN_SAMPLES = 2
FAIL_STREAK_SKIP = 2
_FAIL_STATUSES = frozenset({"timeout", "error", "500", "502", "503", "504"})

_REQUEST_ID_MAX = 64
_KEY_ID_MAX = 80
_MODEL_MAX = 200
_STATUS_MAX = 32


@dataclass(frozen=True)
class HopAttempt:
    request_id: str
    key_id: str
    model: str
    status: str
    latency_ms: int | None
    reason: str
    ts: float


def _connect(db_path: Path) -> sqlite3.Connection:
    db_path.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(str(db_path), timeout=5.0)
    conn.row_factory = sqlite3.Row
    return conn


def _plain(text: str, limit: int) -> str:
    cleaned = text.replace("\x00", "").strip()
    if len(cleaned) <= limit:
        return cleaned
    return cleaned[:limit]


def _ensure(conn: sqlite3.Connection) -> None:
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS hop_attempts (
          request_id TEXT NOT NULL,
          key_id TEXT NOT NULL,
          model TEXT NOT NULL DEFAULT '',
          status TEXT NOT NULL DEFAULT '',
          latency_ms INTEGER,
          reason TEXT NOT NULL DEFAULT '',
          ts REAL NOT NULL
        )
        """
    )
    conn.execute(
        """
        CREATE INDEX IF NOT EXISTS ix_hop_attempts_ts
          ON hop_attempts (ts)
        """
    )


def _prune(conn: sqlite3.Connection, now: float) -> None:
    cutoff = now - HOP_ATTEMPT_RETENTION_S
    conn.execute("DELETE FROM hop_attempts WHERE ts < ?", (cutoff,))
    count_row = conn.execute("SELECT COUNT(*) FROM hop_attempts").fetchone()
    count = int(count_row[0] if count_row is not None else 0)
    extra = count - HOP_ATTEMPT_MAX_ROWS
    if extra <= 0:
        return
    conn.execute(
        """
        DELETE FROM hop_attempts
        WHERE rowid IN (
          SELECT rowid FROM hop_attempts
          ORDER BY ts ASC, rowid ASC
          LIMIT ?
        )
        """,
        (extra,),
    )


def record_hop_attempt(
    db_path: Path,
    *,
    request_id: str,
    key_id: str,
    model: str,
    status: str,
    latency_ms: int,
    reason: str,
    ts: float | None = None,
    now: float | None = None,
) -> None:
    """Insert one attempt and prune. ``reason`` is scrubbed. Bodies are not."""
    written = time.time() if ts is None else float(ts)
    current = time.time() if now is None else float(now)
    latency = max(0, int(latency_ms))
    with contextlib.closing(_connect(db_path)) as conn, conn:
        _ensure(conn)
        conn.execute(
            """
            INSERT INTO hop_attempts
              (request_id, key_id, model, status, latency_ms, reason, ts)
            VALUES (?, ?, ?, ?, ?, ?, ?)
            """,
            (
                _plain(request_id, _REQUEST_ID_MAX),
                _plain(key_id, _KEY_ID_MAX),
                _plain(model, _MODEL_MAX),
                _plain(status, _STATUS_MAX),
                latency,
                clip_error_text(reason),
                written,
            ),
        )
        _prune(conn, current)


def load_hop_attempts(db_path: Path) -> list[HopAttempt]:
    if not db_path.is_file():
        return []
    with contextlib.closing(_connect(db_path)) as conn, conn:
        _ensure(conn)
        rows = conn.execute(
            """
            SELECT request_id, key_id, model, status, latency_ms, reason, ts
            FROM hop_attempts
            ORDER BY ts ASC, rowid ASC
            """
        ).fetchall()
    return [
        HopAttempt(
            request_id=str(row["request_id"]),
            key_id=str(row["key_id"]),
            model=str(row["model"] or ""),
            status=str(row["status"] or ""),
            latency_ms=None if row["latency_ms"] is None else int(row["latency_ms"]),
            reason=str(row["reason"] or ""),
            ts=float(row["ts"]),
        )
        for row in rows
    ]


@dataclass(frozen=True)
class HopLatency:
    """Recent send history for one vault key. No bodies, no secrets."""

    key_id: str
    samples: int
    median_ms: int
    fail_streak: int
    last_status: str


def _median_ms(values: list[int]) -> int:
    if not values:
        return 0
    ordered = sorted(values)
    return int(ordered[len(ordered) // 2])


def _fail_streak(statuses: list[str]) -> int:
    streak = 0
    for status in reversed(statuses):
        if status.lower() not in _FAIL_STATUSES:
            break
        streak += 1
    return streak


def recent_hop_stats(
    db_path: Path,
    *,
    window_s: float = HOP_LATENCY_WINDOW_S,
    now: float | None = None,
    limit: int = HOP_LATENCY_SAMPLE_CAP,
) -> dict[str, HopLatency]:
    """Last ``limit`` attempts per key inside ``window_s``. Empty db is empty."""
    if not db_path.is_file():
        return {}
    stamp = time.time() if now is None else float(now)
    cutoff = stamp - float(window_s)
    with contextlib.closing(_connect(db_path)) as conn, conn:
        _ensure(conn)
        rows = conn.execute(
            """
            SELECT key_id, status, latency_ms, ts
            FROM hop_attempts
            WHERE ts >= ?
            ORDER BY ts ASC, rowid ASC
            """,
            (cutoff,),
        ).fetchall()
    by_key: dict[str, list[tuple[str, int]]] = {}
    for row in rows:
        key_id = str(row["key_id"] or "")
        if not key_id:
            continue
        status = str(row["status"] or "")
        latency = 0 if row["latency_ms"] is None else max(0, int(row["latency_ms"]))
        bucket = by_key.setdefault(key_id, [])
        bucket.append((status, latency))
        extra = len(bucket) - int(limit)
        if extra > 0:
            del bucket[0:extra]
    out: dict[str, HopLatency] = {}
    for key_id, samples in by_key.items():
        statuses = [item[0] for item in samples]
        latencies = [item[1] for item in samples]
        out[key_id] = HopLatency(
            key_id=key_id,
            samples=len(samples),
            median_ms=_median_ms(latencies),
            fail_streak=_fail_streak(statuses),
            last_status=statuses[-1] if statuses else "",
        )
    return out


def hop_skip_reason(
    stats: HopLatency | None,
    remaining_s: float,
    *,
    hop_cap_s: float,
) -> str | None:
    """Why this hop should not be sent, or None to try it.

    A hop whose recent median cannot fit in the remaining budget is skipped.
    A hop with consecutive timeouts/errors is skipped when the remaining
    budget is already shorter than one hop cap, so it cannot burn the last
    seconds of a walk that still has other candidates.
    """
    if stats is None:
        return None
    median_s = stats.median_ms / 1000.0
    if stats.samples >= SLOW_HOP_MIN_SAMPLES and median_s > remaining_s:
        return f"recent p50 {median_s:.0f}s exceeds remaining {remaining_s:.0f}s"
    if stats.fail_streak >= FAIL_STREAK_SKIP and remaining_s < hop_cap_s:
        return "recent consecutive failures"
    return None


def hop_slow_rank(stats: HopLatency | None) -> int:
    """Higher means later in the walk. 0 keeps policy order."""
    if stats is None:
        return 0
    if stats.fail_streak >= FAIL_STREAK_SKIP:
        return 2
    if stats.samples >= SLOW_HOP_MIN_SAMPLES and stats.median_ms >= SLOW_HOP_MS:
        return 1
    return 0
