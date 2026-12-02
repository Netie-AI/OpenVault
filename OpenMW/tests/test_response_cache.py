"""Exact-match response cache: temperature 0, isolated by issued key id.

No network. Upstream httpx is mocked. The cache is in-process and must not
write a response body into keys.db, a log line, or another tenant's slot.
"""

from __future__ import annotations

import asyncio
import json
from collections.abc import AsyncIterator, Iterator
from pathlib import Path
from typing import Any, ClassVar
from unittest.mock import AsyncMock, MagicMock, patch

import pytest
from conftest import issue_key
from cryptography.fernet import Fernet
from fastapi.testclient import TestClient
from structlog.testing import capture_logs

from openmw.openvault.app import create_app
from openmw.openvault.route.breaker import reset_all_circuit_breakers
from openmw.openvault.vault.crypto import Seal
from openmw.openvault.vault.fallback import FallbackManager
from openmw.openvault.vault.proxy import chat_completions, prepare_chat_stream
from openmw.openvault.vault.response_cache import (
    RESPONSE_CACHE_MAX_ENTRIES,
    ResponseCache,
    cacheable_request,
    canonical_body_hash,
    get_response_cache,
    make_cached_response,
    reset_response_cache,
    temperature_is_exact_zero,
)
from openmw.openvault.vault.route_policy import (
    BudgetBlock,
    SpendGuard,
    load_route_policy,
    reset_pending,
)
from openmw.openvault.vault.store import KeyVault
from openmw.openvault.vault.usage_store import HopTrace, UsageStore

_SECRET = "sk-cache-secret-9f3c"
_PROMPT = "PROMPT_MARKER_9f3c"
_REPLY = "REPLY_MARKER_9f3c"
_MODEL = "gpt-4o-mini"


@pytest.fixture(autouse=True)
def _isolated_cache() -> Iterator[None]:
    reset_response_cache()
    reset_all_circuit_breakers()
    reset_pending()
    yield
    reset_response_cache()
    reset_all_circuit_breakers()
    reset_pending()


@pytest.fixture()
def vault(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> KeyVault:
    monkeypatch.setenv("OPENVAULT_HOME", str(tmp_path / "home"))
    monkeypatch.setenv("OPENVAULT_KEY", Fernet.generate_key().decode())
    policy = tmp_path / "openai-free.json"
    policy.write_text(json.dumps({"models": {"openai/*": {"free": True}}}), encoding="utf-8")
    monkeypatch.setenv("OPENVAULT_ROUTE_POLICY", str(policy))
    opened = KeyVault(db_path=tmp_path / "keys.db", seal=Seal())
    record = opened.create(
        label="cache-hop",
        provider="openai",
        secret=_SECRET,
        role="primary",
        priority=0,
        base_url="https://example.invalid/v1",
    )
    opened.set_precheck(record.id, status="ok", latency_ms=1.0, error=None)
    return opened


def _request(content: str = _PROMPT, **extra: object) -> dict[str, Any]:
    body: dict[str, Any] = {
        "model": _MODEL,
        "messages": [{"role": "user", "content": content}],
        "temperature": 0,
    }
    body.update(extra)
    return body


def _payload(marker: str) -> dict[str, Any]:
    return {
        "id": f"chatcmpl-{marker}",
        "choices": [{"message": {"role": "assistant", "content": marker}}],
        "usage": {"prompt_tokens": 3, "completion_tokens": 4, "total_tokens": 7},
    }


def _response(status: int, payload: dict[str, Any] | None = None, text: str = "{}") -> MagicMock:
    resp = MagicMock()
    resp.status_code = status
    resp.text = text
    resp.headers = {}
    if payload is None:
        resp.json = MagicMock(side_effect=ValueError("not json"))
    else:
        resp.json = MagicMock(return_value=payload)
    return resp


def _mock_client(*responses: MagicMock) -> MagicMock:
    mock = MagicMock()
    if len(responses) == 1:
        mock.post = AsyncMock(return_value=responses[0])
    else:
        mock.post = AsyncMock(side_effect=list(responses))
    mock.__aenter__ = AsyncMock(return_value=mock)
    mock.__aexit__ = AsyncMock(return_value=None)
    return mock


def _run(
    vault: KeyVault,
    body: dict[str, Any],
    mock: MagicMock,
    *,
    caller_key_id: str = "",
    tenant: str = "",
    spend: SpendGuard | None = None,
) -> tuple[int, dict[str, Any] | str, HopTrace]:
    trace = HopTrace()
    with patch("openmw.openvault.vault.proxy.httpx.AsyncClient", return_value=mock):
        status, payload = asyncio.run(
            chat_completions(
                vault,
                FallbackManager(vault),
                body,
                trace=trace,
                tenant=tenant,
                spend=spend,
                caller_key_id=caller_key_id,
            )
        )
    return status, payload, trace


def _ok_body(payload: dict[str, Any] | str) -> dict[str, Any]:
    assert isinstance(payload, dict)
    return payload


# ─── Canonical key ────────────────────────────────────────────────────────────


def test_temperature_must_be_exactly_zero() -> None:
    assert temperature_is_exact_zero({"temperature": 0})
    assert temperature_is_exact_zero({"temperature": 0.0})
    assert temperature_is_exact_zero({"temperature": -0.0})
    assert not temperature_is_exact_zero({})
    assert not temperature_is_exact_zero({"temperature": None})
    assert not temperature_is_exact_zero({"temperature": False})
    assert not temperature_is_exact_zero({"temperature": True})
    assert not temperature_is_exact_zero({"temperature": "0"})
    assert not temperature_is_exact_zero({"temperature": 0.1})
    assert not temperature_is_exact_zero({"temperature": 1})


def test_canonical_hash_ignores_key_order_and_keeps_exact_json() -> None:
    left = {"temperature": 0, "model": _MODEL, "messages": [{"role": "user", "content": "a"}]}
    right = {"messages": [{"role": "user", "content": "a"}], "model": _MODEL, "temperature": 0}
    assert canonical_body_hash(left) == canonical_body_hash(right)
    changed = {"temperature": 0, "model": _MODEL, "messages": [{"role": "user", "content": "b"}]}
    assert canonical_body_hash(left) != canonical_body_hash(changed)
    # Exact match: JSON 0 and JSON 0.0 are different bodies.
    assert canonical_body_hash({"temperature": 0}) != canonical_body_hash({"temperature": 0.0})


def test_only_an_issued_key_and_temperature_zero_are_cacheable() -> None:
    body = _request()
    assert cacheable_request("key-a", body)
    assert not cacheable_request("", body)
    assert not cacheable_request("   ", body)
    assert not cacheable_request("key-a", _request(temperature=0.2))
    assert not cacheable_request("key-a", _request(stream=True))
    missing = dict(_request())
    del missing["temperature"]
    assert not cacheable_request("key-a", missing)


def test_entries_are_isolated_by_key_id_and_role_and_drop_oldest() -> None:
    cache = ResponseCache(max_entries=2)
    first = _request("one")
    second = _request("two")
    third = _request("three")
    ok = make_cached_response(
        status=200,
        body={"id": "a", "choices": []},
        provider="openai",
        model_served=_MODEL,
    )
    other = make_cached_response(
        status=200,
        body={"id": "b", "choices": []},
        provider="openai",
        model_served=_MODEL,
    )
    assert cache.store("key-a", first, ok)
    assert cache.store("key-b", first, other)
    assert cache.lookup("key-a", first) is not None
    assert cache.lookup("key-a", first) is not None
    found = cache.lookup("key-a", first)
    assert found is not None and found.body["id"] == "a"
    leaked = cache.lookup("key-b", first)
    assert leaked is not None and leaked.body["id"] == "b"
    assert cache.lookup("key-a", first, route_role="sql") is None
    assert cache.store("key-a", first, ok, route_role="sql")
    role_hit = cache.lookup("key-a", first, route_role="sql")
    assert role_hit is not None and role_hit.body["id"] == "a"

    bounded = ResponseCache(max_entries=2)
    assert bounded.store("key-a", first, ok)
    assert bounded.store("key-a", second, other)
    # Re-store does not refresh age: first stays the oldest and is the one dropped.
    assert bounded.store("key-a", first, ok)
    assert bounded.store("key-a", third, other)
    assert bounded.size() == 2
    assert bounded.lookup("key-a", first) is None
    assert bounded.lookup("key-a", second) is not None
    assert bounded.lookup("key-a", third) is not None
    assert get_response_cache().max_entries == RESPONSE_CACHE_MAX_ENTRIES


def test_errors_streams_and_prompts_are_not_stored() -> None:
    cache = ResponseCache(max_entries=4)
    body = _request()
    bad = make_cached_response(
        status=400,
        body={"error": {"message": "nope"}},
        provider="openai",
        model_served=_MODEL,
    )
    erred = make_cached_response(
        status=200,
        body={"error": {"message": "nope"}},
        provider="openai",
        model_served=_MODEL,
    )
    assert cache.store("key-a", body, bad) is False
    assert cache.store("key-a", body, erred) is False
    assert cache.store("key-a", _request(stream=True), bad) is False
    assert cache.lookup("key-a", body) is None
    ok = make_cached_response(
        status=200,
        body={"id": "kept", "choices": [{"message": {"content": _REPLY}}]},
        provider="openai",
        model_served=_MODEL,
    )
    assert cache.store("key-a", body, ok)
    blob = cache.stored_blob()
    assert _PROMPT not in blob
    assert "ov_bearer_token" not in blob
    assert _SECRET not in blob
    assert _REPLY in blob


def test_production_cache_drops_the_oldest_inserted_entry() -> None:
    cache = get_response_cache()
    assert cache.max_entries == RESPONSE_CACHE_MAX_ENTRIES
    ok = make_cached_response(status=200, body={"id": "n"}, provider="openai", model_served=_MODEL)
    for index in range(RESPONSE_CACHE_MAX_ENTRIES + 1):
        assert cache.store("key-a", _request(f"row-{index}"), ok)
    assert cache.size() == RESPONSE_CACHE_MAX_ENTRIES
    assert cache.lookup("key-a", _request("row-0")) is None
    last = _request(f"row-{RESPONSE_CACHE_MAX_ENTRIES}")
    assert cache.lookup("key-a", last) is not None


# ─── Proxy hop ────────────────────────────────────────────────────────────────


def test_hit_returns_the_stored_body_and_skips_the_hop(vault: KeyVault) -> None:
    mock = _mock_client(_response(200, _payload(_REPLY)))
    first_status, first_body, first_trace = _run(vault, _request(), mock, caller_key_id="key-a")
    second_status, second_body, second_trace = _run(vault, _request(), mock, caller_key_id="key-a")
    assert first_status == 200 and second_status == 200
    assert first_trace.cache_hit is False
    assert second_trace.cache_hit is True
    assert second_trace.provider == "openai"
    assert second_trace.model_served == _MODEL
    assert _ok_body(second_body)["id"] == _ok_body(first_body)["id"]
    assert mock.post.await_count == 1
    blob = get_response_cache().stored_blob()
    assert _SECRET not in blob
    assert _PROMPT not in blob


def test_same_key_hits_across_tenants_and_another_key_does_not(vault: KeyVault) -> None:
    """``tenant`` is the affinity namespace. The response cache uses the key id."""
    mock = _mock_client(
        _response(200, _payload("alpha")),
        _response(200, _payload("beta")),
    )
    _run(vault, _request(), mock, caller_key_id="key-a", tenant="tenant-1")
    hit_status, hit_body, hit_trace = _run(
        vault, _request(), mock, caller_key_id="key-a", tenant="tenant-2"
    )
    other_status, other_body, other_trace = _run(
        vault, _request(), mock, caller_key_id="key-b", tenant="tenant-1"
    )
    assert hit_status == 200 and hit_trace.cache_hit is True
    assert _ok_body(hit_body)["id"] == "chatcmpl-alpha"
    assert other_status == 200 and other_trace.cache_hit is False
    assert _ok_body(other_body)["id"] == "chatcmpl-beta"
    assert mock.post.await_count == 2


def test_without_an_issued_key_the_hop_runs_every_time(vault: KeyVault) -> None:
    mock = _mock_client(_response(200, _payload(_REPLY)))
    body = _request()
    _run(vault, body, mock, tenant="key-a")
    status, _payload_out, trace = _run(vault, body, mock, tenant="key-a")
    assert status == 200
    assert trace.cache_hit is False
    assert mock.post.await_count == 2
    assert get_response_cache().size() == 0


def test_missing_or_nonzero_temperature_and_streams_are_not_cached(vault: KeyVault) -> None:
    mock = _mock_client(_response(200, _payload(_REPLY)))
    missing = _request()
    del missing["temperature"]
    _run(vault, missing, mock, caller_key_id="key-a")
    _run(vault, missing, mock, caller_key_id="key-a")
    warm = _request(temperature=0.2)
    _run(vault, warm, mock, caller_key_id="key-a")
    _run(vault, warm, mock, caller_key_id="key-a")
    streamed = _request(stream=True)
    _run(vault, streamed, mock, caller_key_id="key-a")
    _run(vault, streamed, mock, caller_key_id="key-a")
    assert mock.post.await_count == 6
    assert get_response_cache().size() == 0


def test_an_error_is_not_replayed(vault: KeyVault) -> None:
    mock = _mock_client(
        _response(400, text='{"error":{"message":"bad request"}}'),
        _response(200, _payload(_REPLY)),
    )
    first_status, _first, first_trace = _run(vault, _request(), mock, caller_key_id="key-a")
    second_status, second_body, second_trace = _run(vault, _request(), mock, caller_key_id="key-a")
    third_status, third_body, third_trace = _run(vault, _request(), mock, caller_key_id="key-a")
    assert first_status == 400 and first_trace.cache_hit is False
    assert second_status == 200 and second_trace.cache_hit is False
    assert third_status == 200 and third_trace.cache_hit is True
    assert _ok_body(third_body)["id"] == _ok_body(second_body)["id"]
    assert mock.post.await_count == 2


def test_a_spend_refusal_does_not_serve_the_cached_body(
    vault: KeyVault, monkeypatch: pytest.MonkeyPatch
) -> None:
    mock = _mock_client(_response(200, _payload(_REPLY)))
    _run(vault, _request(), mock, caller_key_id="key-a")

    def _deny(
        self: SpendGuard,
        *,
        provider: str,
        model: str,
        key_id: str,
        prompt_tokens: int,
        max_output: int,
        completions: int | None = 1,
    ) -> BudgetBlock:
        del prompt_tokens, completions
        block = BudgetBlock(
            scope="caller",
            limit_name="daily_usd",
            limit=0.0,
            spent=0.0,
            requested=max_output,
            cap_id=key_id[:8],
            provider=provider,
            model=model,
        )
        self.blocks.append(block)
        return block

    monkeypatch.setattr(SpendGuard, "admit", _deny)
    guard = SpendGuard(
        policy=load_route_policy(),
        ledger=UsageStore(db_path=vault.db_path),
        caller_id="key-a",
        api_key_id="key-a",
    )
    status, payload, trace = _run(vault, _request(), mock, spend=guard)
    assert status == 402
    assert trace.cache_hit is False
    assert _REPLY not in json.dumps(payload)
    assert mock.post.await_count == 1
    assert len(guard.blocks) == 1
    assert guard.holding is False


def test_a_different_body_is_a_miss(vault: KeyVault) -> None:
    mock = _mock_client(
        _response(200, _payload("one")),
        _response(200, _payload("two")),
    )
    _run(vault, _request("one"), mock, caller_key_id="key-a")
    status, payload, trace = _run(vault, _request("two"), mock, caller_key_id="key-a")
    assert status == 200 and trace.cache_hit is False
    assert _ok_body(payload)["id"] == "chatcmpl-two"
    assert mock.post.await_count == 2


def test_stream_path_does_not_fill_the_cache(vault: KeyVault) -> None:
    sends = {"n": 0}

    class _FakeResp:
        status_code = 200
        headers: ClassVar[dict[str, str]] = {}

        async def aiter_bytes(self) -> AsyncIterator[bytes]:
            yield b'data: {"choices":[{"delta":{"content":"x"}}]}\n\n'
            yield b"data: [DONE]\n\n"

        async def aread(self) -> bytes:
            return b""

        async def aclose(self) -> None:
            return None

    class _FakeClient:
        def __init__(self, *args: object, **kwargs: object) -> None:
            del args, kwargs

        def build_request(self, *args: object, **kwargs: object) -> object:
            del args, kwargs
            return object()

        async def send(self, request: object, *, stream: bool = False) -> _FakeResp:
            del request, stream
            sends["n"] += 1
            return _FakeResp()

        async def aclose(self) -> None:
            return None

    body = _request(stream=True)

    async def _once() -> int:
        with patch("openmw.openvault.vault.proxy.httpx.AsyncClient", _FakeClient):
            status, result = await prepare_chat_stream(vault, FallbackManager(vault), body)
        assert status == 200
        assert not isinstance(result, dict)
        async for _chunk in result:
            pass
        return status

    asyncio.run(_once())
    asyncio.run(_once())
    assert sends["n"] == 2
    assert get_response_cache().size() == 0


# ─── Gateway ledger ───────────────────────────────────────────────────────────


@pytest.fixture()
def client(vault: KeyVault, tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> TestClient:
    monkeypatch.setenv("OPENVAULT_HOME", str(tmp_path / "home"))
    app = create_app(
        vault=vault,
        mock_health=True,
        enable_precheck_loop=False,
        cortex_url="http://127.0.0.1:9",
    )
    return TestClient(app, client=("127.0.0.1", 5555))


def test_http_hit_records_cache_hit_and_hides_the_body_from_the_vault(
    client: TestClient, vault: KeyVault
) -> None:
    _key_id, headers = issue_key(client)
    token = headers["Authorization"]
    mock = _mock_client(_response(200, _payload(_REPLY)))
    body = _request()
    with (
        capture_logs() as logs,
        patch("openmw.openvault.vault.proxy.httpx.AsyncClient", return_value=mock),
    ):
        first = client.post("/v1/chat/completions", json=body, headers=headers)
        second = client.post("/v1/chat/completions", json=body, headers=headers)
    assert first.status_code == 200 and second.status_code == 200
    assert first.json()["id"] == second.json()["id"] == f"chatcmpl-{_REPLY}"
    assert mock.post.await_count == 1

    usage = client.get("/api/usage", headers=headers)
    assert usage.status_code == 200
    events = usage.json()["events"]
    assert len(events) == 2
    hits = [row for row in events if row["cache_hit"]]
    misses = [row for row in events if not row["cache_hit"]]
    assert len(hits) == 1 and len(misses) == 1
    assert hits[0]["status"] == 200
    assert hits[0]["api_key_id"] == _key_id
    assert hits[0]["provider"] == "openai"
    assert hits[0]["model_served"] == _MODEL
    assert hits[0]["stream"] is False
    summary = usage.json()["summary"]
    assert summary["cache_hits"] == 1
    assert summary["billable_tokens"] == 7
    assert summary["total_tokens"] == 14

    blob = get_response_cache().stored_blob()
    db = vault.db_path.read_bytes()
    logged = json.dumps(logs)
    for secret in (_SECRET, _PROMPT, token, token.removeprefix("Bearer ").strip()):
        assert secret not in blob
        assert secret.encode() not in db
        assert secret not in logged
    assert _REPLY.encode() not in db
    assert _key_id in blob


def test_http_other_key_cannot_read_the_cached_body(client: TestClient) -> None:
    _key_a, headers_a = issue_key(client, label="cache-a")
    _key_b, headers_b = issue_key(client, label="cache-b")
    mock = _mock_client(
        _response(200, _payload("alpha")),
        _response(200, _payload("beta")),
    )
    body = _request()
    with patch("openmw.openvault.vault.proxy.httpx.AsyncClient", return_value=mock):
        first = client.post("/v1/chat/completions", json=body, headers=headers_a)
        again = client.post("/v1/chat/completions", json=body, headers=headers_a)
        other = client.post("/v1/chat/completions", json=body, headers=headers_b)
    assert first.status_code == again.status_code == other.status_code == 200
    assert first.json()["id"] == again.json()["id"] == "chatcmpl-alpha"
    assert other.json()["id"] == "chatcmpl-beta"
    assert mock.post.await_count == 2
    usage_b = client.get("/api/usage", headers=headers_b)
    assert usage_b.status_code == 200
    assert usage_b.json()["summary"]["cache_hits"] == 0
    assert all(row["cache_hit"] is False for row in usage_b.json()["events"])


def test_loopback_without_an_issued_key_is_not_cached(client: TestClient) -> None:
    mock = _mock_client(_response(200, _payload(_REPLY)))
    body = _request()
    with patch("openmw.openvault.vault.proxy.httpx.AsyncClient", return_value=mock):
        first = client.post("/v1/chat/completions", json=body)
        second = client.post("/v1/chat/completions", json=body)
    assert first.status_code == 200 and second.status_code == 200
    assert mock.post.await_count == 2
    assert get_response_cache().size() == 0
    usage = client.get("/api/usage")
    assert usage.status_code == 200
    assert usage.json()["summary"]["cache_hits"] == 0
