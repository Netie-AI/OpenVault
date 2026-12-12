"""Daily token allowance from the catalog and OpenVault's own usage_events.

The limit and the reset zone live on ``ProviderSpec``. This module does not
hard-code a provider id or a token number. ``usage_events`` is read only;
this module does not change its schema.
"""

from __future__ import annotations

import contextlib
import math
import sqlite3
import threading
import time
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone, tzinfo
from pathlib import Path
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

import structlog

from openmw.openvault.vault.providers import get_provider
from openmw.openvault.vault.sqlite_pool import connect_keys_db

log = structlog.get_logger()

_RESET_REASONS = frozenset(
    {
        "rate_limited",
        "rate_limit_text",
        "credits_exhausted",
        "quota_exhausted",
    }
)


@dataclass(frozen=True)
class QuotaView:
    """Health of one provider against its catalog daily allowance."""

    status: str
    tokens_used: int
    limit: int | None
    reset_at: str | None


def iso_utc(epoch: float) -> str:
    """UTC timestamp with a Z suffix and no fractional seconds."""
    return datetime.fromtimestamp(epoch, timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def _zone(tz_name: str) -> tzinfo:
    """The reset zone. Stock Windows ships no tz database, so a missing one
    must not take chat routing down: fall back to UTC and say so.

    ``tzdata`` is a declared Windows dependency; this is the net under it. The
    fallback shifts a non-UTC reset (Google resets on Pacific time) by hours,
    which is why it logs instead of staying quiet.
    """
    name = tz_name or "UTC"
    try:
        return ZoneInfo(name)
    except ZoneInfoNotFoundError:
        log.warning("quota_tz_missing_using_utc", tz=name)
        return timezone.utc


def window_bounds(tz_name: str, now: float | None = None) -> tuple[float, float]:
    """``(window_start, next_reset)`` as epoch seconds in ``tz_name``."""
    current = datetime.fromtimestamp(
        time.time() if now is None else now,
        _zone(tz_name),
    )
    start = current.replace(hour=0, minute=0, second=0, microsecond=0)
    nxt = start + timedelta(days=1)
    return start.timestamp(), nxt.timestamp()


def seconds_until_reset(tz_name: str, now: float | None = None) -> float:
    _, nxt = window_bounds(tz_name, now)
    current = time.time() if now is None else now
    return max(0.0, nxt - current)


def park_wait_s(provider: str, cooldown_s: float, reason: str) -> float:
    """How long a park lasts.

    A provider with a reset zone and no tracked token ceiling (Google) stays
    parked until that zone's next midnight. Everyone else keeps ``cooldown_s``.
    """
    wait = max(0.0, cooldown_s)
    spec = get_provider(provider)
    if spec is None or spec.daily_token_limit is not None or not spec.quota_reset_tz:
        return wait
    if reason not in _RESET_REASONS:
        return wait
    return seconds_until_reset(spec.quota_reset_tz)


_quota_lock = threading.Lock()
_tokens_cache: dict[tuple[str, str, float], int] = {}
_by_key_cache: dict[tuple[str, str, float], dict[str, int]] = {}


def note_usage_written() -> None:
    """Drop quota sums after a ledger write so the next read is fresh."""
    with _quota_lock:
        _tokens_cache.clear()
        _by_key_cache.clear()


def _tokens_since(db_path: Path, provider: str, since: float) -> int:
    if not db_path.is_file():
        return 0
    cache_key = (str(db_path.resolve()), provider, float(since))
    with _quota_lock:
        cached = _tokens_cache.get(cache_key)
        if cached is not None:
            return cached
    try:
        conn = connect_keys_db(db_path)
        found = conn.execute(
            "SELECT 1 FROM sqlite_master WHERE type='table' AND name='usage_events'"
        ).fetchone()
        if found is None:
            used = 0
        else:
            row = conn.execute(
                "SELECT COALESCE(SUM(total_tokens), 0) FROM usage_events "
                "WHERE provider=? AND created_at>=? AND status>=200 AND status<300",
                (provider, float(since)),
            ).fetchone()
            used = int(row[0] if row is not None else 0)
    except sqlite3.Error:
        return 0
    with _quota_lock:
        _tokens_cache[cache_key] = used
    return used


def quota_view(provider: str, db_path: Path, *, now: float | None = None) -> QuotaView:
    """``ok`` under the catalog ceiling, ``quota_exhausted`` once it is spent."""
    spec = get_provider(provider)
    if spec is None or spec.daily_token_limit is None or spec.daily_token_limit <= 0:
        return QuotaView("ok", 0, None, None)
    tz_name = spec.quota_reset_tz or "UTC"
    start, nxt = window_bounds(tz_name, now)
    used = _tokens_since(db_path, provider, start)
    reset_at = iso_utc(nxt)
    if used >= spec.daily_token_limit:
        return QuotaView("quota_exhausted", used, spec.daily_token_limit, reset_at)
    return QuotaView("ok", used, spec.daily_token_limit, reset_at)


def quota_blocks(provider: str, db_path: Path) -> bool:
    return quota_view(provider, db_path).status != "ok"


def quota_window(provider: str, now: float | None = None) -> tuple[float, float, int | None]:
    """``(window_start, next_reset, daily_limit)`` for one provider.

    The catalog reset zone is used when the provider defines one. Otherwise
    the window is the UTC day. ``daily_limit`` is the catalog ceiling, or
    None when the catalog does not track one.
    """
    spec = get_provider(provider)
    tz_name = "UTC"
    limit: int | None = None
    if spec is not None:
        if spec.quota_reset_tz:
            tz_name = spec.quota_reset_tz
        if spec.daily_token_limit is not None and spec.daily_token_limit > 0:
            limit = spec.daily_token_limit
    start, nxt = window_bounds(tz_name, now)
    return start, nxt, limit


def _connect(db_path: Path) -> sqlite3.Connection:
    return connect_keys_db(db_path)


def tokens_used_for_key(
    db_path: Path,
    *,
    provider: str,
    vault_key_id: str,
    since: float,
) -> int:
    """Successful ``usage_events`` tokens for one vault key since ``since``.

    Read only. This function does not change the usage schema. A row with an
    empty ``vault_key_id`` is not attributed to a key.
    """
    if not db_path.is_file() or not vault_key_id:
        return 0
    try:
        with contextlib.closing(_connect(db_path)) as conn, conn:
            found = conn.execute(
                "SELECT 1 FROM sqlite_master WHERE type='table' AND name='usage_events'"
            ).fetchone()
            if found is None:
                return 0
            row = conn.execute(
                "SELECT COALESCE(SUM(total_tokens), 0) FROM usage_events "
                "WHERE provider=? AND vault_key_id=? AND created_at>=? "
                "AND status>=200 AND status<300",
                (provider, vault_key_id, float(since)),
            ).fetchone()
            return int(row[0] if row is not None else 0)
    except sqlite3.Error:
        return 0


def tokens_used_by_key(
    db_path: Path,
    *,
    provider: str,
    since: float,
) -> dict[str, int]:
    """Successful ``usage_events`` tokens grouped by vault key since ``since``.

    Read only. One query. Rows with an empty ``vault_key_id`` are skipped.
    """
    if not db_path.is_file():
        return {}
    cache_key = (str(db_path.resolve()), provider, float(since))
    with _quota_lock:
        cached = _by_key_cache.get(cache_key)
        if cached is not None:
            return dict(cached)
    try:
        with contextlib.closing(_connect(db_path)) as conn, conn:
            found = conn.execute(
                "SELECT 1 FROM sqlite_master WHERE type='table' AND name='usage_events'"
            ).fetchone()
            if found is None:
                grouped: dict[str, int] = {}
            else:
                rows = conn.execute(
                    "SELECT vault_key_id, COALESCE(SUM(total_tokens), 0) "
                    "FROM usage_events "
                    "WHERE provider=? AND created_at>=? "
                    "AND status>=200 AND status<300 AND vault_key_id!='' "
                    "GROUP BY vault_key_id",
                    (provider, float(since)),
                ).fetchall()
                grouped = {str(row[0]): int(row[1]) for row in rows}
    except sqlite3.Error:
        return {}
    with _quota_lock:
        _by_key_cache[cache_key] = grouped
    return dict(grouped)


def quota_retry_after_s(provider: str) -> int | None:
    """Whole seconds until the catalog window resets. None when untracked."""
    spec = get_provider(provider)
    if spec is None or spec.daily_token_limit is None:
        return None
    tz_name = spec.quota_reset_tz or "UTC"
    return max(1, math.ceil(seconds_until_reset(tz_name)))
