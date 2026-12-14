"""OV-ROUTE-RELIABILITY-01 (#190, part 1): stream usage, broken streams, bad 200s, probes.

No network and no real keys: upstream httpx is mocked and every secret is a
placeholder string. Each test reproduces one defect from the 2026-11-06 probe.
"""

from __future__ import annotations

import json
from collections.abc import AsyncIterator
from pathlib import Path
from typing import Any, ClassVar

import pytest
from cryptography.fernet import Fernet
from fastapi.testclient import TestClient

from openmw.openvault.app import create_app
from openmw.openvault.route.breaker import reset_all_circuit_breakers
from openmw.openvault.vault.crypto import Seal
from openmw.openvault.vault.quota import quota_view
from openmw.openvault.vault.route_policy import POLICY_ENV, reset_pending
from openmw.openvault.vault.store import KeyRecord, KeyVault
from openmw.openvault.vault.usage_store import UsageStore

_HOSTS = {
    "groq": "https://api.groq.com/openai/v1",
    "google": "https://generativelanguage.googleapis.com/v1beta/openai",
}


@pytest.fixture(autouse=True)
def _clean(monkeypatch: pytest.MonkeyPatch) -> Any:
    for name in (
        POLICY_ENV,
        "OPENVAULT_LOCAL_BASE_URL",
        "OPENVAULT_MAX_OUTPUT_TOKENS",
        "OPENVAULT_EGRESS_PACE",
    ):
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


def _key(vault: KeyVault, provider: str, priority: int = 0) -> KeyRecord:
    record = vault.create(
        label=f"{provider}-{priority}",
        provider=provider,
        secret=f"placeholder-{provider}-{priority}-not-a-key",
        role="primary",
        priority=priority,
        base_url=_HOSTS[provider],
    )
    vault.set_precheck(record.id, status="ok", latency_ms=5.0, error=None)
    return record


def _client(vault: KeyVault) -> TestClient:
    app = create_app(
        vault=vault,
        mock_health=True,
        enable_precheck_loop=False,
        cortex_url="http://127.0.0.1:9",
    )
    return TestClient(app, client=("127.0.0.1", 5555))


def _ledger() -> UsageStore:
    return UsageStore()


def _stream_client(
    sent: list[dict[str, Any]],
    chunks: list[bytes],
    *,
    break_with: Exception | None = None,
) -> Any:
    """Streaming httpx stand-in. ``break_with`` is raised after the last chunk."""

    class _Resp:
        status_code = 200
        headers: ClassVar[dict[str, str]] = {"content-type": "text/event-stream"}

        async def aiter_bytes(self) -> AsyncIterator[bytes]:
            for c in chunks:
                yield c
            if break_with is not None:
                raise break_with

        async def aclose(self) -> None:
            return None

    class _Client:
        def __init__(self, *args: Any, **kwargs: Any) -> None:
            pass

        def build_request(self, *args: Any, **kwargs: Any) -> object:
            sent.append(json.loads(json.dumps(kwargs.get("json") or {})))
            return object()

        async def send(self, request: object, *, stream: bool = False) -> _Resp:
            return _Resp()

        async def aclose(self) -> None:
            return None

    return _Client


def _stream_post(client: TestClient, client_cls: Any, body: dict[str, Any]) -> tuple[int, bytes]:
    from unittest.mock import patch

    payload = {"messages": [{"role": "user", "content": "hello"}], "stream": True, **body}
    with (
        patch("openmw.openvault.vault.proxy.httpx.AsyncClient", client_cls),
        client.stream("POST", "/v1/chat/completions", json=payload) as resp,
    ):
        data = b"".join(resp.iter_bytes())
        return resp.status_code, data


_DELTA = b'data: {"id":"1","choices":[{"delta":{"content":"hi"}}]}\n\n'
_DONE = b"data: [DONE]\n\n"
# Groq's last chunk carries usage under ``x_groq`` when include_usage was not sent.
_GROQ_FINAL = (
    b'data: {"id":"1","choices":[{"delta":{},"finish_reason":"stop"}],'
    b'"x_groq":{"id":"req_1","usage":{"prompt_tokens":9,"completion_tokens":4,'
    b'"total_tokens":13}}}\n\n'
)
# A provider that sends a usage frame on its own (OpenRouter does).
_VOLUNTEERED_USAGE = (
    b'data: {"id":"1","choices":[],"usage":{"prompt_tokens":7,"completion_tokens":5,'
    b'"total_tokens":12}}\n\n'
)


# --- defect 1: route-stream-estimate-burns-groq-quota -----------------------


def test_free_stream_without_include_usage_logs_groq_usage_not_the_reservation(
    vault: KeyVault,
) -> None:
    """A free stream with no include_usage must not log max_tokens as real 2xx usage.

    Before the fix the row was prompt estimate + 8192 (the reservation) with
    status 200, and quota_view summed it against groq's daily limit. Groq's
    final chunk already says what was used, so the row is measured instead.
    The wire body stays exactly as the caller sent it.
    """
    _key(vault, "groq")
    sent: list[dict[str, Any]] = []
    status, data = _stream_post(
        _client(vault),
        _stream_client(sent, [_DELTA, _GROQ_FINAL, _DONE]),
        {"role": "sql", "max_tokens": 8192},
    )
    assert status == 200, data
    assert b"[DONE]" in data
    assert "stream_options" not in sent[0]

    event = _ledger().events()[-1]
    assert event["status"] == 200
    assert event["provider"] == "groq"
    assert event["total_tokens"] == 13
    assert (event["prompt_tokens"], event["completion_tokens"]) == (9, 4)
    assert not event["estimated"]
    assert quota_view("groq", _ledger().db_path).tokens_used == 13


def test_free_stream_volunteered_usage_frame_is_logged_as_measured(vault: KeyVault) -> None:
    _key(vault, "groq")
    sent: list[dict[str, Any]] = []
    status, data = _stream_post(
        _client(vault),
        _stream_client(sent, [_DELTA, _VOLUNTEERED_USAGE, _DONE]),
        {"role": "sql", "max_tokens": 8192},
    )
    assert status == 200, data
    event = _ledger().events()[-1]
    assert event["total_tokens"] == 12
    assert not event["estimated"]
    assert quota_view("groq", _ledger().db_path).tokens_used == 12


def test_free_stream_with_no_usage_anywhere_still_keeps_the_reservation(
    vault: KeyVault,
) -> None:
    """No number from upstream: the row stays the flagged reservation, never less."""
    _key(vault, "groq")
    sent: list[dict[str, Any]] = []
    status, _data = _stream_post(
        _client(vault),
        _stream_client(sent, [_DELTA, _DONE]),
        {"role": "sql", "max_tokens": 8192},
    )
    assert status == 200
    event = _ledger().events()[-1]
    assert event["estimated"]
    assert event["total_tokens"] >= 8192
