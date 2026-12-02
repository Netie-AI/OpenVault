"""Exact-match response cache for temperature-0 chat calls.

The key is the issued API key id plus the SHA-256 of the canonical JSON
body, plus the route role (the gateway strips ``role`` before the proxy
sees the body). The bearer token is never part of the key. Entries live
in this process only and are capped; the oldest inserted entry is dropped.
Nothing here is written to the key vault.

A request is eligible only when ``temperature`` is exactly 0, the call is
not a stream, and an issued key id was supplied. Errors are not stored.
"""

from __future__ import annotations

import copy
import hashlib
import json
import math
import threading
from collections import OrderedDict
from collections.abc import Mapping
from dataclasses import dataclass

#: Exact-match hits are rare (temperature must be 0). This caps memory.
RESPONSE_CACHE_MAX_ENTRIES = 64

_Slot = tuple[str, str, str]


def temperature_is_exact_zero(body: Mapping[str, object]) -> bool:
    """True only when the caller set ``temperature`` to numeric 0.

    Missing, ``false``, strings, and any other number are not a match.
    ``bool`` is rejected first because ``False == 0`` in Python.
    """
    if "temperature" not in body:
        return False
    value = body["temperature"]
    if isinstance(value, bool) or not isinstance(value, int | float):
        return False
    if isinstance(value, float) and not math.isfinite(value):
        return False
    return value == 0


def canonical_body_hash(body: Mapping[str, object]) -> str | None:
    """SHA-256 hex of canonical JSON, or None when the body is not JSON."""
    try:
        encoded = json.dumps(
            body,
            sort_keys=True,
            separators=(",", ":"),
            ensure_ascii=False,
            allow_nan=False,
        ).encode("utf-8")
    except (TypeError, ValueError):
        return None
    return hashlib.sha256(encoded).hexdigest()


def cacheable_request(key_id: str, request: Mapping[str, object]) -> bool:
    """True when this caller and body are allowed to use the response cache."""
    if not key_id.strip():
        return False
    if not temperature_is_exact_zero(request):
        return False
    if request.get("stream") not in (None, False):
        return False
    return canonical_body_hash(request) is not None


@dataclass(frozen=True)
class CachedResponse:
    """One stored non-stream success. ``body`` is a private copy."""

    status: int
    body: dict[str, object]
    provider: str
    model_served: str
    vault_key_id: str = ""
    served_local: bool = False
    served_downgraded: bool = False
    downgraded_from: str = ""
    downgraded_to: str = ""
    output_cap_tokens: int | None = None
    output_cap_source: str = ""


def make_cached_response(
    *,
    status: int,
    body: Mapping[str, object],
    provider: str,
    model_served: str,
    vault_key_id: str = "",
    served_local: bool = False,
    served_downgraded: bool = False,
    downgraded_from: str = "",
    downgraded_to: str = "",
    output_cap_tokens: int | None = None,
    output_cap_source: str = "",
) -> CachedResponse:
    """Copy ``body`` into a cache entry. The caller's dict is not retained."""
    return CachedResponse(
        status=status,
        body=dict(body),
        provider=provider,
        model_served=model_served,
        vault_key_id=vault_key_id,
        served_local=served_local,
        served_downgraded=served_downgraded,
        downgraded_from=downgraded_from,
        downgraded_to=downgraded_to,
        output_cap_tokens=output_cap_tokens,
        output_cap_source=output_cap_source,
    )


def _clone(response: CachedResponse) -> CachedResponse:
    return CachedResponse(
        status=response.status,
        body=copy.deepcopy(response.body),
        provider=response.provider,
        model_served=response.model_served,
        vault_key_id=response.vault_key_id,
        served_local=response.served_local,
        served_downgraded=response.served_downgraded,
        downgraded_from=response.downgraded_from,
        downgraded_to=response.downgraded_to,
        output_cap_tokens=response.output_cap_tokens,
        output_cap_source=response.output_cap_source,
    )


def _is_success(response: CachedResponse) -> bool:
    if response.status < 200 or response.status >= 300:
        return False
    if not response.provider or not response.model_served:
        return False
    return not isinstance(response.body.get("error"), dict)


class ResponseCache:
    """Bounded in-process map. Isolation is the issued key id on every slot."""

    def __init__(self, max_entries: int = RESPONSE_CACHE_MAX_ENTRIES) -> None:
        if max_entries < 1:
            raise ValueError("max_entries must be at least 1")
        self._max_entries = max_entries
        self._entries: OrderedDict[_Slot, CachedResponse] = OrderedDict()
        self._lock = threading.Lock()

    @property
    def max_entries(self) -> int:
        return self._max_entries

    def size(self) -> int:
        """How many responses are stored right now."""
        with self._lock:
            return len(self._entries)

    def clear(self) -> None:
        """Drop every entry. Tests use this so one process cannot leak a body."""
        with self._lock:
            self._entries.clear()

    def lookup(
        self,
        key_id: str,
        request: Mapping[str, object],
        *,
        route_role: str = "",
    ) -> CachedResponse | None:
        """Return a copy of the stored response, or None on a miss."""
        slot = self._slot(key_id, request, route_role)
        if slot is None:
            return None
        with self._lock:
            found = self._entries.get(slot)
            if found is None:
                return None
            try:
                return _clone(found)
            except (TypeError, ValueError, copy.Error):
                return None

    def store(
        self,
        key_id: str,
        request: Mapping[str, object],
        response: CachedResponse,
        *,
        route_role: str = "",
    ) -> bool:
        """Remember one success. False when the request or response is ineligible.

        Re-storing an existing slot replaces the value and does not move it,
        so eviction stays insertion order: the oldest inserted entry goes first.
        """
        if not _is_success(response):
            return False
        slot = self._slot(key_id, request, route_role)
        if slot is None:
            return False
        try:
            saved = _clone(response)
        except (TypeError, ValueError, copy.Error):
            return False
        with self._lock:
            self._entries[slot] = saved
            while len(self._entries) > self._max_entries:
                self._entries.popitem(last=False)
        return True

    def stored_blob(self) -> str:
        """JSON of stored bodies and key ids. Tests use this to prove secrets stay out."""
        with self._lock:
            rows: list[dict[str, object]] = []
            for (key_id, digest, role), entry in self._entries.items():
                rows.append(
                    {
                        "key_id": key_id,
                        "digest": digest,
                        "route_role": role,
                        "status": entry.status,
                        "body": copy.deepcopy(entry.body),
                        "provider": entry.provider,
                        "model_served": entry.model_served,
                        "vault_key_id": entry.vault_key_id,
                    }
                )
        try:
            return json.dumps(rows, sort_keys=True, default=str)
        except (TypeError, ValueError):
            return ""

    def _slot(
        self,
        key_id: str,
        request: Mapping[str, object],
        route_role: str,
    ) -> _Slot | None:
        ident = key_id.strip()
        if not cacheable_request(ident, request):
            return None
        digest = canonical_body_hash(request)
        if digest is None:
            return None
        return (ident, digest, route_role.strip())


_CACHE = ResponseCache()


def get_response_cache() -> ResponseCache:
    """The process-wide cache ``chat_completions`` consults."""
    return _CACHE


def reset_response_cache() -> None:
    """Empty the process-wide cache. Tests call this around each case."""
    _CACHE.clear()


__all__ = [
    "RESPONSE_CACHE_MAX_ENTRIES",
    "CachedResponse",
    "ResponseCache",
    "cacheable_request",
    "canonical_body_hash",
    "get_response_cache",
    "make_cached_response",
    "reset_response_cache",
    "temperature_is_exact_zero",
]
