"""Per upstream key concurrency gate for the asyncio request path (OpenVault#201).

The gate key is the vault key id. The proxy calls :func:`try_acquire` right
before a send: a full key returns ``None`` and the walk moves to the next
candidate instead of waiting on it. :func:`acquire` is the waiting form, for a
caller that wants a bounded queue.

``rate_limited_until`` is set from a parsed upstream retry hint on a 429
(:func:`set_rate_limited_until`, #155 option a). Until then the key is not
handed out, even with a free slot.

State is a plain dict behind a ``threading.Lock``. Every critical section is
short and never awaits, so it is safe on one event loop, across the
TestClient portal thread, and from a GC finalizer that releases a slot.
Waiters are futures on their own loop, woken with ``call_soon_threadsafe``.
"""

from __future__ import annotations

import asyncio
import threading
import time
from collections.abc import Callable
from dataclasses import dataclass

SEMAPHORE_QUEUE_FULL = "SEMAPHORE_QUEUE_FULL"
SEMAPHORE_TIMEOUT = "SEMAPHORE_TIMEOUT"


@dataclass
class _KeyGate:
    running: int = 0
    max_concurrency: int = 3
    waiting: int = 0
    rate_limited_until: float | None = None


_gates: dict[str, _KeyGate] = {}
# RLock: a GC finalizer may release a slot on a thread that is already inside.
_gate_lock = threading.RLock()
_waiters: list[tuple[asyncio.AbstractEventLoop, asyncio.Future[None]]] = []


class SemaphoreError(Exception):
    """Base for semaphore acquire failures."""

    code: str

    def __init__(self, message: str, code: str) -> None:
        super().__init__(message)
        self.code = code


class SemaphoreQueueFullError(SemaphoreError):
    def __init__(self, key: str, max_queue_size: int) -> None:
        super().__init__(
            f"Semaphore queue full ({max_queue_size}) for {key}",
            SEMAPHORE_QUEUE_FULL,
        )


class SemaphoreTimeoutError(SemaphoreError):
    def __init__(self, key: str, timeout_ms: int) -> None:
        super().__init__(
            f"Semaphore timeout after {timeout_ms}ms for {key}",
            SEMAPHORE_TIMEOUT,
        )


def _is_rate_limited(gate: _KeyGate, now: float) -> bool:
    if gate.rate_limited_until is None:
        return False
    if now >= gate.rate_limited_until:
        gate.rate_limited_until = None
        return False
    return True


def _drop_if_idle(key: str, gate: _KeyGate) -> None:
    if gate.running == 0 and gate.waiting == 0 and gate.rate_limited_until is None:
        _gates.pop(key, None)


def _wake_all() -> None:
    """Wake every waiter. Caller holds ``_gate_lock``."""
    pending = list(_waiters)
    _waiters.clear()
    for loop, fut in pending:
        if loop.is_closed():
            continue
        loop.call_soon_threadsafe(_resolve, fut)


def _resolve(fut: asyncio.Future[None]) -> None:
    if not fut.done():
        fut.set_result(None)


def _create_release(key: str) -> Callable[[], None]:
    released = False

    def release() -> None:
        nonlocal released
        with _gate_lock:
            if released:
                return
            released = True
            gate = _gates.get(key)
            if gate is not None:
                if gate.running > 0:
                    gate.running -= 1
                _drop_if_idle(key, gate)
            _wake_all()

    return release


def try_acquire(key: str, *, max_concurrency: int) -> Callable[[], None] | None:
    """Take a slot now, or return ``None`` when the key is full or rate limited.

    The returned release is idempotent. Call it on every exit path.
    """
    now = time.time()
    with _gate_lock:
        gate = _gates.get(key)
        if gate is None:
            gate = _KeyGate(max_concurrency=max_concurrency)
            _gates[key] = gate
        gate.max_concurrency = max_concurrency
        if gate.running < gate.max_concurrency and not _is_rate_limited(gate, now):
            gate.running += 1
            return _create_release(key)
        _drop_if_idle(key, gate)
        return None


def set_rate_limited_until(key: str, until: float) -> None:
    """Hold ``key`` back until ``until`` (epoch seconds). A later hint never shortens it."""
    with _gate_lock:
        gate = _gates.get(key)
        if gate is None:
            gate = _KeyGate()
            _gates[key] = gate
        current = gate.rate_limited_until
        if current is None or until > current:
            gate.rate_limited_until = until


def rate_limited_for_s(key: str, now: float | None = None) -> float:
    """Seconds this key stays rate limited. ``0.0`` when it is not."""
    stamp = time.time() if now is None else now
    with _gate_lock:
        gate = _gates.get(key)
        if gate is None or not _is_rate_limited(gate, stamp):
            if gate is not None:
                _drop_if_idle(key, gate)
            return 0.0
        until = gate.rate_limited_until
        return max(0.0, (until or stamp) - stamp)


def in_flight(key: str) -> int:
    with _gate_lock:
        gate = _gates.get(key)
        return gate.running if gate is not None else 0


async def wait_for_change(timeout_s: float) -> None:
    """Return when any slot is released, or after ``timeout_s``, whichever is first."""
    if timeout_s <= 0:
        return
    loop = asyncio.get_running_loop()
    fut: asyncio.Future[None] = loop.create_future()
    entry = (loop, fut)
    with _gate_lock:
        _waiters.append(entry)
    try:
        await asyncio.wait_for(asyncio.shield(fut), timeout=timeout_s)
    except asyncio.TimeoutError:
        pass
    finally:
        with _gate_lock:
            if entry in _waiters:
                _waiters.remove(entry)


async def acquire(
    key: str,
    *,
    max_concurrency: int = 3,
    timeout_ms: int = 30_000,
    max_queue_size: int | None = None,
) -> Callable[[], None]:
    """Wait for a slot up to ``timeout_ms``; returns a release callable."""
    release = try_acquire(key, max_concurrency=max_concurrency)
    if release is not None:
        return release
    with _gate_lock:
        gate = _gates.setdefault(key, _KeyGate(max_concurrency=max_concurrency))
        if max_queue_size is not None and max_queue_size >= 0 and gate.waiting >= max_queue_size:
            _drop_if_idle(key, gate)
            raise SemaphoreQueueFullError(key, max_queue_size)
        gate.waiting += 1
    deadline = time.monotonic() + timeout_ms / 1000.0
    try:
        while True:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise SemaphoreTimeoutError(key, timeout_ms)
            hold = rate_limited_for_s(key)
            await wait_for_change(min(remaining, hold) if hold > 0 else remaining)
            release = try_acquire(key, max_concurrency=max_concurrency)
            if release is not None:
                return release
    finally:
        with _gate_lock:
            gate_now = _gates.get(key)
            if gate_now is not None:
                gate_now.waiting = max(0, gate_now.waiting - 1)
                _drop_if_idle(key, gate_now)


def reset() -> None:
    """Drop every gate. Tests only."""
    with _gate_lock:
        _gates.clear()
        _wake_all()
