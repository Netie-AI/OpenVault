"""OV-ROUTE-RELIABILITY-01 (#190, part 1): stream usage, broken streams, bad 200s, probes.

No network and no real keys: upstream httpx is mocked and every secret is a
placeholder string. Each test reproduces one defect from the 2026-11-06 probe.
"""

from __future__ import annotations

import json
from collections.abc import AsyncIterator
from pathlib import Path
from typing import Any, ClassVar
from unittest.mock import AsyncMock, MagicMock, patch

import httpx
import pytest
from cryptography.fernet import Fernet
from fastapi.testclient import TestClient

from openmw.openvault.app import create_app
from openmw.openvault.route.breaker import get_circuit_breaker, reset_all_circuit_breakers
from openmw.openvault.vault.crypto import Seal
from openmw.openvault.vault.hop_attempts import load_hop_attempts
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


# --- defect 2: rprobe-midstream-break-success --------------------------------


def _sse_events(data: bytes) -> list[dict[str, Any]]:
    out: list[dict[str, Any]] = []
    for line in data.split(b"\n"):
        line = line.strip()
        if line.startswith(b"data:") and line[5:].strip() != b"[DONE]":
            out.append(json.loads(line[5:]))
    return out


def test_stream_broken_mid_body_sends_error_frame_and_records_a_failure(
    vault: KeyVault,
) -> None:
    """Upstream closes the socket after two chunks.

    Before the fix httpx.RemoteProtocolError escaped into Starlette, the client
    got a truncated body with no error, and the row, hop_attempts and the key's
    breaker all said success.
    """
    record = _key(vault, "groq")
    sent: list[dict[str, Any]] = []
    broken = httpx.RemoteProtocolError(
        "peer closed connection without sending complete message body"
    )
    status, data = _stream_post(
        _client(vault),
        _stream_client(sent, [_DELTA, _DELTA], break_with=broken),
        {"role": "tool"},
    )
    assert status == 200  # headers were already on the wire
    assert b"[DONE]" not in data
    events = _sse_events(data)
    assert [e["choices"][0]["delta"]["content"] for e in events[:2]] == ["hi", "hi"]
    err = events[-1]["error"]
    assert err["type"] == "openvault_upstream_stream_broken"
    assert err["provider"] == "groq"
    # No upstream text or key material in the frame.
    assert "placeholder" not in json.dumps(err)
    assert "peer closed" not in json.dumps(err)

    event = _ledger().events()[-1]
    assert event["status"] == 502
    assert event["error_type"] == "openvault_upstream_stream_broken"
    assert event["provider"] == "groq"
    # Billing stays at the reserved worst case: nothing measured it.
    assert event["estimated"]

    attempts = [a for a in load_hop_attempts(vault.db_path) if a.key_id == record.id]
    assert [a.status for a in attempts] == ["200", "stream_broken"]
    assert attempts[-1].reason == "upstream_stream_broken"
    assert get_circuit_breaker(record.id).failure_count == 1


def test_stream_read_timeout_mid_body_is_also_a_broken_stream(vault: KeyVault) -> None:
    record = _key(vault, "groq")
    sent: list[dict[str, Any]] = []
    status, data = _stream_post(
        _client(vault),
        _stream_client(sent, [_DELTA], break_with=httpx.ReadTimeout("stalled")),
        {"role": "tool"},
    )
    assert status == 200
    assert _sse_events(data)[-1]["error"]["type"] == "openvault_upstream_stream_broken"
    assert _ledger().events()[-1]["status"] == 502
    assert get_circuit_breaker(record.id).failure_count == 1


def test_repeated_broken_streams_route_around_the_key(vault: KeyVault) -> None:
    """Before the fix every broken stream counted as a success and groq stayed first."""
    groq = _key(vault, "groq")
    _key(vault, "google")
    client = _client(vault)
    broken = httpx.RemoteProtocolError("incomplete chunked read")
    served: list[str] = []
    for _ in range(4):
        sent: list[dict[str, Any]] = []
        _stream_post(client, _stream_client(sent, [_DELTA], break_with=broken), {"role": "tool"})
        served.append(sent[0]["model"])
    # Three breaks on groq open its hop circuit; the walk then starts at google.
    assert served == ["openai/gpt-oss-20b"] * 3 + ["gemini-3.1-flash-lite"]
    assert get_circuit_breaker(groq.id).failure_count == 3
    sent = []
    status, data = _stream_post(client, _stream_client(sent, [_DELTA, _DONE]), {"role": "tool"})
    assert status == 200
    assert b"[DONE]" in data
    assert [b["model"] for b in sent] == ["gemini-3.1-flash-lite"]


# --- defect 3: rprobe-malformed-200-served -----------------------------------


class _Recorder:
    """Non-streaming httpx stand-in that answers each POST from a queue."""

    def __init__(self, *responses: MagicMock) -> None:
        self.models: list[str] = []
        self._responses = list(responses)
        mock = MagicMock()
        mock.post = AsyncMock(side_effect=self._post)
        mock.__aenter__ = AsyncMock(return_value=mock)
        mock.__aexit__ = AsyncMock(return_value=None)
        mock.aclose = AsyncMock(return_value=None)
        self.mock = mock

    async def _post(self, url: str, **kwargs: Any) -> MagicMock:
        self.models.append(str((kwargs.get("json") or {}).get("model")))
        if not self._responses:
            raise AssertionError(f"unexpected upstream call {url}")
        return self._responses.pop(0)


def _resp(status: int, *, body: Any = None, text: str = "", headers: Any = None) -> MagicMock:
    resp = MagicMock()
    resp.status_code = status
    resp.text = text if text else (json.dumps(body) if body is not None else "")
    resp.headers = dict(headers or {})
    if body is None:
        resp.json = MagicMock(side_effect=json.JSONDecodeError("Expecting value", text, 0))
    else:
        resp.json = MagicMock(return_value=body)
    return resp


def _ok(model: str) -> MagicMock:
    return _resp(
        200,
        body={
            "id": "chatcmpl-mock",
            "model": model,
            "choices": [{"message": {"role": "assistant", "content": "ok"}}],
            "usage": {"prompt_tokens": 4, "completion_tokens": 2, "total_tokens": 6},
        },
    )


def _post(client: TestClient, rec: _Recorder, body: dict[str, Any]) -> Any:
    payload = {"model": "auto", "messages": [{"role": "user", "content": "hello"}], **body}
    with patch("openmw.openvault.vault.proxy.httpx.AsyncClient", return_value=rec.mock):
        return client.post("/v1/chat/completions", json=payload)


_TRUNCATED = '{"id": "x", "choices": [ {"message": '


def test_malformed_200_falls_back_to_the_next_hop(vault: KeyVault) -> None:
    """Before the fix the client got 200 {"raw": ...} and groq kept a success."""
    groq = _key(vault, "groq")
    _key(vault, "google")
    rec = _Recorder(_resp(200, text=_TRUNCATED), _ok("gemini-3.1-flash-lite"))
    resp = _post(_client(vault), rec, {"role": "tool"})
    assert resp.status_code == 200, resp.text
    data = resp.json()
    assert "raw" not in data
    assert data["choices"][0]["message"]["content"] == "ok"
    assert data["provider"] == "google"
    assert rec.models == ["openai/gpt-oss-20b", "gemini-3.1-flash-lite"]

    attempts = [a for a in load_hop_attempts(vault.db_path) if a.key_id == groq.id]
    assert [(a.status, a.reason) for a in attempts] == [("bad_body", "bad_upstream_body")]
    assert get_circuit_breaker(groq.id).failure_count == 1


def test_200_without_choices_is_not_served(vault: KeyVault) -> None:
    """A parseable body with no ``choices`` (a proxy page, an error dict) is a failed hop."""
    groq = _key(vault, "groq")
    rec = _Recorder(_resp(200, body={"error": "upstream maintenance"}))
    resp = _post(_client(vault), rec, {"role": "tool"})
    assert resp.status_code == 502, resp.text
    err = resp.json()["error"]
    assert err["type"] == "openvault_fallback_exhausted"
    assert "maintenance" not in resp.text
    assert get_circuit_breaker(groq.id).failure_count == 1
    event = _ledger().events()[-1]
    assert event["status"] == 502


def test_malformed_200_on_a_pool_walk_is_a_typed_502_not_raw(vault: KeyVault) -> None:
    _key(vault, "groq")
    rec = _Recorder(*[_resp(200, text=_TRUNCATED) for _ in range(8)])
    resp = _post(_client(vault), rec, {})
    assert resp.status_code == 502, resp.text
    assert resp.json()["error"]["type"] == "openvault_fallback_exhausted"
    assert '"raw"' not in resp.text
    assert len(rec.models) == 1  # a hard failure leaves the hop; no sibling model on it


# --- defect 4: rprobe-breaker-halfopen-leak ----------------------------------


def _half_open(key_id: str) -> Any:
    """OPEN after five 500s, then past the 30 s reset: HALF_OPEN with one probe slot."""
    breaker = get_circuit_breaker(key_id)
    for _ in range(5):
        breaker.record_failure(status=500)
    assert breaker.state == "OPEN"
    assert breaker.last_failure_time is not None
    breaker.last_failure_time -= 31.0
    assert breaker.can_execute()
    assert breaker.state == "HALF_OPEN"
    return breaker


def _ask(client: TestClient, rec: _Recorder, role: str) -> Any:
    return _post(client, rec, {"role": role})


def test_half_open_probe_that_gets_429_gives_the_slot_back(vault: KeyVault) -> None:
    """OPEN -> HALF_OPEN -> 429 probe -> later success closes the breaker.

    Before the fix the 429 used up the only probe slot with no verdict, and
    every later request logged 'key circuit open' for this healthy key until
    a restart or a manual reset.
    """
    groq = _key(vault, "groq")
    _key(vault, "google")
    breaker = _half_open(groq.id)
    client = _client(vault)

    limited = _resp(429, text='{"error":{"message":"rate limited"}}', headers={"retry-after": "1"})
    first = _ask(client, _Recorder(limited, _ok("gemini-3.1-flash-lite")), "tool")
    assert first.status_code == 200, first.text
    assert first.json()["provider"] == "google"
    assert breaker.state == "HALF_OPEN"
    assert breaker.can_execute(), "the 429 probe must not keep the only slot"

    # A different groq model (role sql) is not inside the 429's model park.
    rec = _Recorder(_ok("qwen/qwen3.8-27b"))
    second = _ask(client, rec, "sql")
    assert second.status_code == 200, second.text
    assert second.json()["provider"] == "groq"
    assert breaker.state == "CLOSED"


def test_half_open_probe_skipped_before_send_gives_the_slot_back(vault: KeyVault) -> None:
    """Every groq model is parked, so the walk takes the slot and sends nothing."""
    from openmw.openvault.vault.fallback import FallbackManager
    from openmw.openvault.vault.providers import models_for
    from openmw.openvault.vault.proxy import chat_completions

    groq = _key(vault, "groq")
    _key(vault, "google", priority=1)
    breaker = _half_open(groq.id)
    fallback = FallbackManager(vault)
    for model in models_for("groq", multimodal=False):
        fallback.record_model_park(groq.id, model, 60_000, "rate_limited")

    rec = _Recorder(*[_ok("gemini") for _ in range(4)])
    body = {"model": "auto", "messages": [{"role": "user", "content": "hello"}]}

    async def _run() -> tuple[int, Any]:
        with patch("openmw.openvault.vault.proxy.httpx.AsyncClient", return_value=rec.mock):
            return await chat_completions(vault, fallback, body)

    import asyncio

    status, payload = asyncio.run(_run())
    assert status == 200, payload
    assert breaker.state == "HALF_OPEN"
    assert breaker.can_execute(), "a skip before any send must not keep the slot"


def test_half_open_probe_cancelled_mid_send_gives_the_slot_back(vault: KeyVault) -> None:
    import asyncio

    from openmw.openvault.vault.fallback import FallbackManager
    from openmw.openvault.vault.proxy import chat_completions

    groq = _key(vault, "groq")
    breaker = _half_open(groq.id)
    fallback = FallbackManager(vault)
    mock = MagicMock()
    mock.post = AsyncMock(side_effect=asyncio.CancelledError())
    mock.__aenter__ = AsyncMock(return_value=mock)
    mock.__aexit__ = AsyncMock(return_value=None)
    body = {"model": "auto", "messages": [{"role": "user", "content": "hello"}]}

    async def _run() -> None:
        with patch("openmw.openvault.vault.proxy.httpx.AsyncClient", return_value=mock):
            await chat_completions(vault, fallback, body)

    with pytest.raises(asyncio.CancelledError):
        asyncio.run(_run())
    assert breaker.state == "HALF_OPEN"
    assert breaker.can_execute()


def test_half_open_stream_probe_that_gets_429_gives_the_slot_back(vault: KeyVault) -> None:
    groq = _key(vault, "groq")
    _key(vault, "google")
    breaker = _half_open(groq.id)

    class _Resp:
        def __init__(self, status: int, chunks: list[bytes]) -> None:
            self.status_code = status
            self.headers = {"retry-after": "1"} if status == 429 else {}
            self._chunks = chunks

        async def aiter_bytes(self) -> AsyncIterator[bytes]:
            for c in self._chunks:
                yield c

        async def aread(self) -> bytes:
            return b'{"error":{"message":"rate limited"}}'

        async def aclose(self) -> None:
            return None

    answers = [_Resp(429, []), _Resp(200, [_DELTA, _DONE])]

    class _Client:
        def __init__(self, *args: Any, **kwargs: Any) -> None:
            pass

        def build_request(self, *args: Any, **kwargs: Any) -> object:
            return object()

        async def send(self, request: object, *, stream: bool = False) -> _Resp:
            return answers.pop(0)

        async def aclose(self) -> None:
            return None

    status, data = _stream_post(_client(vault), _Client, {"role": "tool"})
    assert status == 200, data
    assert b"[DONE]" in data
    assert breaker.state == "HALF_OPEN"
    assert breaker.can_execute()


def test_half_open_stream_probe_success_closes_after_the_body(vault: KeyVault) -> None:
    groq = _key(vault, "groq")
    breaker = _half_open(groq.id)
    sent: list[dict[str, Any]] = []
    status, data = _stream_post(
        _client(vault), _stream_client(sent, [_DELTA, _DONE]), {"role": "tool"}
    )
    assert status == 200, data
    assert breaker.state == "CLOSED"


def test_release_probe_slot_only_restores_an_unjudged_half_open_slot() -> None:
    breaker = _half_open("unit-key")
    assert breaker.acquire_probe_slot()
    assert not breaker.can_execute()
    breaker.release_probe_slot()
    assert breaker.can_execute()
    # Never more slots than the profile allows.
    breaker.release_probe_slot()
    assert breaker.half_open_allowed == breaker.profile.half_open_requests
    # After a verdict the slot is not handed back.
    assert breaker.acquire_probe_slot()
    breaker.record_failure(status=500)
    breaker.release_probe_slot()
    assert breaker.state == "OPEN"
    assert not breaker.can_execute()
