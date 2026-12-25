"""In-memory token and policy lookups for the gateway hot path (OV-DEV-TEST-MODE).

Measured on a mocked upstream, every ``/v1/chat/completions`` call paid for
three lookups that almost never change between calls:

* ``ApiKeyStore.verify``: open ``keys.db``, hash lookup, close.
* ``ApiKeyStore.touch``: one committed ``UPDATE`` per request just to move
  ``last_used_at``. That commit was the single largest lookup cost.
* ``load_route_policy``: read and parse one or two JSON files.

This module caches all three in memory. It is **off unless**
``OPENVAULT_LOOKUP_CACHE=1`` (or dev mode, which turns it on). With it off, the
gateway calls the uncached store and loader exactly as before.

Refreshed on change, never on a timer alone:

* Every ``ApiKeyStore`` write (issue, set_tier, revoke) replaces a sidecar
  generation file next to ``keys.db``. The cache compares that file's
  ``(inode, mtime_ns, size)`` on each lookup and drops every cached token when
  it moves. That covers a revoke in this process and a ``set_tier`` from the
  CLI in another process. A revoke in this process also drops the entry
  directly.
* The policy cache keys on the ``OPENVAULT_ROUTE_POLICY`` value and the
  ``(mtime_ns, size, inode)`` of every policy file. An operator edit applies on
  the next request, the same as the uncached loader.
* A TTL (default 30 s) bounds staleness if the generation file cannot be
  written or read.

What is cached: the token's SHA-256 digest maps to its record. The raw token is
never stored. Unknown and revoked tokens are never cached, so a 401 always
goes to the store.

``touch`` is coalesced to at most one write per key per ``touch_interval_s``
(default 60 s) while the cache is on. ``last_used_at`` is display metadata. No
auth decision reads it.
"""

from __future__ import annotations

import os
import threading
import time
from dataclasses import dataclass
from pathlib import Path

import structlog

from openmw.openvault.vault.api_keys import (
    ApiKeyRecord,
    ApiKeyStore,
    generation_path,
    token_digest,
)
from openmw.openvault.vault.route_policy import (
    DEFAULT_POLICY_PATH,
    POLICY_ENV,
    RoutePolicy,
    load_route_policy,
)

log = structlog.get_logger()

LOOKUP_CACHE_ENV = "OPENVAULT_LOOKUP_CACHE"
LOOKUP_CACHE_TTL_ENV = "OPENVAULT_LOOKUP_CACHE_TTL_S"
DEFAULT_TTL_S = 30.0
DEFAULT_TOUCH_INTERVAL_S = 60.0

_Signature = tuple[int, int, int] | None


def lookup_cache_enabled() -> bool:
    """True only when ``OPENVAULT_LOOKUP_CACHE`` is exactly ``1`` or dev mode is on."""
    if os.environ.get(LOOKUP_CACHE_ENV, "") == "1":
        return True
    from openmw.openvault.dev_mode import dev_mode_requested

    return dev_mode_requested()


def configured_ttl_s() -> float:
    """TTL from ``OPENVAULT_LOOKUP_CACHE_TTL_S``. Bad or non-positive values keep 30 s."""
    raw = (os.environ.get(LOOKUP_CACHE_TTL_ENV) or "").strip()
    if not raw:
        return DEFAULT_TTL_S
    try:
        value = float(raw)
    except ValueError:
        log.warning("lookup_cache_ttl_invalid", value=raw)
        return DEFAULT_TTL_S
    return value if value > 0 else DEFAULT_TTL_S


def _stat_signature(path: Path) -> _Signature:
    try:
        st = os.stat(path)
    except OSError:
        return None
    return (st.st_ino, st.st_mtime_ns, st.st_size)


@dataclass(frozen=True)
class _Entry:
    record: ApiKeyRecord
    cached_at: float


class CachingApiKeyStore(ApiKeyStore):
    """``ApiKeyStore`` whose ``verify`` and ``touch`` stay in memory between changes.

    Everything else (issue, list, set_tier, revoke, match_issued) is the base
    class unchanged. ``match_issued`` backs ``POST /api/apikeys/verify`` and
    keeps its constant-time store lookup.
    """

    def __init__(
        self,
        db_path: Path | None = None,
        *,
        ttl_s: float | None = None,
        touch_interval_s: float = DEFAULT_TOUCH_INTERVAL_S,
    ) -> None:
        super().__init__(db_path)
        self._ttl_s = ttl_s if ttl_s is not None else configured_ttl_s()
        self._touch_interval_s = touch_interval_s
        self._lock = threading.Lock()
        self._entries: dict[str, _Entry] = {}
        self._touched: dict[str, float] = {}
        self._generation: _Signature = _stat_signature(generation_path(self._db_path))
        self.hits = 0
        self.misses = 0

    def _refresh_generation(self) -> None:
        """Drop every entry when another writer moved the generation file."""
        current = _stat_signature(generation_path(self._db_path))
        if current != self._generation:
            self._entries.clear()
            self._generation = current

    def verify(self, token: str) -> ApiKeyRecord | None:
        if not token:
            return None
        digest = token_digest(token)
        now = time.monotonic()
        gen_path = generation_path(self._db_path)
        with self._lock:
            self._refresh_generation()
            entry = self._entries.get(digest)
            if entry is not None and now - entry.cached_at < self._ttl_s:
                self.hits += 1
                return entry.record
            before = self._generation
        record = super().verify(token)
        with self._lock:
            self.misses += 1
            self._entries.pop(digest, None)
            # A set_tier or revoke that committed while the store was being read
            # moved the generation. The row just read may predate it, so it is
            # returned once and not kept.
            if record is not None and _stat_signature(gen_path) == before:
                self._entries[digest] = _Entry(record=record, cached_at=now)
        return record

    def touch(self, key_id: str, *, when: float | None = None) -> None:
        now = time.monotonic()
        with self._lock:
            last = self._touched.get(key_id)
            if last is not None and now - last < self._touch_interval_s:
                return
            self._touched[key_id] = now
        super().touch(key_id, when=when)

    def set_tier(self, key_id: str, tier: str) -> ApiKeyRecord:
        record = super().set_tier(key_id, tier)
        self._forget_key(key_id)
        return record

    def revoke(self, key_id: str, *, reason: str = "") -> bool:
        revoked = super().revoke(key_id, reason=reason)
        self._forget_key(key_id)
        return revoked

    def _forget_key(self, key_id: str) -> None:
        with self._lock:
            for digest in [d for d, e in self._entries.items() if e.record.key_id == key_id]:
                del self._entries[digest]
            self._touched.pop(key_id, None)
            self._generation = _stat_signature(generation_path(self._db_path))


class RoutePolicyCache:
    """``load_route_policy`` memoised on the env value and each file's stat."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._key: tuple[object, ...] | None = None
        self._policy: RoutePolicy | None = None

    @staticmethod
    def _current_key() -> tuple[object, ...] | None:
        override = (os.environ.get(POLICY_ENV) or "").strip()
        paths = [DEFAULT_POLICY_PATH]
        if override:
            paths.append(Path(override))
        sigs = [_stat_signature(p) for p in paths]
        if any(s is None for s in sigs):
            # A missing file must reach the loader so it raises, every time.
            return None
        return (override, *sigs)

    def load(self) -> RoutePolicy:
        """Cached policy, or the loader's result (or its ``RoutePolicyError``)."""
        key = self._current_key()
        with self._lock:
            if key is not None and key == self._key and self._policy is not None:
                return self._policy
        policy = load_route_policy()
        with self._lock:
            self._key = key
            self._policy = policy if key is not None else None
        return policy


__all__ = [
    "DEFAULT_TOUCH_INTERVAL_S",
    "DEFAULT_TTL_S",
    "LOOKUP_CACHE_ENV",
    "LOOKUP_CACHE_TTL_ENV",
    "CachingApiKeyStore",
    "RoutePolicyCache",
    "configured_ttl_s",
    "lookup_cache_enabled",
]
