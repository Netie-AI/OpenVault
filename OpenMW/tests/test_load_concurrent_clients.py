"""OV-LOAD-20 (OpenVault#201 slice D): 20 issued keys, concurrent, through the real app.

Each of 20 clients holds its own ``ov_`` key (free tier) and sends requests
at the same time as the other 19. The upstream is a mock that records
in-flight count and send times per vault key. No network, no live key.

Reported (structlog ``ov_load_20_report``, and as junit properties):
served / 429 / 5xx counts, max in-flight per key, most sends per key in any
trailing pace window, and gateway overhead p50/p95 (client latency minus the
mock's fixed service time; queue wait for a busy key is included).
"""

from __future__ import annotations

import asyncio
import json
import statistics
import time
from collections.abc import Callable
from pathlib import Path
from typing import Any

import httpx
import pytest
import structlog
from _mock_upstream import MockUpstream, patched_upstream
from conftest import issue_key
from cryptography.fernet import Fernet
from fastapi.testclient import TestClient

from openmw.openvault.app import create_app
from openmw.openvault.route import semaphore
from openmw.openvault.route.breaker import reset_all_circuit_breakers
from openmw.openvault.vault import egress
from openmw.openvault.vault.crypto import Seal
from openmw.openvault.vault.fallback import reset_key_spread
from openmw.openvault.vault.store import KeyVault

log = structlog.get_logger()

CLIENTS = 20
REQUESTS_PER_CLIENT = 3
POOL_KEYS = 4
KEY_MAX_IN_FLIGHT = 2
PACE_REQUESTS = 6
PACE_WINDOW_MS = 1000
UPSTREAM_S = 0.05
_BODY = {"model": "gpt-test", "messages": [{"role": "user", "content": "load"}], "max_tokens": 64}


def _pct(values: list[float], q: float) -> float:
    if not values:
        return 0.0
    ordered = sorted(values)
    idx = min(len(ordered) - 1, max(0, round(q * (len(ordered) - 1))))
    return ordered[idx]


@pytest.fixture(autouse=True)
def _clean_gates() -> None:
    egress.reset()
    reset_all_circuit_breakers()
    reset_key_spread()


def test_twenty_clients_never_overrun_an_upstream_key(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    record_property: Callable[[str, object], None],
) -> None:
    vault = KeyVault(db_path=tmp_path / "keys.db", seal=Seal(Fernet.generate_key()))
    secrets: dict[str, str] = {}
    for i in range(POOL_KEYS):
        secret = f"sk-load20-{i:02d}-aaaaaaaa"
        rec = vault.create(
            label=f"load-hop-{i}",
            provider="openai",
            secret=secret,
            role="primary",
            base_url="https://example.invalid/v1",
            priority=1,
        )
        vault.set_precheck(rec.id, status="ok", latency_ms=1.0, error=None)
        secrets[secret] = rec.id

    policy = {
        "models": {"openai/*": {"free": True}},
        "pace": {
            "queue_deadline_ms": 3000,
            "default": {"max_in_flight": KEY_MAX_IN_FLIGHT, "source": "load test fixture"},
            "providers": {
                "openai": {
                    "requests": PACE_REQUESTS,
                    "window_ms": PACE_WINDOW_MS,
                    "source": "load test fixture",
                }
            },
        },
    }
    policy_path = tmp_path / "load_policy.json"
    policy_path.write_text(json.dumps(policy), encoding="utf-8")
    monkeypatch.setenv("OPENVAULT_ROUTE_POLICY", str(policy_path))
    monkeypatch.setenv(egress.EGRESS_PACE_ENV, "1")
    monkeypatch.setenv("OPENVAULT_HOME", str(tmp_path / "home"))

    app = create_app(
        vault=vault,
        mock_health=True,
        enable_precheck_loop=False,
        cortex_url="http://127.0.0.1:9",
    )
    admin = TestClient(app, client=("127.0.0.1", 5555))
    callers = [issue_key(admin, label=f"load-client-{i}", tier="free")[1] for i in range(CLIENTS)]

    mock = MockUpstream(secrets, delay_s=UPSTREAM_S)
    results: list[tuple[int, float, dict[str, Any]]] = []

    async def _client(http: httpx.AsyncClient, headers: dict[str, str]) -> None:
        for _ in range(REQUESTS_PER_CLIENT):
            started = time.perf_counter()
            resp = await http.post("/v1/chat/completions", json=_BODY, headers=headers)
            elapsed = time.perf_counter() - started
            results.append((resp.status_code, elapsed, dict(resp.headers)))

    async def _run() -> float:
        with patched_upstream(mock) as real_client:
            transport = httpx.ASGITransport(app=app)
            async with real_client(
                transport=transport, base_url="http://127.0.0.1", timeout=30.0
            ) as http:
                began = time.perf_counter()
                await asyncio.gather(*(_client(http, h) for h in callers))
                return time.perf_counter() - began

    wall_s = asyncio.run(_run())

    served = [r for r in results if r[0] == 200]
    limited = [r for r in results if r[0] == 429]
    errors = [r for r in results if r[0] >= 500]
    overhead_ms = [max(0.0, (elapsed - UPSTREAM_S) * 1000.0) for _c, elapsed, _h in served]
    peak = {k[:8]: mock.peak.get(k, 0) for k in secrets.values()}
    per_window = {k[:8]: mock.max_in_window(k, PACE_WINDOW_MS / 1000.0) for k in secrets.values()}
    report = {
        "clients": CLIENTS,
        "requests": len(results),
        "served": len(served),
        "http_429": len(limited),
        "http_5xx": len(errors),
        "max_in_flight_per_key": peak,
        "max_sends_per_window_per_key": per_window,
        "pace_window_ms": PACE_WINDOW_MS,
        "overhead_ms_p50": round(_pct(overhead_ms, 0.50), 1),
        "overhead_ms_p95": round(_pct(overhead_ms, 0.95), 1),
        "overhead_ms_mean": round(statistics.fmean(overhead_ms), 1) if overhead_ms else 0.0,
        "wall_s": round(wall_s, 2),
    }
    log.info("ov_load_20_report", **report)
    for name, value in report.items():
        record_property(name, value)

    assert len(results) == CLIENTS * REQUESTS_PER_CLIENT
    assert mock.unknown == 0
    assert not errors, f"5xx under load: {report}"
    assert len(served) + len(limited) == len(results)
    # The core of #201: no upstream key ever sees more than its cap at once,
    # nor more than its pace inside any trailing window.
    assert max(peak.values()) <= KEY_MAX_IN_FLIGHT, report
    assert max(per_window.values()) <= PACE_REQUESTS, report
    # Every 429 is a typed, retryable refusal with Retry-After.
    for _code, _elapsed, headers in limited:
        assert "retry-after" in {h.lower() for h in headers}
    # Fair share: every client got at least one answer.
    assert len(served) >= CLIENTS
    # Nothing left holding a slot when the run is over.
    assert all(semaphore.in_flight(k) == 0 for k in secrets.values())
    assert all(v == 0 for v in mock.in_flight.values())
