"""OpenVault's own overhead on a served request, cache off vs on.

Shared by the gate (``test_ov_dev_overhead.py``) and the measurement script
(``scripts/ov_overhead_bench.py``), so the PR numbers and the gate come from
one implementation.

What is measured: wall time of ``POST /v1/chat/completions`` driven in-process
through ``httpx.ASGITransport`` against a ``MockTransport`` upstream that
answers instantly. That is OpenVault's own work on one request (HTTP guard,
issued-key auth, policy, spend guard, limiter, proxy walk, usage and hop
ledgers), with no network and no model time in it. One issued key, 20 warm-up
calls, then ``calls`` measured calls.
"""

from __future__ import annotations

import asyncio
import os
import shutil
import statistics
import time
from collections.abc import Iterator
from contextlib import contextmanager
from pathlib import Path
from typing import Any

import httpx
from ov_dev_support import CHAT, free_openai_policy, mocked_upstream

from openmw.openvault.app import create_app
from openmw.openvault.vault.admin_token import admin_headers
from openmw.openvault.vault.crypto import Seal
from openmw.openvault.vault.lookup_cache import CachingApiKeyStore
from openmw.openvault.vault.ratelimit import DEFAULT_TIERS, TierLimits, TokenBudgetLimiter
from openmw.openvault.vault.store import KeyVault

MIN_CALLS = 200
WARMUP_CALLS = 20
#: Bound before ``mocked_upstream`` patches ``httpx.AsyncClient`` (one module
#: object, shared with the proxy). The bench's own client must stay real.
_AsyncClient = httpx.AsyncClient
_ENV_NAMES = (
    "OPENVAULT_HOME",
    "OPENVAULT_ROUTE_POLICY",
    "OPENVAULT_LOOKUP_CACHE",
    "OPENVAULT_DEV_MODE",
    "OPENVAULT_REQUIRE_API_KEY",
    "OPENVAULT_LOCAL_BASE_URL",
    "OV_SEAT_PLANE",
    "OV_ASK_BUDGET",
)


@contextmanager
def _scoped_env(values: dict[str, str]) -> Iterator[None]:
    saved = {name: os.environ.get(name) for name in _ENV_NAMES}
    for name in _ENV_NAMES:
        os.environ.pop(name, None)
    os.environ.update(values)
    try:
        yield
    finally:
        for name, value in saved.items():
            if value is None:
                os.environ.pop(name, None)
            else:
                os.environ[name] = value


def percentile(sorted_ms: list[float], pct: float) -> float:
    """Nearest-rank percentile of an ascending list."""
    index = min(len(sorted_ms) - 1, max(0, round(pct / 100.0 * len(sorted_ms)) - 1))
    return sorted_ms[index]


def default_base_dir(fallback: Path) -> Path:
    """tmpfs when writable (measures code, not fsync), else ``fallback``."""
    shm = Path("/dev/shm")
    if shm.is_dir() and os.access(shm, os.W_OK):
        return shm
    return fallback


def measure(root: Path, *, cache_on: bool, calls: int) -> dict[str, Any]:
    """One run in a fresh throwaway vault under ``root``."""
    if calls < MIN_CALLS:
        raise ValueError(f"at least {MIN_CALLS} calls")
    root.mkdir(parents=True)
    env = {
        "OPENVAULT_HOME": str(root / "home"),
        "OPENVAULT_ROUTE_POLICY": str(free_openai_policy(root)),
    }
    if cache_on:
        env["OPENVAULT_LOOKUP_CACHE"] = "1"
    with _scoped_env(env):
        return _measure_in_env(root, cache_on=cache_on, calls=calls)


def _measure_in_env(root: Path, *, cache_on: bool, calls: int) -> dict[str, Any]:
    vault = KeyVault(db_path=root / "home" / "keys.db", seal=Seal(key_path=root / "master.key"))
    rec = vault.create(
        label="bench-upstream",
        provider="openai",
        secret="sk-test-bench-000000",
        role="primary",
        priority=0,
        base_url="https://upstream.test/v1",
    )
    vault.set_precheck(rec.id, status="ok", latency_ms=1.0, error=None)
    # The limiter is not what is measured: high limits so no call is a 429.
    limiter = TokenBudgetLimiter(tiers={k: TierLimits(k, 1e9, 1e12) for k in DEFAULT_TIERS})
    app = create_app(
        vault=vault,
        rate_limiter=limiter,
        mock_health=True,
        enable_precheck_loop=False,
        cortex_url="http://127.0.0.1:9",
    )
    store = app.state.api_keys
    if isinstance(store, CachingApiKeyStore) is not cache_on:
        raise AssertionError("lookup cache flag did not reach create_app")

    async def _run() -> list[float]:
        transport = httpx.ASGITransport(app=app, client=("127.0.0.1", 5555))
        async with _AsyncClient(transport=transport, base_url="http://127.0.0.1:5000") as c:
            issued = await c.post(
                "/api/apikeys", json={"label": "bench", "tier": "pro"}, headers=admin_headers()
            )
            if issued.status_code != 200:
                raise AssertionError(issued.text)
            headers = {"Authorization": f"Bearer {issued.json()['token']}"}
            for _ in range(WARMUP_CALLS):
                warm = await c.post("/v1/chat/completions", json=CHAT, headers=headers)
                if warm.status_code != 200:
                    raise AssertionError(warm.text)
            timings: list[float] = []
            for _ in range(calls):
                started = time.perf_counter()
                resp = await c.post("/v1/chat/completions", json=CHAT, headers=headers)
                timings.append((time.perf_counter() - started) * 1000.0)
                if resp.status_code != 200:
                    raise AssertionError(resp.text)
            return timings

    with mocked_upstream() as seen:
        timings = asyncio.run(_run())
    if len(seen) != WARMUP_CALLS + calls:
        raise AssertionError("not every call reached the mocked upstream")
    timings.sort()
    result: dict[str, Any] = {
        "cache": cache_on,
        "calls": calls,
        "p50_ms": round(percentile(timings, 50), 2),
        "p95_ms": round(percentile(timings, 95), 2),
        "mean_ms": round(statistics.fmean(timings), 2),
        "max_ms": round(timings[-1], 2),
    }
    if isinstance(store, CachingApiKeyStore):
        result["token_store_reads"] = store.misses
        result["token_cache_hits"] = store.hits
    return result


def run_pair(base: Path, *, calls: int) -> dict[str, Any]:
    """Cache off, then cache on, each in its own vault under ``base``."""
    stamp = base / f"ov-overhead-{os.getpid()}-{time.time_ns()}"
    try:
        off = measure(stamp / "off", cache_on=False, calls=calls)
        on = measure(stamp / "on", cache_on=True, calls=calls)
    finally:
        shutil.rmtree(stamp, ignore_errors=True)
    return {"storage": str(base), "cache_off": off, "cache_on": on}
