"""OpenVault#201: egress gate per upstream key, caller in-flight cap, sticky auth_fail.

Every upstream here is ``httpx.MockTransport``. No live key, no network.
"""

from __future__ import annotations

import asyncio
import gc
import json
import time
from pathlib import Path
from typing import Any

import httpx
import pytest
from _mock_upstream import MockUpstream, patched_upstream
from conftest import issue_key
from cryptography.fernet import Fernet
from fastapi.testclient import TestClient

from openmw.openvault.app import create_app
from openmw.openvault.route import semaphore
from openmw.openvault.route.breaker import reset_all_circuit_breakers
from openmw.openvault.route.window_limiter import (
    AcquireResult,
    RateLimitWindow,
    SlidingWindowLimiter,
)
from openmw.openvault.vault import egress, proxy
from openmw.openvault.vault.chat_probe import (
    QUARANTINE_PROBE_BACKOFF_S,
    is_chat_unusable,
    probe_key_chat,
    probe_quarantined_chats,
    quarantine_gap_s,
    reset_quarantine_backoff,
)
from openmw.openvault.vault.crypto import Seal
from openmw.openvault.vault.fallback import FallbackManager, reset_key_spread
from openmw.openvault.vault.precheck import CHAT_REFUSAL_KEPT, precheck_one
from openmw.openvault.vault.proxy import chat_completions, prepare_chat_stream
from openmw.openvault.vault.ratelimit import TierLimits, TokenBudgetLimiter
from openmw.openvault.vault.route_policy import (
    PaceLimit,
    PacePolicy,
    RoutePolicyError,
    load_route_policy,
)
from openmw.openvault.vault.store import KeyVault

_BODY = {"model": "gpt-test", "messages": [{"role": "user", "content": "hi"}]}


@pytest.fixture(autouse=True)
def _clean_gates() -> None:
    egress.reset()
    reset_all_circuit_breakers()
    reset_key_spread()
    reset_quarantine_backoff()


@pytest.fixture()
def vault(tmp_path: Path) -> KeyVault:
    return KeyVault(db_path=tmp_path / "keys.db", seal=Seal(Fernet.generate_key()))


def _pool(vault: KeyVault, n: int) -> dict[str, str]:
    """``n`` healthy pooled keys. Returns secret -> key id for the mock."""
    secrets: dict[str, str] = {}
    for i in range(n):
        secret = f"sk-egress-test-{i:02d}-aaaaaaaa"
        rec = vault.create(
            label=f"hop-{i}",
            provider="openai",
            secret=secret,
            role="primary",
            base_url="https://example.invalid/v1",
            priority=1,
        )
        vault.set_precheck(rec.id, status="ok", latency_ms=1.0, error=None)
        secrets[secret] = rec.id
    return secrets


def _pace_on(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
    *,
    max_in_flight: int = 2,
    deadline_ms: int = 2000,
    providers: dict[str, Any] | None = None,
) -> None:
    policy = {
        # The mock hops are "openai"; free here so the spend caps stay out of it.
        "models": {"openai/*": {"free": True}},
        "pace": {
            "queue_deadline_ms": deadline_ms,
            "default": {"max_in_flight": max_in_flight, "source": "test fixture"},
            "providers": providers or {},
        },
    }
    path = tmp_path / "pace_policy.json"
    path.write_text(json.dumps(policy), encoding="utf-8")
    monkeypatch.setenv("OPENVAULT_ROUTE_POLICY", str(path))
    monkeypatch.setenv(egress.EGRESS_PACE_ENV, "1")


# --- pace block ----------------------------------------------------------------


def test_pace_block_layers_default_provider_and_key() -> None:
    pace = PacePolicy(
        default=PaceLimit(max_in_flight=2, source="gateway"),
        providers={"groq": PaceLimit(requests=30, window_ms=60_000, source="console")},
        keys={"k1": PaceLimit(max_in_flight=1, source="founder")},
    )
    assert pace.limit_for("groq", "k1") == PaceLimit(1, 30, 60_000, "founder")
    assert pace.limit_for("groq", "k2") == PaceLimit(2, 30, 60_000, "console")
    assert pace.limit_for("google", "k2") == PaceLimit(2, None, None, "gateway")


def test_shipped_pace_block_names_its_source() -> None:
    pace = load_route_policy().pace
    assert pace.default.max_in_flight is not None
    assert pace.default.source
    # No provider rate is shipped without a console or docs source.
    assert all(limit.source for limit in pace.providers.values())


@pytest.mark.parametrize(
    "entry",
    [
        {"max_in_flight": 2},
        {"requests": 10, "window_ms": 1000},
        {"requests": 10, "source": "x"},
        {"max_in_flight": 0, "source": "x"},
    ],
)
def test_pace_entry_without_source_or_pair_is_refused(
    entry: dict[str, Any], tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    path = tmp_path / "bad.json"
    path.write_text(json.dumps({"pace": {"providers": {"groq": entry}}}), encoding="utf-8")
    monkeypatch.setenv("OPENVAULT_ROUTE_POLICY", str(path))
    with pytest.raises(RoutePolicyError):
        load_route_policy()


# --- semaphore ----------------------------------------------------------------


def test_semaphore_skips_a_full_key_and_release_is_idempotent() -> None:
    first = semaphore.try_acquire("k", max_concurrency=1)
    assert first is not None
    assert semaphore.try_acquire("k", max_concurrency=1) is None
    first()
    first()
    assert semaphore.in_flight("k") == 0
    assert semaphore.try_acquire("k", max_concurrency=1) is not None


def test_async_acquire_waits_for_a_release_then_times_out() -> None:
    async def _run() -> None:
        held = semaphore.try_acquire("q", max_concurrency=1)
        assert held is not None
        asyncio.get_running_loop().call_later(0.05, held)
        got = await semaphore.acquire("q", max_concurrency=1, timeout_ms=1000)
        with pytest.raises(semaphore.SemaphoreTimeoutError):
            await semaphore.acquire("q", max_concurrency=1, timeout_ms=50)
        got()

    asyncio.run(_run())


# --- slice A ------------------------------------------------------------------


def test_flag_off_is_one_plain_walk(vault: KeyVault, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv(egress.EGRESS_PACE_ENV, raising=False)
    mock = MockUpstream(_pool(vault, 1), delay_s=0.05)
    fallback = FallbackManager(vault)

    async def _run() -> list[int]:
        with patched_upstream(mock):
            got = await asyncio.gather(
                *(chat_completions(vault, fallback, dict(_BODY)) for _ in range(5))
            )
        return [status for status, _ in got]

    assert asyncio.run(_run()) == [200] * 5
    # No gate: all five went to the one key at once, as before #201.
    assert max(mock.peak.values()) == 5


def test_cap_two_three_keys_twenty_requests(
    vault: KeyVault, monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    _pace_on(monkeypatch, tmp_path, max_in_flight=2, deadline_ms=5000)
    mock = MockUpstream(_pool(vault, 3), delay_s=0.05)
    fallback = FallbackManager(vault)

    async def _run() -> list[int]:
        with patched_upstream(mock):
            got = await asyncio.gather(
                *(chat_completions(vault, fallback, dict(_BODY)) for _ in range(20))
            )
        return [status for status, _ in got]

    statuses = asyncio.run(_run())
    assert statuses == [200] * 20
    assert set(mock.peak) == set(mock.sends) and len(mock.sends) == 3, "overflow reached every key"
    assert max(mock.peak.values()) <= 2
    assert all(semaphore.in_flight(k) == 0 for k in mock.sends)


def test_all_keys_full_is_429_all_hops_busy_inside_the_deadline(
    vault: KeyVault, monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    _pace_on(monkeypatch, tmp_path, max_in_flight=2, deadline_ms=200)
    mock = MockUpstream(_pool(vault, 3), delay_s=1.0)
    fallback = FallbackManager(vault)

    async def _one() -> tuple[int, Any, float]:
        from openmw.openvault.vault.usage_store import HopTrace

        trace = HopTrace()
        started = time.monotonic()
        status, payload = await chat_completions(vault, fallback, dict(_BODY), trace=trace)
        return status, (payload, trace), time.monotonic() - started

    async def _run() -> list[tuple[int, Any, float]]:
        with patched_upstream(mock):
            return list(await asyncio.gather(*(_one() for _ in range(20))))

    results = asyncio.run(_run())
    served = [r for r in results if r[0] == 200]
    busy = [r for r in results if r[0] == 429]
    assert len(served) == 6
    assert len(busy) == 14
    for _status, (payload, trace), elapsed in busy:
        assert payload["error"]["type"] == "openvault_all_hops_busy"
        assert trace.retry_after_s is not None and trace.retry_after_s >= 1
        assert elapsed < 0.2 + 0.5, "refused near the deadline, not after the upstream answered"
    assert max(mock.peak.values()) <= 2


def test_upstream_429_retry_after_holds_the_key(
    vault: KeyVault, monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    _pace_on(monkeypatch, tmp_path, max_in_flight=2)
    secrets = _pool(vault, 2)
    limited_key = next(iter(secrets.values()))

    def _script(key: str, nth: int) -> tuple[int, dict[str, str]] | None:
        if key == limited_key and nth == 0:
            return 429, {"Retry-After": "5"}
        return None

    mock = MockUpstream(secrets, delay_s=0.0, script=_script)
    fallback = FallbackManager(vault)
    # The walk order is not fixed; pin the 429 key first by sending until it
    # has answered once.

    async def _run() -> None:
        with patched_upstream(mock):
            for _ in range(6):
                status, _payload = await chat_completions(vault, fallback, dict(_BODY))
                assert status == 200
                if mock.sends.get(limited_key):
                    break
            assert len(mock.sends[limited_key]) == 1
            hold = semaphore.rate_limited_for_s(limited_key)
            assert 4.0 < hold <= 5.0
            gate = egress.EgressGate(PacePolicy())
            assert gate.may_send("openai", limited_key) is False
            for _ in range(5):
                status, _payload = await chat_completions(vault, fallback, dict(_BODY))
                assert status == 200
        # Held: no second send on the 429 key inside its 5 s.
        assert len(mock.sends[limited_key]) == 1

    asyncio.run(_run())


def test_hold_expires_and_the_key_is_handed_out_again() -> None:
    semaphore.set_rate_limited_until("h", time.time() + 0.05)
    assert semaphore.try_acquire("h", max_concurrency=1) is None
    time.sleep(0.06)
    release = semaphore.try_acquire("h", max_concurrency=1)
    assert release is not None
    release()


def test_window_pacing_skips_a_key_past_its_requests_per_window() -> None:
    pace = PacePolicy(providers={"openai": PaceLimit(requests=2, window_ms=60_000, source="test")})
    gate = egress.EgressGate(pace)
    assert gate.may_send("openai", "w") is True
    assert gate.may_send("openai", "w") is True
    assert gate.may_send("openai", "w") is False
    assert gate.busy_skips == 1


def test_stream_disconnect_frees_the_slot(
    vault: KeyVault, monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    _pace_on(monkeypatch, tmp_path, max_in_flight=1, deadline_ms=0)
    secrets = _pool(vault, 1)
    key = next(iter(secrets.values()))
    mock = MockUpstream(secrets, chunk_delay_s=0.01)
    fallback = FallbackManager(vault)

    async def _run() -> None:
        with patched_upstream(mock):
            status, stream = await prepare_chat_stream(vault, fallback, dict(_BODY))
            assert status == 200 and not isinstance(stream, dict)
            first = await stream.__anext__()
            assert first
            assert semaphore.in_flight(key) == 1
            # Full: a second caller is refused, not queued past the deadline.
            busy_status, busy = await chat_completions(vault, fallback, dict(_BODY))
            assert busy_status == 429
            assert isinstance(busy, dict)
            assert busy["error"]["type"] == "openvault_all_hops_busy"
            # Client goes away mid-stream.
            await stream.aclose()  # type: ignore[attr-defined]
            assert semaphore.in_flight(key) == 0
            assert mock.in_flight[key] == 0, "upstream body closed too"
            # The next request gets the key.
            again, _payload = await chat_completions(vault, fallback, dict(_BODY))
            assert again == 200

    asyncio.run(_run())


def test_stream_cancelled_mid_read_frees_the_slot(
    vault: KeyVault, monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    _pace_on(monkeypatch, tmp_path, max_in_flight=1, deadline_ms=0)
    secrets = _pool(vault, 1)
    key = next(iter(secrets.values()))
    mock = MockUpstream(secrets, chunk_delay_s=0.5)
    fallback = FallbackManager(vault)

    async def _run() -> None:
        with patched_upstream(mock):
            _status, stream = await prepare_chat_stream(vault, fallback, dict(_BODY))
            assert not isinstance(stream, dict)

            async def _drain() -> None:
                async for _chunk in stream:
                    pass

            task = asyncio.create_task(_drain())
            await asyncio.sleep(0.05)
            task.cancel()
            with pytest.raises(asyncio.CancelledError):
                await task
            assert semaphore.in_flight(key) == 0

    asyncio.run(_run())


def test_unread_stream_frees_the_slot_when_dropped(
    vault: KeyVault, monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    _pace_on(monkeypatch, tmp_path, max_in_flight=1, deadline_ms=0)
    secrets = _pool(vault, 1)
    key = next(iter(secrets.values()))
    mock = MockUpstream(secrets)
    fallback = FallbackManager(vault)

    async def _run() -> None:
        with patched_upstream(mock):
            _status, stream = await prepare_chat_stream(vault, fallback, dict(_BODY))
            assert semaphore.in_flight(key) == 1
            del stream
            gc.collect()
            assert semaphore.in_flight(key) == 0

    asyncio.run(_run())


# --- slice B ------------------------------------------------------------------


def test_limiter_in_flight_cap_is_per_caller() -> None:
    limiter = TokenBudgetLimiter(
        {"t": TierLimits("t", requests_per_min=600, tokens_per_min=600_000, max_in_flight=2)},
        default_tier="t",
    )
    a1 = limiter.try_enter("a", tier="t")
    a2 = limiter.try_enter("a", tier="t")
    assert a1 is not None and a2 is not None
    assert limiter.try_enter("a", tier="t") is None
    b1 = limiter.try_enter("b", tier="t")
    assert b1 is not None
    a1()
    a1()
    assert limiter.in_flight("a", tier="t") == 1
    assert limiter.try_enter("a", tier="t") is not None


def _app(vault: KeyVault, tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Any:
    monkeypatch.setenv("OPENVAULT_HOME", str(tmp_path / "home"))
    return create_app(
        vault=vault,
        mock_health=True,
        enable_precheck_loop=False,
        cortex_url="http://127.0.0.1:9",
    )


def test_caller_at_max_in_flight_gets_429_others_served(
    vault: KeyVault, monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    _pace_on(monkeypatch, tmp_path, max_in_flight=10, deadline_ms=2000)
    mock = MockUpstream(_pool(vault, 2), delay_s=0.3)
    app = _app(vault, tmp_path, monkeypatch)
    admin = TestClient(app, client=("127.0.0.1", 5555))
    _a, heavy = issue_key(admin, label="heavy", tier="free")
    _b, light = issue_key(admin, label="light", tier="free")

    async def _run() -> tuple[list[httpx.Response], httpx.Response]:
        with patched_upstream(mock) as real_client:
            transport = httpx.ASGITransport(app=app)
            async with real_client(transport=transport, base_url="http://127.0.0.1") as http:
                heavy_calls = [
                    http.post("/v1/chat/completions", json=_BODY, headers=heavy) for _ in range(3)
                ]

                async def _light_after() -> httpx.Response:
                    await asyncio.sleep(0.1)
                    return await http.post("/v1/chat/completions", json=_BODY, headers=light)

                *heavy_out, light_out = await asyncio.gather(*heavy_calls, _light_after())
                return list(heavy_out), light_out

    heavy_out, light_out = asyncio.run(_run())
    codes = sorted(r.status_code for r in heavy_out)
    # free tier max_in_flight is 2: the third concurrent call is refused.
    assert codes == [200, 200, 429]
    refused = next(r for r in heavy_out if r.status_code == 429)
    assert refused.json()["error"]["limited_by"] == "in_flight"
    assert refused.headers.get("Retry-After")
    assert light_out.status_code == 200, "another caller is still served"


def test_stream_releases_the_caller_slot_at_end(
    vault: KeyVault, monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    _pace_on(monkeypatch, tmp_path, max_in_flight=4)
    mock = MockUpstream(_pool(vault, 1))
    limiter = TokenBudgetLimiter()
    monkeypatch.setenv("OPENVAULT_HOME", str(tmp_path / "home"))
    app = create_app(
        vault=vault,
        mock_health=True,
        enable_precheck_loop=False,
        cortex_url="http://127.0.0.1:9",
        rate_limiter=limiter,
    )
    client = TestClient(app, client=("127.0.0.1", 5555))
    ident, headers = issue_key(client, label="streamer", tier="free")
    with patched_upstream(mock):
        for _ in range(3):
            with client.stream(
                "POST", "/v1/chat/completions", json={**_BODY, "stream": True}, headers=headers
            ) as resp:
                assert resp.status_code == 200
                next(resp.iter_bytes())
            # Left after one chunk: the slot is back before the next call.
            assert limiter.in_flight(ident, tier="free") == 0


# --- slice C ------------------------------------------------------------------


def _refused_key(vault: KeyVault, provider: str = "openrouter") -> str:
    rec = vault.create(
        label="refused",
        provider=provider,
        secret="sk-or-refused-test-aaaaaaaa",
        role="primary",
        priority=1,
    )
    vault.set_precheck(rec.id, status="ok", latency_ms=1.0, error=None)
    return rec.id


def test_chat_403_then_precheck_200_stays_auth_fail(
    vault: KeyVault, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.delenv(egress.EGRESS_PACE_ENV, raising=False)
    key_id = _refused_key(vault)
    fallback = FallbackManager(vault)

    async def _handler(request: httpx.Request) -> httpx.Response:
        if request.url.path.endswith("/chat/completions"):
            return httpx.Response(403, json={"error": {"message": "Forbidden"}})
        # /api/v1/key and /models answer 200 on a chat-refused key.
        return httpx.Response(200, json={"data": {"limit_remaining": 1.0, "is_free_tier": True}})

    mock = MockUpstream({})
    mock.handler = _handler  # type: ignore[method-assign]

    async def _run() -> None:
        with patched_upstream(mock):
            status, _payload = await chat_completions(
                vault, fallback, {"model": "auto", "messages": [{"role": "user", "content": "x"}]}
            )
            assert status >= 400
            rec = vault.get(key_id)
            assert rec is not None and rec.precheck_status == "auth_fail"
            assert is_chat_unusable(vault.db_path, key_id)
            result = await precheck_one(vault, key_id)
            assert result.status == "auth_fail"
            assert result.error == CHAT_REFUSAL_KEPT

    asyncio.run(_run())
    rec = vault.get(key_id)
    assert rec is not None and rec.precheck_status == "auth_fail"
    assert "sk-or-refused" not in (rec.last_error or "")


def test_chat_probe_2xx_clears_the_quarantine(vault: KeyVault) -> None:
    key_id = _refused_key(vault)
    vault.set_precheck(key_id, status="auth_fail", latency_ms=None, error="HTTP 403")
    from openmw.openvault.vault.chat_probe import mark_chat_refused

    mark_chat_refused(vault.db_path, key_id, error_text="HTTP 403")
    fallback = FallbackManager(vault)

    async def _ok(request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, json={"choices": [{"message": {"content": "OK"}}]})

    async def _run() -> None:
        async with httpx.AsyncClient(transport=httpx.MockTransport(_ok)) as http:
            result = await probe_key_chat(vault, fallback, key_id, client=http)
        assert result.http_status == 200

    asyncio.run(_run())
    rec = vault.get(key_id)
    assert rec is not None and rec.precheck_status == "ok"
    assert not is_chat_unusable(vault.db_path, key_id)


def test_models_precheck_still_clears_its_own_auth_fail(vault: KeyVault) -> None:
    """Only a chat refusal is sticky. A models-list 401 is cleared by a models 200."""
    rec = vault.create(
        label="models-only",
        provider="openai",
        secret="sk-models-only-aaaaaaaa",
        role="primary",
        base_url="https://example.invalid/v1",
    )
    vault.set_precheck(rec.id, status="auth_fail", latency_ms=None, error="HTTP 401")

    async def _ok(request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, json={"data": []})

    mock = MockUpstream({})
    mock.handler = _ok  # type: ignore[method-assign]

    async def _run() -> None:
        with patched_upstream(mock):
            result = await precheck_one(vault, rec.id)
        assert result.status == "ok"

    asyncio.run(_run())


def test_quarantine_probe_backs_off_15m_1h_6h(vault: KeyVault) -> None:
    assert QUARANTINE_PROBE_BACKOFF_S == (900.0, 3600.0, 21600.0)
    key_id = _refused_key(vault, provider="groq")
    vault.set_precheck(key_id, status="auth_fail", latency_ms=None, error="HTTP 403")
    from openmw.openvault.vault.chat_probe import mark_chat_refused

    mark_chat_refused(vault.db_path, key_id, error_text="HTTP 403")
    fallback = FallbackManager(vault)
    calls: list[float] = []

    async def _still_403(request: httpx.Request) -> httpx.Response:
        calls.append(time.time())
        return httpx.Response(403, json={"error": {"message": "Forbidden"}})

    start = time.time()

    async def _at(offset: float) -> int:
        async with httpx.AsyncClient(transport=httpx.MockTransport(_still_403)) as http:
            done = await probe_quarantined_chats(vault, fallback, client=http, now=start + offset)
        return len(done)

    async def _run() -> None:
        assert await _at(60) == 0, "not before 15 min"
        assert await _at(901) == 1
        assert quarantine_gap_s(key_id) == 3600.0
        assert await _at(901 + 1800) == 0, "next step is 1 h"
        assert await _at(901 + 3601) == 1
        assert quarantine_gap_s(key_id) == 21600.0

    asyncio.run(_run())
    assert len(calls) == 2
    rec = vault.get(key_id)
    assert rec is not None and rec.precheck_status == "auth_fail"


# --- pace by arrival (OpenVault#201 follow-up) ----------------------------------

_ARRIVAL_REQUESTS = 2
_ARRIVAL_WINDOW_MS = 300
_ADMIT_TO_SEND_S = 0.15
_SEND_TO_ARRIVAL_S = 0.02


class _LateArrival(MockUpstream):
    """The first send reaches the upstream ``late_s`` after it left the gateway."""

    def __init__(self, secrets: dict[str, str], late_s: float) -> None:
        super().__init__(secrets, delay_s=0.0)
        self.late_s = late_s
        self.delayed = 0

    async def handler(self, request: httpx.Request) -> httpx.Response:
        if not self.delayed:
            self.delayed += 1
            await asyncio.sleep(self.late_s)
        return await super().handler(request)


def _three_paced_sends(
    vault: KeyVault,
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
    mock: MockUpstream,
    secrets: dict[str, str],
    *,
    stream: bool,
) -> str:
    """Three sequential requests on one key paced at 2 per 300 ms. Returns the key."""
    _pace_on(
        monkeypatch,
        tmp_path,
        max_in_flight=4,
        deadline_ms=3000,
        providers={
            "openai": {
                "requests": _ARRIVAL_REQUESTS,
                "window_ms": _ARRIVAL_WINDOW_MS,
                "source": "test fixture",
            }
        },
    )
    key = next(iter(secrets.values()))
    fallback = FallbackManager(vault)

    async def _one() -> int:
        if not stream:
            status, _payload = await chat_completions(vault, fallback, dict(_BODY))
            return status
        status, body = await prepare_chat_stream(vault, fallback, dict(_BODY))
        if not isinstance(body, dict):
            async for _chunk in body:
                pass
        return status

    async def _run() -> list[int]:
        with patched_upstream(mock):
            return [await _one() for _ in range(3)]

    assert asyncio.run(_run()) == [200, 200, 200]
    assert len(mock.sends[key]) == 3
    assert semaphore.in_flight(key) == 0
    return key


@pytest.mark.parametrize("stream", [False, True], ids=["json", "stream"])
def test_window_holds_for_upstream_arrival_after_a_slow_admit_to_send_gap(
    stream: bool, vault: KeyVault, monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """A provider counts sends when they arrive, not when the gate admitted them.

    The first send is held up for 150 ms between the gate's admit and the
    hand-off to the transport (a slow sync step on the event loop, like a busy
    spend-ledger write on a loaded runner). Two more requests follow. If the
    window is stamped at admit, the third is let through 300 ms after the first
    admit but only 150 ms after the first arrival: three arrivals inside one
    300 ms window against a pace of two.
    """
    real_remember = proxy._remember_key_use
    slowed: list[bool] = []

    def _slow_first(cand: proxy.ProxyCandidate) -> None:
        if not slowed:
            slowed.append(True)
            time.sleep(_ADMIT_TO_SEND_S)
        real_remember(cand)

    monkeypatch.setattr(proxy, "_remember_key_use", _slow_first)
    secrets = _pool(vault, 1)
    mock = MockUpstream(secrets, delay_s=0.0)
    key = _three_paced_sends(vault, monkeypatch, tmp_path, mock, secrets, stream=stream)
    assert slowed, "the admit-to-send gap was injected"
    assert mock.max_in_window(key, _ARRIVAL_WINDOW_MS / 1000.0) <= _ARRIVAL_REQUESTS


@pytest.mark.parametrize("stream", [False, True], ids=["json", "stream"])
def test_window_holds_when_a_send_arrives_late_inside_the_guard(
    stream: bool, vault: KeyVault, monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """The first send reaches the upstream 20 ms after hand-off; the next is prompt.

    Arrival jitter under :data:`egress.ARRIVAL_GUARD_MS` cannot squeeze a third
    arrival into one window.
    """
    secrets = _pool(vault, 1)
    mock = _LateArrival(secrets, _SEND_TO_ARRIVAL_S)
    key = _three_paced_sends(vault, monkeypatch, tmp_path, mock, secrets, stream=stream)
    assert mock.delayed == 1
    assert mock.max_in_window(key, _ARRIVAL_WINDOW_MS / 1000.0) <= _ARRIVAL_REQUESTS
    assert _SEND_TO_ARRIVAL_S * 1000 < egress.ARRIVAL_GUARD_MS


def test_admitted_send_holds_its_place_until_it_is_stamped_or_dropped() -> None:
    pace = PacePolicy(providers={"openai": PaceLimit(requests=1, window_ms=60_000, source="test")})
    first = egress.EgressGate(pace)
    second = egress.EgressGate(pace)
    assert first.may_send("openai", "r") is True
    # Admitted, not sent yet: the place is taken.
    assert second.may_send("openai", "r") is False
    first.release_held()
    # Never reached the transport: the place goes back.
    assert second.may_send("openai", "r") is True
    second.sending("r")
    second.sending("r")  # one admit stamps once
    second.release_held()
    # Stamped: it counts for the whole window.
    assert first.may_send("openai", "r") is False
    # A key this gate never admitted is not stamped.
    other = egress.EgressGate(pace)
    other.sending("never-admitted")
    assert other.may_send("openai", "never-admitted") is True


def test_hand_off_drops_a_reservation_that_was_never_sent() -> None:
    pace = PacePolicy(providers={"openai": PaceLimit(requests=1, window_ms=60_000, source="test")})
    gate = egress.EgressGate(pace)
    assert gate.may_send("openai", "h") is True
    gate.hand_off()()
    assert egress.EgressGate(pace).may_send("openai", "h") is True


def test_window_limiter_counts_pending_and_stamps_on_record() -> None:
    clock = [1000.0]
    limiter = SlidingWindowLimiter(now=lambda: clock[0])
    window = RateLimitWindow(requests=2, window_ms=100)
    assert limiter.try_acquire("k", window, record=False).allowed
    # Only pending places left: retry after a whole window.
    refused = limiter.try_acquire("k", window, pending=2, record=False)
    assert refused == AcquireResult(allowed=False, retry_after_ms=100)
    clock[0] = 1010.0
    limiter.record("k")
    clock[0] = 1050.4
    refused = limiter.try_acquire("k", window, pending=1, record=False)
    # Rounded up, so a waiter never wakes before the place is free.
    assert refused == AcquireResult(allowed=False, retry_after_ms=60)
    clock[0] = 1110.1
    assert limiter.try_acquire("k", window, pending=1, record=False).allowed


def test_flag_off_ignores_the_pace_window(
    vault: KeyVault, monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    _pace_on(
        monkeypatch,
        tmp_path,
        providers={"openai": {"requests": 1, "window_ms": 60_000, "source": "test fixture"}},
    )
    monkeypatch.delenv(egress.EGRESS_PACE_ENV, raising=False)
    secrets = _pool(vault, 1)
    key = next(iter(secrets.values()))
    mock = MockUpstream(secrets, delay_s=0.0)
    fallback = FallbackManager(vault)

    async def _run() -> list[int]:
        with patched_upstream(mock):
            return [(await chat_completions(vault, fallback, dict(_BODY)))[0] for _ in range(3)]

    # Flag off: no gate, so a pace of one per minute does not hold back three sends.
    assert asyncio.run(_run()) == [200, 200, 200]
    assert len(mock.sends[key]) == 3
    assert egress._pending == {}
