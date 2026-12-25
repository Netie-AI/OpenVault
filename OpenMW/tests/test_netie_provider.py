"""NETIE_PROVIDER picks who answers an Anthropic hop or key check. No network.

mock and claude-cli are loopback stand-ins that stamp ``x-netie-provider``; api
is the real Messages endpoint. A missing, unknown or off-box setting refuses
the hop with a typed error that ends the walk: no hold, no key use, and no
fall-through to another provider. An answer from the wrong process is refused,
never credited.
"""

from __future__ import annotations

import asyncio
import json
from pathlib import Path
from typing import Any
from unittest.mock import patch

import httpx
import pytest
from cryptography.fernet import Fernet
from fastapi.testclient import TestClient

from openmw.openvault.app import create_app
from openmw.openvault.route.breaker import reset_all_circuit_breakers
from openmw.openvault.vault import anthropic_messages as am
from openmw.openvault.vault import netie_provider as np_
from openmw.openvault.vault.crypto import Seal
from openmw.openvault.vault.precheck import probe_key
from openmw.openvault.vault.route_policy import POLICY_ENV, reset_pending
from openmw.openvault.vault.store import KeyRecord, KeyVault, ProviderKind

_SECRET = "sk-ant-api03-PLACEHOLDERPLACEHOLDER0123456789"
_GROQ = "https://api.groq.com/openai/v1"
_MODEL = "claude-sonnet-5-5"


@pytest.fixture(autouse=True)
def _clean(monkeypatch: pytest.MonkeyPatch) -> Any:
    for name in (POLICY_ENV, "OPENVAULT_LOCAL_BASE_URL", "OPENVAULT_MAX_OUTPUT_TOKENS"):
        monkeypatch.delenv(name, raising=False)
    reset_all_circuit_breakers()
    reset_pending()
    yield
    reset_all_circuit_breakers()
    reset_pending()


@pytest.fixture()
def vault(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> KeyVault:
    monkeypatch.setenv("OPENVAULT_HOME", str(tmp_path / "home"))
    return KeyVault(db_path=tmp_path / "keys.db", seal=Seal(Fernet.generate_key()))


def _key(vault: KeyVault, provider: ProviderKind, *, base_url: str = "") -> KeyRecord:
    hosts = {"groq": _GROQ, "anthropic": "https://api.anthropic.com"}
    record = vault.create(
        label=provider,
        provider=provider,
        secret=_SECRET if provider == "anthropic" else f"placeholder-{provider}-not-a-key",
        role="primary",
        base_url=base_url or hosts[provider],
    )
    vault.set_precheck(record.id, status="ok", latency_ms=1.0, error=None)
    return record


def _policy(tmp_path: Path, monkeypatch: pytest.MonkeyPatch, *, then_groq: bool) -> None:
    """reason: anthropic first, optionally a free groq hop after it."""
    hops: list[dict[str, Any]] = [{"provider": "anthropic", "model": _MODEL}]
    if then_groq:
        hops.append({"provider": "groq", "model": "openai/gpt-oss-20b"})
    doc = {
        "roles": {"reason": hops},
        "models": {
            f"anthropic/{_MODEL}": {"free": False, "usd_per_1m_in": 3.0, "usd_per_1m_out": 15.0}
        },
        "caps": {"callers": {"cortex": {"daily_usd": 10}}},
    }
    path = tmp_path / "route_policy.override.json"
    path.write_text(json.dumps(doc), encoding="utf-8")
    monkeypatch.setenv(POLICY_ENV, str(path))


def _client(vault: KeyVault) -> TestClient:
    app = create_app(
        vault=vault, mock_health=True, enable_precheck_loop=False, cortex_url="http://127.0.0.1:9"
    )
    return TestClient(app, client=("127.0.0.1", 5555))


def _post(client: TestClient, handler: Any) -> Any:
    transport = httpx.MockTransport(handler)
    real = httpx.AsyncClient

    def factory(*_args: Any, **kwargs: Any) -> httpx.AsyncClient:
        kwargs["transport"] = transport
        return real(**kwargs)

    payload = {
        "model": "auto",
        "messages": [{"role": "user", "content": "hello"}],
        "role": "reason",
        "service_id": "cortex",
    }
    with patch("openmw.openvault.vault.proxy.httpx.AsyncClient", factory):
        return client.post("/v1/chat/completions", json=payload)


def _message(text: str = "hello from the stand-in") -> dict[str, Any]:
    return {
        "id": "msg_01ABC",
        "type": "message",
        "role": "assistant",
        "model": _MODEL,
        "content": [{"type": "text", "text": text}],
        "stop_reason": "end_turn",
        "usage": {"input_tokens": 10, "output_tokens": 5},
    }


def _groq_ok() -> dict[str, Any]:
    return {
        "id": "chatcmpl-groq",
        "object": "chat.completion",
        "model": "openai/gpt-oss-20b",
        "choices": [
            {"message": {"role": "assistant", "content": "from groq"}, "finish_reason": "stop"}
        ],
        "usage": {"prompt_tokens": 4, "completion_tokens": 2, "total_tokens": 6},
    }


# -- the setting ----------------------------------------------------------------


@pytest.mark.parametrize("raw", [None, "", "   "])
def test_a_missing_setting_fails_loud(monkeypatch: pytest.MonkeyPatch, raw: str | None) -> None:
    if raw is None:
        monkeypatch.delenv("NETIE_PROVIDER", raising=False)
    else:
        monkeypatch.setenv("NETIE_PROVIDER", raw)
    with pytest.raises(np_.NetieProviderError, match="not set"):
        np_.netie_provider()


@pytest.mark.parametrize("raw", ["anthropic", "claude", "mock ", "MOCKS", "cli", "real"])
def test_an_unknown_setting_fails_loud(monkeypatch: pytest.MonkeyPatch, raw: str) -> None:
    monkeypatch.setenv("NETIE_PROVIDER", raw)
    if raw.strip().lower() in np_.NETIE_PROVIDERS:
        assert np_.netie_provider() == raw.strip().lower()
        return
    with pytest.raises(np_.NetieProviderError, match="not one of"):
        np_.netie_provider()


def test_the_three_providers_resolve_to_their_endpoints(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("NETIE_PROVIDER_URL", raising=False)
    assert np_.messages_url("api") == "https://api.anthropic.com/v1/messages"
    assert np_.messages_url("api") == am.ANTHROPIC_MESSAGES_URL
    assert np_.messages_url("mock") == "http://127.0.0.1:8790/v1/messages"
    assert np_.messages_url("claude-cli") == "http://127.0.0.1:8791/v1/messages"
    assert np_.served_label("api") == "anthropic"
    assert np_.served_label("mock") == "mock"
    assert np_.served_label("claude-cli") == "claude-cli"


@pytest.mark.parametrize(
    "url", ["http://127.0.0.1:9999", "http://localhost:9999/", "http://[::1]:9999"]
)
def test_a_loopback_override_is_used(monkeypatch: pytest.MonkeyPatch, url: str) -> None:
    monkeypatch.setenv("NETIE_PROVIDER_URL", url)
    assert np_.messages_url("mock") == url.rstrip("/") + "/v1/messages"
    # api never takes the override: the real endpoint is fixed.
    assert np_.messages_url("api") == "https://api.anthropic.com/v1/messages"


@pytest.mark.parametrize(
    "url",
    [
        "http://0.0.0.0:8790",
        "http://10.0.0.5:8790",
        "http://192.168.137.65:8790",
        "https://api.anthropic.com",
        "http://evil.example.com:8790",
        "http://127.0.0.1.nip.io:8790",
        "file:///etc/passwd",
        "127.0.0.1:8790",
    ],
)
def test_an_off_box_stand_in_is_refused(monkeypatch: pytest.MonkeyPatch, url: str) -> None:
    monkeypatch.setenv("NETIE_PROVIDER_URL", url)
    with pytest.raises(np_.NetieProviderError, match="loopback"):
        np_.messages_url("claude-cli")


def test_identity_is_checked_both_ways() -> None:
    stamped = {"x-netie-provider": "mock"}
    assert np_.identity_mismatch("mock", httpx.Headers(stamped)) is None
    assert np_.identity_mismatch("claude-cli", httpx.Headers(stamped)) is not None
    assert np_.identity_mismatch("mock", httpx.Headers({})) is not None
    assert np_.identity_mismatch("api", httpx.Headers({})) is None
    assert np_.identity_mismatch("api", httpx.Headers(stamped)) is not None


# -- the adapter call -------------------------------------------------------------


def _call(provider: str, handler: Any) -> tuple[int, dict[str, Any]]:
    async def run() -> tuple[int, dict[str, Any]]:
        async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
            return await am.call(
                client,
                lambda: _SECRET,
                {"model": _MODEL, "messages": [{"role": "user", "content": "hi"}]},
                provider=provider,
            )

    return asyncio.run(run())


def test_call_sends_to_the_stand_in_and_names_it(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("NETIE_PROVIDER_URL", raising=False)
    seen: dict[str, Any] = {}

    def handler(request: httpx.Request) -> httpx.Response:
        seen["url"] = str(request.url)
        seen["key"] = request.headers.get("x-api-key")
        return httpx.Response(200, json=_message(), headers={"x-netie-provider": "mock"})

    status, body = _call("mock", handler)
    assert status == 200
    assert seen["url"] == "http://127.0.0.1:8790/v1/messages"
    assert seen["key"] == _SECRET
    assert body["netie_provider"] == "mock"
    assert body["choices"][0]["message"]["content"] == "hello from the stand-in"


def test_call_refuses_an_answer_from_the_wrong_process() -> None:
    def unstamped(_request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, json=_message())

    status, body = _call("claude-cli", unstamped)
    assert status == 502
    assert body["error"]["type"] == np_.NETIE_PROVIDER_MISMATCH
    assert "unstamped" in body["error"]["message"]
    assert "choices" not in body


def test_call_on_api_refuses_a_stand_in_answer() -> None:
    def stamped(_request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, json=_message(), headers={"x-netie-provider": "mock"})

    status, body = _call("api", stamped)
    assert status == 502
    assert body["error"]["type"] == np_.NETIE_PROVIDER_MISMATCH


def test_an_upstream_error_names_the_provider() -> None:
    def denied(_request: httpx.Request) -> httpx.Response:
        return httpx.Response(
            401,
            json={
                "type": "error",
                "error": {"type": "authentication_error", "message": "invalid x-api-key"},
            },
            headers={"x-netie-provider": "mock"},
        )

    status, body = _call("mock", denied)
    assert status == 401
    assert body["error"]["type"] == "authentication_error"
    assert body["error"]["netie_provider"] == "mock"
    assert _SECRET not in json.dumps(body)


# -- the gateway walk -------------------------------------------------------------


def test_gateway_answer_is_stamped_with_the_stand_in(
    vault: KeyVault, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("NETIE_PROVIDER", "mock")
    _key(vault, "anthropic")
    _policy(tmp_path, monkeypatch, then_groq=False)
    urls: list[str] = []

    def handler(request: httpx.Request) -> httpx.Response:
        urls.append(str(request.url))
        return httpx.Response(200, json=_message(), headers={"x-netie-provider": "mock"})

    resp = _post(_client(vault), handler)
    assert resp.status_code == 200, resp.text
    body = resp.json()
    assert urls == ["http://127.0.0.1:8790/v1/messages"]
    assert body["served_provider"] == "mock"
    assert body["netie_provider"] == "mock"
    assert body["choices"][0]["message"]["content"] == "hello from the stand-in"
    assert resp.headers["x-netie-provider"] == "mock"
    assert resp.headers["X-OpenVault-Served-Provider"] == "mock"


def test_api_keeps_the_production_stamp(
    vault: KeyVault, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("NETIE_PROVIDER", "api")
    _key(vault, "anthropic")
    _policy(tmp_path, monkeypatch, then_groq=False)
    urls: list[str] = []

    def handler(request: httpx.Request) -> httpx.Response:
        urls.append(str(request.url))
        return httpx.Response(200, json=_message())

    resp = _post(_client(vault), handler)
    assert resp.status_code == 200, resp.text
    assert urls == ["https://api.anthropic.com/v1/messages"]
    assert resp.json()["served_provider"] == "anthropic"
    assert resp.headers["x-netie-provider"] == "api"


@pytest.mark.parametrize("setting", [None, "anthropic"])
def test_a_bad_setting_ends_the_walk_before_any_call(
    vault: KeyVault, tmp_path: Path, monkeypatch: pytest.MonkeyPatch, setting: str | None
) -> None:
    if setting is None:
        monkeypatch.delenv("NETIE_PROVIDER", raising=False)
    else:
        monkeypatch.setenv("NETIE_PROVIDER", setting)
    _key(vault, "anthropic")
    _key(vault, "groq")
    _policy(tmp_path, monkeypatch, then_groq=True)
    urls: list[str] = []

    def handler(request: httpx.Request) -> httpx.Response:
        urls.append(str(request.url))
        return httpx.Response(200, json=_groq_ok())

    resp = _post(_client(vault), handler)
    assert resp.status_code == 500
    assert resp.json()["error"]["type"] == np_.NETIE_PROVIDER_INVALID
    # No silent fallback: the free groq hop after it was never called.
    assert urls == []


def test_an_off_box_override_ends_the_walk_before_the_key_is_sent(
    vault: KeyVault, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("NETIE_PROVIDER", "mock")
    monkeypatch.setenv("NETIE_PROVIDER_URL", "http://10.0.0.5:8790")
    _key(vault, "anthropic")
    _policy(tmp_path, monkeypatch, then_groq=False)
    urls: list[str] = []

    def handler(request: httpx.Request) -> httpx.Response:
        urls.append(str(request.url))
        return httpx.Response(200, json=_message(), headers={"x-netie-provider": "mock"})

    resp = _post(_client(vault), handler)
    assert resp.status_code == 500
    assert "loopback" in resp.json()["error"]["message"]
    assert urls == []


def test_a_mismatch_ends_the_walk_without_falling_through(
    vault: KeyVault, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("NETIE_PROVIDER", "claude-cli")
    _key(vault, "anthropic")
    _key(vault, "groq")
    _policy(tmp_path, monkeypatch, then_groq=True)
    urls: list[str] = []

    def handler(request: httpx.Request) -> httpx.Response:
        urls.append(str(request.url))
        if "8791" in str(request.url):
            # The mock is squatting on the claude-cli port.
            return httpx.Response(200, json=_message(), headers={"x-netie-provider": "mock"})
        return httpx.Response(200, json=_groq_ok())

    resp = _post(_client(vault), handler)
    assert resp.status_code == 502
    assert resp.json()["error"]["type"] == np_.NETIE_PROVIDER_MISMATCH
    assert urls == ["http://127.0.0.1:8791/v1/messages"]


# -- the key check ----------------------------------------------------------------


def _probe(record: KeyRecord, handler: Any) -> Any:
    async def run() -> Any:
        async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
            return await probe_key(record, _SECRET, client=client)

    return asyncio.run(run())


def test_key_check_goes_to_the_stand_in(vault: KeyVault, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("NETIE_PROVIDER", "mock")
    record = _key(vault, "anthropic")
    urls: list[str] = []

    def handler(request: httpx.Request) -> httpx.Response:
        urls.append(str(request.url))
        if request.headers.get("x-api-key") != _SECRET:
            return httpx.Response(401, headers={"x-netie-provider": "mock"})
        return httpx.Response(200, json={"data": []}, headers={"x-netie-provider": "mock"})

    result = _probe(record, handler)
    assert urls == ["http://127.0.0.1:8790/v1/models"]
    assert result.status == "ok"


def test_key_check_with_a_wrong_key_is_auth_fail(
    vault: KeyVault, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("NETIE_PROVIDER", "mock")
    record = _key(vault, "anthropic")

    def handler(_request: httpx.Request) -> httpx.Response:
        return httpx.Response(401, json={"type": "error"}, headers={"x-netie-provider": "mock"})

    assert _probe(record, handler).status == "auth_fail"


def test_key_check_without_a_setting_is_an_error_and_sends_nothing(
    vault: KeyVault, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.delenv("NETIE_PROVIDER", raising=False)
    record = _key(vault, "anthropic")
    urls: list[str] = []

    def handler(request: httpx.Request) -> httpx.Response:
        urls.append(str(request.url))
        return httpx.Response(200, json={"data": []})

    result = _probe(record, handler)
    assert result.status == "error"
    assert "NETIE_PROVIDER is not set" in (result.error or "")
    assert urls == []


def test_key_check_on_api_keeps_the_stored_base(
    vault: KeyVault, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("NETIE_PROVIDER", "api")
    record = _key(vault, "anthropic")
    urls: list[str] = []

    def handler(request: httpx.Request) -> httpx.Response:
        urls.append(str(request.url))
        return httpx.Response(200, json={"data": []})

    assert _probe(record, handler).status == "ok"
    assert urls == ["https://api.anthropic.com/v1/models"]
