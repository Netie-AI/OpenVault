"""Egress gate and pacing per upstream key, and the caller in-flight flag (OpenVault#201).

``OPENVAULT_EGRESS_PACE=1`` turns this on. Any other value leaves the walk
exactly as it was: no gate, no pacing, no in-flight cap.

One :class:`EgressGate` serves one request. The proxy asks it twice per hop:

* :meth:`EgressGate.enter_hop` takes a concurrency slot on the vault key
  (``route/semaphore.py``). A full or rate-limited key returns ``None`` and
  the walk moves to the next candidate. It does not wait on that key.
* :meth:`EgressGate.may_send` paces each send over a trailing window
  (``route/window_limiter.py``) and re-checks a 429 hold set mid-hop.

A provider counts a send when it arrives, so the window is stamped when the
request is handed to the transport (:meth:`EgressGate.sending`), not when
:meth:`EgressGate.may_send` admits it. Between the two the send holds a
pending place in the window, so a slow step after admit can never let more
than the paced count arrive inside one trailing window. The gap from hand-off
to arrival is short but not zero (httpx work, a GC pause, a busy loop), so a
send is admitted against the window plus :data:`ARRIVAL_GUARD_MS`.

When a pass ends with nothing served and at least one key was skipped as busy,
the proxy waits for a slot release (bounded by ``pace.queue_deadline_ms``) and
walks again. Past the deadline the caller gets 429 ``openvault_all_hops_busy``
with ``Retry-After``.
"""

from __future__ import annotations

import math
import os
import threading
import time
import weakref
from collections.abc import AsyncIterator, Awaitable, Callable, Mapping
from typing import Any

import structlog

from openmw.openvault.route import semaphore
from openmw.openvault.route.fallback_signals import parse_reset_from_headers
from openmw.openvault.route.window_limiter import RateLimitWindow, SlidingWindowLimiter
from openmw.openvault.vault.ratelimit import TokenBudgetLimiter
from openmw.openvault.vault.route_policy import (
    PacePolicy,
    RoutePolicy,
    RoutePolicyError,
    load_route_policy,
)
from openmw.openvault.vault.usage_store import HopTrace

log = structlog.get_logger()

EGRESS_PACE_ENV = "OPENVAULT_EGRESS_PACE"
ALL_HOPS_BUSY = "openvault_all_hops_busy"
#: Longest hold an upstream retry hint can put on a key. A larger hint is a
#: daily reset; the existing park handles that.
MAX_RETRY_HINT_S = 3600.0
#: Walk outcomes a busy key could still turn into a served answer.
_WAITABLE_ERRORS = frozenset(
    {"openvault_fallback_exhausted", "pin_unavailable", "openvault_role_no_hops"}
)
#: Added to every pace window at admit. Covers jitter between the stamp at
#: hand-off and the arrival the provider counts. Measured in-process at
#: 0.1-0.9 ms; 50 ms leaves room for a loaded runner and costs 0.08% of a
#: 60 s window.
ARRIVAL_GUARD_MS = 50

_window = SlidingWindowLimiter(now=lambda: time.monotonic() * 1000.0)
_window_lock = threading.Lock()
#: Admitted sends per key not yet handed to the transport. Guarded by _window_lock.
_pending: dict[str, int] = {}


def egress_pace_enabled(environ: Mapping[str, str] | None = None) -> bool:
    """True only for ``OPENVAULT_EGRESS_PACE=1``. Default off."""
    env = os.environ if environ is None else environ
    return (env.get(EGRESS_PACE_ENV) or "").strip() == "1"


class EgressGate:
    """Per request view of the per key gates. Not shared between requests."""

    def __init__(self, pace: PacePolicy) -> None:
        self._pace = pace
        self._busy = 0
        self._hints: list[float] = []
        self._held: list[Callable[[], None]] = []
        self._reserved: list[str] = []
        self._deadline = time.monotonic() + pace.queue_deadline_ms / 1000.0

    @property
    def busy_skips(self) -> int:
        return self._busy

    def _note_busy(self, hint_s: float | None) -> None:
        self._busy += 1
        if hint_s is not None and hint_s > 0:
            self._hints.append(hint_s)

    def begin_pass(self) -> None:
        self._busy = 0
        self._hints = []

    def enter_hop(self, provider: str, key_id: str) -> Callable[[], None] | None:
        """A release for this key's slot, or ``None`` when it is full or held."""
        limit = self._pace.limit_for(provider, key_id)
        cap = limit.max_in_flight if limit.max_in_flight is not None else 1 << 30
        release = semaphore.try_acquire(key_id, max_concurrency=cap)
        if release is None:
            self._note_busy(semaphore.rate_limited_for_s(key_id) or None)
            return None
        self._held.append(release)
        return release

    def release_held(self) -> None:
        """Free every slot this request still holds. Safe to call again."""
        self.drop_unsent()
        held, self._held = self._held, []
        for release in held:
            release()

    def hand_off(self) -> Callable[[], None]:
        """Move the held slots to the caller (a stream), which must call the result."""
        self.drop_unsent()
        held, self._held = self._held, []

        def release() -> None:
            for one in held:
                one()

        return release

    def may_send(self, provider: str, key_id: str) -> bool:
        """Pace one send on this key. False means skip the key for this pass.

        True reserves a place in the key's window. Call :meth:`sending` right
        before the transport call; an unsent reservation is dropped by
        :meth:`release_held` or :meth:`hand_off`.
        """
        hold = semaphore.rate_limited_for_s(key_id)
        if hold > 0:
            self._note_busy(hold)
            return False
        limit = self._pace.limit_for(provider, key_id)
        if limit.requests is None or limit.window_ms is None:
            return True
        with _window_lock:
            got = _window.try_acquire(
                key_id,
                RateLimitWindow(limit.requests, limit.window_ms + ARRIVAL_GUARD_MS),
                pending=_pending.get(key_id, 0),
                record=False,
            )
            if got.allowed:
                _pending[key_id] = _pending.get(key_id, 0) + 1
                self._reserved.append(key_id)
        if got.allowed:
            return True
        self._note_busy(got.retry_after_ms / 1000.0)
        return False

    def sending(self, key_id: str) -> None:
        """Stamp the window: the send admitted on ``key_id`` goes to the transport now.

        No-op for a key this request did not reserve (a local hop, or no pace).
        """
        if key_id not in self._reserved:
            return
        self._reserved.remove(key_id)
        with _window_lock:
            _unpend(key_id)
            _window.record(key_id)

    def drop_unsent(self) -> None:
        """Give back every reservation that never reached the transport."""
        reserved, self._reserved = self._reserved, []
        if not reserved:
            return
        with _window_lock:
            for key_id in reserved:
                _unpend(key_id)

    def note_upstream_429(self, key_id: str, headers: Mapping[str, str]) -> None:
        """Hold the key for the upstream retry hint (#155 option a). No hint, no hold."""
        reset_ms = parse_reset_from_headers(headers)
        if reset_ms is None:
            return
        now = time.time()
        until = min(reset_ms / 1000.0, now + MAX_RETRY_HINT_S)
        if until <= now:
            return
        semaphore.set_rate_limited_until(key_id, until)
        log.info("openvault_egress_key_held", key_ref=key_id[:8], hold_s=round(until - now, 3))

    def should_wait(self, trace: HopTrace, status: int) -> bool:
        return self._busy > 0 and status >= 400 and trace.error_type in _WAITABLE_ERRORS

    async def wait(self) -> bool:
        """Wait for a release or the soonest hint. False once the deadline has passed."""
        remaining = self._deadline - time.monotonic()
        if remaining <= 0:
            return False
        hint = min(self._hints) if self._hints else remaining
        await semaphore.wait_for_change(min(remaining, hint))
        return True

    def refusal(self, trace: HopTrace, errors: list[str]) -> tuple[int, dict[str, Any]]:
        retry = max(1, math.ceil(min(self._hints))) if self._hints else 1
        trace.error_type = ALL_HOPS_BUSY
        trace.retry_after_s = retry
        return 429, {
            "error": {
                "message": "every upstream key for this request is busy; retry later",
                "type": ALL_HOPS_BUSY,
                "retry_after_s": retry,
                "details": errors,
            }
        }


def open_gate(policy: RoutePolicy | None) -> EgressGate | None:
    """The request's gate, or ``None`` when ``OPENVAULT_EGRESS_PACE`` is off.

    ``policy`` is the one the request already loaded for its caps. Without one
    the policy file is read here. An unreadable file keeps the built-in
    default (a queue deadline and no limits): the app already refused that
    request with 503 before it reached the proxy.
    """
    if not egress_pace_enabled():
        return None
    if policy is None:
        try:
            policy = load_route_policy()
        except RoutePolicyError:
            return EgressGate(PacePolicy())
    return EgressGate(policy.pace)


def reset_trace_for_retry(trace: HopTrace) -> None:
    """Clear what a busy pass wrote, so the next pass starts clean."""
    trace.error_type = ""
    trace.retry_after_s = None


class ReleasingStream:
    """Wrap a byte stream so a key slot is freed on every exit.

    Frees on exhaustion, on any error or ``CancelledError`` while reading, on
    :meth:`aclose`, and, if the stream is dropped without ever being read (a
    client gone before the first chunk), when it is garbage collected. The
    last is the #190 half-open slot leak this exists to prevent.
    """

    def __init__(
        self,
        inner: AsyncIterator[bytes],
        release: Callable[[], None],
        *,
        on_close: Callable[[], Awaitable[None]] | None = None,
    ) -> None:
        self._inner = inner
        self._on_close = on_close
        self._started = False
        self._finalizer = weakref.finalize(self, release)

    def __aiter__(self) -> ReleasingStream:
        return self

    async def __anext__(self) -> bytes:
        self._started = True
        try:
            return await self._inner.__anext__()
        except BaseException:
            self._finalizer()
            raise

    async def aclose(self) -> None:
        try:
            closer = getattr(self._inner, "aclose", None)
            if closer is not None:
                await closer()
            # An async generator that never started has no finally to run, so
            # its upstream response is closed here instead.
            if not self._started and self._on_close is not None:
                await self._on_close()
        finally:
            self._finalizer()


class CallerSlot:
    """One request's place in its caller's ``max_in_flight`` (OpenVault#201 slice B).

    The route holds one of these for the whole request. A stream takes the
    release with :meth:`hand_off`; every other exit is covered by
    :meth:`release_unless_handed` in the route's ``finally``.
    """

    def __init__(self) -> None:
        self._release: Callable[[], None] | None = None
        self._handed = False

    def enter(self, limiter: TokenBudgetLimiter, identity: str, tier: str | None) -> bool:
        """False when the caller is already at ``max_in_flight``. Flag off: always True."""
        if not egress_pace_enabled():
            return True
        release = limiter.try_enter(identity, tier=tier)
        if release is None:
            return False
        self._release = release
        return True

    def hand_off(self) -> Callable[[], None]:
        self._handed = True
        release = self._release
        return release if release is not None else _no_release

    def release_unless_handed(self) -> None:
        if not self._handed and self._release is not None:
            self._release()


def _unpend(key_id: str) -> None:
    """Caller holds ``_window_lock``."""
    left = _pending.get(key_id, 0) - 1
    if left > 0:
        _pending[key_id] = left
    else:
        _pending.pop(key_id, None)


def _no_release() -> None:
    return None


def release_on_collect(owner: object, release: Callable[[], None]) -> Callable[[], None]:
    """Run ``release`` once, now when called or later when ``owner`` is collected."""
    return weakref.finalize(owner, release)


def reset() -> None:
    """Drop every gate and window. Tests only."""
    semaphore.reset()
    with _window_lock:
        _window.reset()
        _pending.clear()


__all__ = [
    "ALL_HOPS_BUSY",
    "ARRIVAL_GUARD_MS",
    "EGRESS_PACE_ENV",
    "CallerSlot",
    "EgressGate",
    "ReleasingStream",
    "egress_pace_enabled",
    "open_gate",
    "release_on_collect",
    "reset",
    "reset_trace_for_retry",
]
