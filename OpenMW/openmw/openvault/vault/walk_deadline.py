"""Wall-clock deadline for one FreeRoute provider walk.

DMS sends ``X-OpenVault-Max-Wait-S``. OpenVault used to ignore it, so a walk
could sit on slow free hops (NVIDIA p95 ~44s, Gemini 429s that hang for minutes)
until the ledger row was tens of minutes old. The walk now stops at this
deadline and returns ``openvault_walk_timeout``.

The header may lower the wait. It cannot raise it past ``WALK_DEADLINE_MAX_S``.
A missing or junk header keeps the server default (``OPENVAULT_WALK_DEADLINE_S``,
else 45s). Per-hop send time is the remaining budget, capped at
``OPENVAULT_HOP_TIMEOUT_S`` (else 20s) so one slow hop cannot eat the walk.
"""

from __future__ import annotations

import math
import os
import time
from collections.abc import Callable, Mapping

MAX_WAIT_HEADER = "X-OpenVault-Max-Wait-S"
WALK_DEADLINE_ENV = "OPENVAULT_WALK_DEADLINE_S"
HOP_TIMEOUT_ENV = "OPENVAULT_HOP_TIMEOUT_S"
DEFAULT_WALK_DEADLINE_S = 45.0
WALK_DEADLINE_MIN_S = 2.0
WALK_DEADLINE_MAX_S = 120.0
DEFAULT_HOP_TIMEOUT_S = 20.0
HOP_TIMEOUT_MIN_S = 1.0
MIN_HOP_SEND_S = 0.5
WALK_TIMEOUT_TYPE = "openvault_walk_timeout"


def _env_seconds(
    environ: Mapping[str, str] | None,
    name: str,
    *,
    default: float,
    floor: float,
    ceil: float,
) -> float:
    source: Mapping[str, str] = os.environ if environ is None else environ
    raw = str(source.get(name, "") or "").strip()
    if not raw:
        return default
    try:
        value = float(raw)
    except ValueError:
        return default
    if not math.isfinite(value):
        return default
    if value < floor:
        return floor
    if value > ceil:
        return ceil
    return value


def default_walk_deadline_s(environ: Mapping[str, str] | None = None) -> float:
    """Server default for the whole walk. Junk env keeps 45s. Clamped 2-120."""
    return _env_seconds(
        environ,
        WALK_DEADLINE_ENV,
        default=DEFAULT_WALK_DEADLINE_S,
        floor=WALK_DEADLINE_MIN_S,
        ceil=WALK_DEADLINE_MAX_S,
    )


def hop_timeout_cap_s(environ: Mapping[str, str] | None = None) -> float:
    """Per-hop send cap inside the remaining walk budget. Junk env keeps 20s."""
    return _env_seconds(
        environ,
        HOP_TIMEOUT_ENV,
        default=DEFAULT_HOP_TIMEOUT_S,
        floor=HOP_TIMEOUT_MIN_S,
        ceil=WALK_DEADLINE_MAX_S,
    )


def parse_max_wait_s(
    raw: str | None,
    *,
    default: float | None = None,
    environ: Mapping[str, str] | None = None,
) -> float:
    """Parse ``X-OpenVault-Max-Wait-S``. Missing or junk keeps ``default``."""
    limit = default_walk_deadline_s(environ) if default is None else float(default)
    if raw is None:
        return limit
    text = str(raw).strip()
    if not text:
        return limit
    try:
        value = float(text)
    except ValueError:
        return limit
    if not math.isfinite(value):
        return limit
    if value < WALK_DEADLINE_MIN_S:
        return WALK_DEADLINE_MIN_S
    if value > WALK_DEADLINE_MAX_S:
        return WALK_DEADLINE_MAX_S
    return value


class WalkDeadline:
    """One request's remaining wall-clock budget. ``clock`` is injectable."""

    def __init__(
        self,
        limit_s: float,
        *,
        started: float | None = None,
        clock: Callable[[], float] | None = None,
    ) -> None:
        self.clock: Callable[[], float] = clock if clock is not None else time.monotonic
        self.started = self.clock() if started is None else float(started)
        self.limit_s = float(limit_s)

    @classmethod
    def from_header(
        cls,
        raw: str | None,
        *,
        clock: Callable[[], float] | None = None,
        environ: Mapping[str, str] | None = None,
    ) -> WalkDeadline:
        return cls(parse_max_wait_s(raw, environ=environ), clock=clock)

    def remaining_s(self) -> float:
        return self.limit_s - (self.clock() - self.started)

    def expired(self) -> bool:
        return self.remaining_s() <= 0.0

    def hop_timeout_s(self, cap_s: float | None = None) -> float:
        """Seconds this hop may spend. Zero when the walk is already over."""
        rem = self.remaining_s()
        if rem < MIN_HOP_SEND_S:
            return 0.0
        cap = hop_timeout_cap_s() if cap_s is None else float(cap_s)
        return min(rem, cap)
