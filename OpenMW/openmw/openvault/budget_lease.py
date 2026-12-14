"""Per-test lease and budget against a dev OpenVault (OV-DEV-TEST-MODE).

Each test opens its own lease: a freshly issued ``ov_`` key (its own limiter
bucket and its own usage-ledger scope) with a call limit and a USD limit. Two
tests never share a key, a counter or a budget, so they can run in parallel.

Enforcement is in two places:

* **Before a call.** ``BudgetLease.post`` refuses the call that would exceed
  ``max_calls`` without sending it, and fails as soon as the cost stamps on the
  responses add up past ``max_usd``. A ``cost_unknown`` stamp fails at once:
  an unpriced spend is never counted as zero.
* **At close.** ``close`` reads the server's own ledger for this key
  (``GET /api/usage`` with the lease's bearer, which only ever sees its own
  rows), revokes the key, and fails if the ledger shows more calls or more USD
  than the budget. Calls made with the key by any other client are counted.

``BudgetExceededError`` subclasses ``AssertionError``, so a test that goes
over is reported as failed, not errored, when it raises inside the test body.

The admin token is read from the dev home's ``admin_token`` file
(:func:`dev_admin_headers`). It is never created here and never logged.
"""

from __future__ import annotations

import math
from collections.abc import Mapping
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Final, Protocol

from openmw.openvault.vault.admin_token import ADMIN_HEADER, ADMIN_TOKEN_FILENAME

COST_UNKNOWN: Final = "cost_unknown"
#: ``GET /api/usage`` returns at most this many rows. A larger budget could not
#: be checked against the ledger, so it is refused up front.
MAX_LEASE_CALLS: Final = 1000
CHAT_PATH: Final = "/v1/chat/completions"


class BudgetExceededError(AssertionError):
    """A test went over its call or spend budget."""


class _Response(Protocol):
    status_code: int
    text: str

    def json(self) -> Any: ...


class _Client(Protocol):
    """``httpx.Client`` or Starlette's ``TestClient``. Both fit."""

    def post(self, url: str, **kwargs: Any) -> Any: ...

    def get(self, url: str, **kwargs: Any) -> Any: ...

    def delete(self, url: str, **kwargs: Any) -> Any: ...


@dataclass(frozen=True)
class Budget:
    max_calls: int
    max_usd: float = 0.0

    def __post_init__(self) -> None:
        if not 0 < self.max_calls <= MAX_LEASE_CALLS:
            raise ValueError(f"max_calls must be 1..{MAX_LEASE_CALLS}")
        if not (math.isfinite(self.max_usd) and self.max_usd >= 0):
            raise ValueError("max_usd must be a finite number >= 0")


@dataclass(frozen=True)
class LeaseReport:
    """What the server ledger recorded for one lease."""

    key_id: str
    calls: int
    usd: float
    cost_unknown: int
    failed: int


def dev_admin_headers(home: Path) -> dict[str, str]:
    """Admin header from ``<home>/admin_token``. Raises if the file is missing."""
    path = Path(home) / ADMIN_TOKEN_FILENAME
    token = path.read_text(encoding="utf-8").strip()
    if not token:
        raise FileNotFoundError(f"{ADMIN_TOKEN_FILENAME} in the dev home is empty")
    return {ADMIN_HEADER: token}


def _stamped_cost(resp: _Response) -> float | str:
    """``est_cost_usd`` from a response body. Missing or unreadable is 0.0."""
    try:
        body = resp.json()
    except ValueError:
        return 0.0
    if not isinstance(body, dict):
        return 0.0
    value = body.get("est_cost_usd")
    if value == COST_UNKNOWN:
        return COST_UNKNOWN
    if isinstance(value, (int, float)) and not isinstance(value, bool):
        return float(value)
    return 0.0


class BudgetLease:
    """One test's own key, call counter and spend counter."""

    def __init__(
        self,
        client: _Client,
        budget: Budget,
        *,
        key_id: str,
        token: str,
        admin: Mapping[str, str],
    ) -> None:
        self._client = client
        self.budget = budget
        self.key_id = key_id
        self._token = token
        self._admin = dict(admin)
        self.calls = 0
        self.usd = 0.0
        self.closed = False

    @classmethod
    def open(
        cls,
        client: _Client,
        budget: Budget,
        *,
        admin: Mapping[str, str],
        label: str = "ov-test-lease",
        tier: str = "pro",
    ) -> BudgetLease:
        resp = client.post("/api/apikeys", json={"label": label, "tier": tier}, headers=admin)
        if resp.status_code != 200:
            raise RuntimeError(f"lease issue failed: HTTP {resp.status_code}")
        body = resp.json()
        return cls(
            client,
            budget,
            key_id=str(body["key"]["key_id"]),
            token=str(body["token"]),
            admin=admin,
        )

    @property
    def headers(self) -> dict[str, str]:
        return {"Authorization": f"Bearer {self._token}"}

    def post(self, path: str, body: Mapping[str, Any]) -> Any:
        """Send one call under this lease, or refuse it if the budget is spent."""
        if self.closed:
            raise RuntimeError("lease is closed")
        if self.calls >= self.budget.max_calls:
            raise BudgetExceededError(
                f"call budget is {self.budget.max_calls}; call {self.calls + 1} "
                "was refused before it was sent"
            )
        self.calls += 1
        resp = self._client.post(path, json=dict(body), headers=self.headers)
        cost = _stamped_cost(resp)
        if not isinstance(cost, float):
            raise BudgetExceededError(
                f"call {self.calls} spent an unpriced amount (cost_unknown); "
                "a test budget cannot count it as zero"
            )
        self.usd += cost
        if self.usd > self.budget.max_usd:
            raise BudgetExceededError(
                f"spend budget is ${self.budget.max_usd:.6f}; spent ${self.usd:.6f} "
                f"after {self.calls} calls"
            )
        return resp

    def chat(self, body: Mapping[str, Any]) -> Any:
        return self.post(CHAT_PATH, body)

    def report(self) -> LeaseReport:
        """This key's rows in the server ledger."""
        resp = self._client.get(
            "/api/usage", params={"limit": MAX_LEASE_CALLS}, headers=self.headers
        )
        if resp.status_code != 200:
            raise RuntimeError(f"lease ledger read failed: HTTP {resp.status_code}")
        body = resp.json()
        events = body.get("events") or []
        usd = 0.0
        unknown = 0
        for row in events:
            if row.get("cost_status") == COST_UNKNOWN:
                unknown += 1
                continue
            value = row.get("est_cost_usd")
            if isinstance(value, (int, float)) and not isinstance(value, bool):
                usd += float(value)
        summary = body.get("summary") or {}
        return LeaseReport(
            key_id=self.key_id,
            calls=int(summary.get("requests", len(events))),
            usd=usd,
            cost_unknown=unknown,
            failed=int(summary.get("failed_requests", 0)),
        )

    def close(self) -> LeaseReport:
        """Read the ledger, revoke the key, then fail if the ledger is over budget."""
        if self.closed:
            raise RuntimeError("lease is already closed")
        report = self.report()
        self.closed = True
        resp = self._client.delete(f"/api/apikeys/{self.key_id}", headers=self._admin)
        if resp.status_code != 200:
            raise RuntimeError(f"lease revoke failed: HTTP {resp.status_code}")
        if report.calls > self.budget.max_calls:
            raise BudgetExceededError(
                f"ledger shows {report.calls} calls on this lease; budget is "
                f"{self.budget.max_calls}"
            )
        if report.cost_unknown:
            raise BudgetExceededError(
                f"ledger shows {report.cost_unknown} unpriced (cost_unknown) calls"
            )
        if report.usd > self.budget.max_usd:
            raise BudgetExceededError(
                f"ledger shows ${report.usd:.6f} spent; budget is ${self.budget.max_usd:.6f}"
            )
        return report


__all__ = [
    "CHAT_PATH",
    "MAX_LEASE_CALLS",
    "Budget",
    "BudgetExceededError",
    "BudgetLease",
    "LeaseReport",
    "dev_admin_headers",
]
