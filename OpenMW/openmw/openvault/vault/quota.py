"""Daily token allowance from the catalog and OpenVault's own usage_events.

The limit and the reset zone live on ``ProviderSpec``. This module does not
hard-code a provider id or a token number. ``usage_events`` is read only;
this module does not change its schema.

The limit belongs to a provider account (OpenVault#190). Keys that share a
non-empty ``account_id`` share one allowance, counted from their own rows. A
key with an empty ``account_id`` cannot be told apart from the others, so it
keeps the provider-wide sum: every row of that provider, keyless rows too.
"""

from __future__ import annotations

import contextlib
import math
import sqlite3
import time
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone, tzinfo
from pathlib import Path
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

import structlog

from openmw.openvault.vault.providers import get_provider
from openmw.openvault.vault.store import KeyRecord, KeyVault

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


def _tokens_since(db_path: Path, provider: str, since: float) -> int:
    if not db_path.is_file():
        return 0
    try:
        conn = sqlite3.connect(str(db_path), timeout=5.0)
    except sqlite3.Error:
        return 0
    try:
        found = conn.execute(
            "SELECT 1 FROM sqlite_master WHERE type='table' AND name='usage_events'"
        ).fetchone()
        if found is None:
            return 0
        row = conn.execute(
            "SELECT COALESCE(SUM(total_tokens), 0) FROM usage_events "
            "WHERE provider=? AND created_at>=? AND status>=200 AND status<300",
            (provider, float(since)),
        ).fetchone()
        return int(row[0] if row is not None else 0)
    except sqlite3.Error:
        return 0
    finally:
        conn.close()


def _tokens_for_keys(db_path: Path, provider: str, key_ids: tuple[str, ...], since: float) -> int:
    """Successful tokens of these vault keys since ``since``. One query."""
    if not key_ids or not db_path.is_file():
        return 0
    marks = ",".join("?" for _ in key_ids)
    try:
        with contextlib.closing(_connect(db_path)) as conn, conn:
            found = conn.execute(
                "SELECT 1 FROM sqlite_master WHERE type='table' AND name='usage_events'"
            ).fetchone()
            if found is None:
                return 0
            row = conn.execute(
                "SELECT COALESCE(SUM(total_tokens), 0) FROM usage_events "
                f"WHERE provider=? AND vault_key_id IN ({marks}) AND created_at>=? "
                "AND status>=200 AND status<300",
                (provider, *key_ids, float(since)),
            ).fetchone()
            return int(row[0] if row is not None else 0)
    except sqlite3.Error:
        return 0


def quota_view(
    provider: str,
    db_path: Path,
    *,
    now: float | None = None,
    key_ids: tuple[str, ...] | None = None,
) -> QuotaView:
    """``ok`` under the catalog ceiling, ``quota_exhausted`` once it is spent.

    ``key_ids`` None sums every row of the provider (today's provider-wide
    view). A tuple sums only those keys' rows: one provider account.
    """
    spec = get_provider(provider)
    if spec is None or spec.daily_token_limit is None or spec.daily_token_limit <= 0:
        return QuotaView("ok", 0, None, None)
    tz_name = spec.quota_reset_tz or "UTC"
    start, nxt = window_bounds(tz_name, now)
    if key_ids is None:
        used = _tokens_since(db_path, provider, start)
    else:
        used = _tokens_for_keys(db_path, provider, key_ids, start)
    reset_at = iso_utc(nxt)
    if used >= spec.daily_token_limit:
        return QuotaView("quota_exhausted", used, spec.daily_token_limit, reset_at)
    return QuotaView("ok", used, spec.daily_token_limit, reset_at)


def quota_blocks(provider: str, db_path: Path) -> bool:
    return quota_view(provider, db_path).status != "ok"


def account_of(record: KeyRecord) -> str:
    """The provider account a key belongs to, or "" when none is recorded."""
    return (record.account_id or "").strip()


def account_key_ids(vault: KeyVault, record: KeyRecord) -> tuple[str, ...] | None:
    """Every key of this provider account, or None for a key with no account.

    Disabled and tenant keys of the account are included: what they spent
    today came out of the same allowance.
    """
    account = account_of(record)
    if not account:
        return None
    return tuple(
        sorted(
            other.id
            for other in vault.list_keys()
            if other.provider == record.provider and account_of(other) == account
        )
    )


def key_quota_view(vault: KeyVault, record: KeyRecord, *, now: float | None = None) -> QuotaView:
    """The daily allowance this key draws on: its account's, else the provider's."""
    return quota_view(
        record.provider, vault.db_path, now=now, key_ids=account_key_ids(vault, record)
    )


def key_quota_blocks(vault: KeyVault, record: KeyRecord) -> bool:
    return key_quota_view(vault, record).status != "ok"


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
    conn = sqlite3.connect(str(db_path), timeout=5.0)
    conn.row_factory = sqlite3.Row
    return conn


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
    try:
        with contextlib.closing(_connect(db_path)) as conn, conn:
            found = conn.execute(
                "SELECT 1 FROM sqlite_master WHERE type='table' AND name='usage_events'"
            ).fetchone()
            if found is None:
                return {}
            rows = conn.execute(
                "SELECT vault_key_id, COALESCE(SUM(total_tokens), 0) "
                "FROM usage_events "
                "WHERE provider=? AND created_at>=? "
                "AND status>=200 AND status<300 AND vault_key_id!='' "
                "GROUP BY vault_key_id",
                (provider, float(since)),
            ).fetchall()
            return {str(row[0]): int(row[1]) for row in rows}
    except sqlite3.Error:
        return {}


def quota_retry_after_s(provider: str) -> int | None:
    """Whole seconds until the catalog window resets. None when untracked."""
    spec = get_provider(provider)
    if spec is None or spec.daily_token_limit is None:
        return None
    tz_name = spec.quota_reset_tz or "UTC"
    return max(1, math.ceil(seconds_until_reset(tz_name)))
