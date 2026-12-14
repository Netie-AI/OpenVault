"""OV-ROUTE-RELIABILITY-01 (#190, part 2): body fields, output 400s, exhaustion, seal, caps.

No network and no real keys: upstream httpx is mocked and every secret is a
placeholder string. Each test reproduces one defect from the 2026-11-06 probe.
Part 1 (stream usage, broken streams, malformed 200, probe slot) is in
``test_route_reliability.py``.
"""

from __future__ import annotations

import json
from collections.abc import AsyncIterator
from pathlib import Path
from typing import Any
from unittest.mock import AsyncMock, MagicMock, patch

import pytest
from cryptography.fernet import Fernet
from fastapi.testclient import TestClient

from openmw.openvault.app import create_app
from openmw.openvault.route.attempt import classify_attempt
from openmw.openvault.route.breaker import reset_all_circuit_breakers
from openmw.openvault.vault.crypto import Seal
from openmw.openvault.vault.route_policy import POLICY_ENV, reset_pending
from openmw.openvault.vault.store import KeyRecord, KeyVault

_HOSTS = {
    "groq": "https://api.groq.com/openai/v1",
    "google": "https://generativelanguage.googleapis.com/v1beta/openai",
    "openrouter": "https://openrouter.ai/api/v1",
    "nvidia": "https://integrate.api.nvidia.com/v1",
    "sea_lion": "https://api.sea-lion.ai/v1",
    "openai": "https://api.openai.com/v1",
    "mistral": "https://api.mistral.ai/v1",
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


def _key(vault: KeyVault, provider: str, priority: int = 0, **extra: Any) -> KeyRecord:
    record = vault.create(
        label=f"{provider}-{priority}",
        provider=provider,
        secret=f"placeholder-{provider}-{priority}-not-a-key",
        role="primary",
        priority=priority,
        base_url=_HOSTS[provider],
        **extra,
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


class _Recorder:
    """Non-streaming httpx stand-in that answers each POST from a queue."""

    def __init__(self, *responses: MagicMock) -> None:
        self.urls: list[str] = []
        self.bodies: list[dict[str, Any]] = []
        self._responses = list(responses)
        mock = MagicMock()
        mock.post = AsyncMock(side_effect=self._post)
        mock.__aenter__ = AsyncMock(return_value=mock)
        mock.__aexit__ = AsyncMock(return_value=None)
        mock.aclose = AsyncMock(return_value=None)
        self.mock = mock

    async def _post(self, url: str, **kwargs: Any) -> MagicMock:
        self.urls.append(url)
        self.bodies.append(json.loads(json.dumps(kwargs.get("json") or {})))
        if not self._responses:
            raise AssertionError(f"unexpected upstream call {url}")
        return self._responses.pop(0)

    @property
    def providers(self) -> list[str]:
        found: list[str] = []
        for url in self.urls:
            match = [p for p, base in _HOSTS.items() if url.startswith(base)]
            found.append(match[0] if match else url)
        return found


def _resp(status: int, *, body: Any = None, text: str = "", headers: Any = None) -> MagicMock:
    resp = MagicMock()
    resp.status_code = status
    resp.text = text if text else (json.dumps(body) if body is not None else "")
    resp.headers = dict(headers or {})
    resp.json = MagicMock(return_value=body if body is not None else {})
    return resp


def _ok(model: str, prompt: int = 4, completion: int = 2) -> MagicMock:
    return _resp(
        200,
        body={
            "id": "chatcmpl-mock",
            "model": model,
            "choices": [{"message": {"role": "assistant", "content": "ok"}}],
            "usage": {
                "prompt_tokens": prompt,
                "completion_tokens": completion,
                "total_tokens": prompt + completion,
            },
        },
    )


def _err400(message: str, *, code: str = "", param: str | None = None, **extra: Any) -> MagicMock:
    err: dict[str, Any] = {"message": message, "type": "invalid_request_error"}
    if code:
        err["code"] = code
    if param is not None:
        err["param"] = param
    err.update(extra)
    return _resp(400, body={"error": err})


def _post(client: TestClient, rec: _Recorder, body: dict[str, Any]) -> Any:
    payload = {"model": "auto", "messages": [{"role": "user", "content": "hello"}], **body}
    with patch("openmw.openvault.vault.proxy.httpx.AsyncClient", return_value=rec.mock):
        return client.post("/v1/chat/completions", json=payload)


class _StreamResp:
    def __init__(self, status: int, chunks: list[bytes], err: bytes = b"") -> None:
        self.status_code = status
        self.headers: dict[str, str] = {"content-type": "text/event-stream"}
        self._chunks = chunks
        self._err = err

    async def aiter_bytes(self) -> AsyncIterator[bytes]:
        for c in self._chunks:
            yield c

    async def aread(self) -> bytes:
        return self._err

    async def aclose(self) -> None:
        return None


def _stream_client(sent: list[dict[str, Any]], answers: list[_StreamResp]) -> Any:
    class _Client:
        def __init__(self, *args: Any, **kwargs: Any) -> None:
            pass

        def build_request(self, *args: Any, **kwargs: Any) -> object:
            sent.append(json.loads(json.dumps(kwargs.get("json") or {})))
            return object()

        async def send(self, request: object, *, stream: bool = False) -> _StreamResp:
            if not answers:
                raise AssertionError("unexpected upstream stream call")
            return answers.pop(0)

        async def aclose(self) -> None:
            return None

    return _Client


def _stream_post(
    client: TestClient, client_cls: Any, body: dict[str, Any]
) -> tuple[int, bytes, dict[str, str]]:
    payload = {"messages": [{"role": "user", "content": "hello"}], "stream": True, **body}
    with (
        patch("openmw.openvault.vault.proxy.httpx.AsyncClient", client_cls),
        client.stream("POST", "/v1/chat/completions", json=payload) as resp,
    ):
        data = b"".join(resp.iter_bytes())
        return resp.status_code, data, dict(resp.headers)


_DELTA = b'data: {"id":"1","choices":[{"delta":{"content":"hi"}}]}\n\n'
_DONE = b"data: [DONE]\n\n"


# --- defect 1: dms-01, gateway-owned body fields ------------------------------

#: The grain body DMS sends (dms grain_ai.py: role, reading, schema next to messages).
_GRAIN = {
    "role": "grain",
    "reading": 1,
    "schema": "GrainReading",
    "response_format": {"type": "json_object"},
}
_OPENAI_CHAT_FIELDS = {
    "model",
    "messages",
    "response_format",
    "max_tokens",
    "max_completion_tokens",
    "stream",
    "stream_options",
    "temperature",
}


def test_dms_grain_body_sends_no_gateway_field_upstream(vault: KeyVault) -> None:
    """Before the fix ``reading`` went to groq, which answers 400 to an unknown field."""
    _key(vault, "groq")
    rec = _Recorder(_ok("openai/gpt-oss-20b"))
    resp = _post(_client(vault), rec, _GRAIN)
    assert resp.status_code == 200, resp.text
    sent = rec.bodies[0]
    for name in ("reading", "schema", "role", "service_id", "local_only", "strict"):
        assert name not in sent, name
    assert set(sent) <= _OPENAI_CHAT_FIELDS, sorted(sent)
    assert sent["response_format"] == {"type": "json_object"}


def test_dms_grain_stream_sends_no_gateway_field_upstream(vault: KeyVault) -> None:
    _key(vault, "groq")
    sent: list[dict[str, Any]] = []
    status, data, _ = _stream_post(
        _client(vault), _stream_client(sent, [_StreamResp(200, [_DELTA, _DONE])]), _GRAIN
    )
    assert status == 200, data
    assert "reading" not in sent[0]
    assert "schema" not in sent[0]
    assert set(sent[0]) <= _OPENAI_CHAT_FIELDS, sorted(sent[0])


def test_gateway_field_list_is_one_place() -> None:
    from openmw.openvault.vault.proxy import GATEWAY_ONLY_FIELDS, drop_gateway_fields

    assert {"role", "service_id", "schema", "reading", "local_only", "strict"} <= set(
        GATEWAY_ONLY_FIELDS
    )
    body = {name: 1 for name in GATEWAY_ONLY_FIELDS} | {"messages": [], "model": "auto"}
    drop_gateway_fields(body)
    assert body == {"messages": [], "model": "auto"}
    flagged = {"local_only": True, "strict": True, "reading": 1}
    drop_gateway_fields(flagged, keep_flags=True)
    assert flagged == {"local_only": True, "strict": True}


_PAID = "gpt-4o-mini"


def _policy(tmp_path: Path, monkeypatch: pytest.MonkeyPatch, doc: dict[str, Any]) -> None:
    path = tmp_path / "route_policy.override.json"
    path.write_text(json.dumps(doc), encoding="utf-8")
    monkeypatch.setenv(POLICY_ENV, str(path))


def test_400_on_a_field_the_gateway_wrote_moves_to_the_next_hop(
    vault: KeyVault, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A capped paid stream gets ``stream_options.include_usage`` from the gateway.

    The caller sent no ``stream_options``. An upstream refusing that property
    refused the gateway's body, not the caller's request, so the walk goes on
    to the next hop instead of returning 400 non_retryable.
    """
    _policy(
        tmp_path,
        monkeypatch,
        {
            "roles": {
                "summarize": [
                    {"provider": "openai", "model": _PAID},
                    {"provider": "groq", "model": "openai/gpt-oss-20b"},
                ]
            },
            "models": {f"openai/{_PAID}": {"usd_per_1m_in": 0.15, "usd_per_1m_out": 0.6}},
            "caps": {"callers": {"svc": {"daily_usd": 5}}},
        },
    )
    paid = _key(vault, "openai")
    _key(vault, "groq")
    sent: list[dict[str, Any]] = []
    refusal = json.dumps(
        {"error": {"message": "property 'stream_options' is unsupported", "param": None}}
    ).encode()
    answers = [_StreamResp(400, [], err=refusal), _StreamResp(200, [_DELTA, _DONE])]
    status, data, _ = _stream_post(
        _client(vault),
        _stream_client(sent, answers),
        {"role": "summarize", "service_id": "svc", "max_tokens": 64},
    )
    assert status == 200, data
    assert b"[DONE]" in data
    assert [b["model"] for b in sent] == [_PAID, "openai/gpt-oss-20b"]
    assert sent[0]["stream_options"] == {"include_usage": True}

    from openmw.openvault.route.breaker import get_circuit_breaker

    assert get_circuit_breaker(paid.id).failure_count == 0  # key health untouched


def test_400_on_the_callers_own_field_still_ends_the_walk(vault: KeyVault) -> None:
    _key(vault, "groq")
    _key(vault, "google")
    rec = _Recorder(_err400("property 'frobnicate' is unsupported"))
    resp = _post(_client(vault), rec, {"role": "grain", "frobnicate": 1})
    assert resp.status_code == 400, resp.text
    assert resp.json()["error"]["type"] == "openvault_non_retryable"
    assert rec.providers == ["groq"]


def test_classify_gateway_body_400() -> None:
    text = json.dumps({"error": {"message": "property 'stream_options' is unsupported"}})
    outcome = classify_attempt(400, text, gateway_fields=("stream_options",))
    assert outcome.attempt_class == "gateway_body"
    assert outcome.job == "continue_chain"
    assert outcome.candidate == "eject_for_job"
    assert not outcome.counts_as_hard_fail
    # A name that is only a substring of another word is not a match.
    other = classify_attempt(
        400, '{"error":"bad stream_options_x"}', gateway_fields=("stream_options",)
    )
    assert other.job == "dead"
    assert classify_attempt(400, text).job == "dead"


# --- defect 2: route-groq-output-400-kills-walk --------------------------------

#: Groq's published 400 bodies for a model that produced a bad tool call or bad JSON.
#: ``failed_generation`` is the model's own text, so it may say anything.
_TOOL_USE_FAILED = {
    "message": "Failed to call a function. Please adjust your prompt. "
    "See 'failed_generation' for more details.",
    "code": "tool_use_failed",
    "failed_generation": "<function=lookup>{bad json, rate limit exceeded",
}
_JSON_VALIDATE_FAILED = {
    "message": "Failed to generate JSON. Please adjust your prompt. "
    "See 'failed_generation' for more details.",
    "code": "json_validate_failed",
    "failed_generation": '{"a": ',
}


def test_groq_tool_use_failed_moves_to_the_next_hop(vault: KeyVault) -> None:
    """Before the fix: 400 openvault_non_retryable after groq; google never tried."""
    groq = _key(vault, "groq")
    _key(vault, "google")
    tools = [{"type": "function", "function": {"name": "lookup", "parameters": {}}}]
    rec = _Recorder(
        _err400(**_TOOL_USE_FAILED),
        _ok("gemini-3.1-flash-lite"),
    )
    resp = _post(_client(vault), rec, {"role": "tool", "tools": tools})
    assert resp.status_code == 200, resp.text
    assert resp.json()["provider"] == "google"
    assert rec.providers == ["groq", "google"]

    from openmw.openvault.route.breaker import get_circuit_breaker
    from openmw.openvault.vault.fallback import FallbackManager

    assert get_circuit_breaker(groq.id).failure_count == 0
    fallback = FallbackManager(vault)
    assert not fallback.key_is_parked(groq.id)
    assert not fallback.model_is_parked(groq.id, "openai/gpt-oss-20b")


def test_groq_json_validate_failed_moves_to_the_next_hop(vault: KeyVault) -> None:
    _key(vault, "groq")
    _key(vault, "openrouter")
    rec = _Recorder(
        _err400(**_JSON_VALIDATE_FAILED),
        _ok("nvidia/nemotron-3-ultra-550b-a55b:free"),
    )
    resp = _post(
        _client(vault), rec, {"role": "ontology", "response_format": {"type": "json_object"}}
    )
    assert resp.status_code == 200, resp.text
    assert resp.json()["provider"] == "openrouter"
    assert rec.providers == ["groq", "openrouter"]


def test_groq_tool_use_failed_on_a_stream_moves_to_the_next_hop(vault: KeyVault) -> None:
    """The model's own text ("rate limit exceeded") must not park the key either."""
    from openmw.openvault.vault.fallback import FallbackManager

    groq = _key(vault, "groq")
    _key(vault, "google")
    sent: list[dict[str, Any]] = []
    err = json.dumps({"error": {**_TOOL_USE_FAILED, "type": "invalid_request_error"}}).encode()
    answers = [_StreamResp(400, [], err=err), _StreamResp(200, [_DELTA, _DONE])]
    status, data, _ = _stream_post(_client(vault), _stream_client(sent, answers), {"role": "tool"})
    assert status == 200, data
    assert [b["model"] for b in sent] == ["openai/gpt-oss-20b", "gemini-3.1-flash-lite"]
    assert not FallbackManager(vault).key_is_parked(groq.id)


def test_every_hop_failing_its_output_is_a_502_not_a_400(vault: KeyVault) -> None:
    from openmw.openvault.vault.fallback import FallbackManager

    groq = _key(vault, "groq")
    _key(vault, "google")
    _key(vault, "nvidia")
    rec = _Recorder(*[_err400(**_TOOL_USE_FAILED) for _ in range(3)])
    resp = _post(_client(vault), rec, {"role": "tool"})
    assert resp.status_code == 502, resp.text
    assert resp.json()["error"]["type"] == "openvault_fallback_exhausted"
    assert rec.providers == ["groq", "google", "nvidia"]
    assert "failed_generation" not in resp.text
    assert "bad json" not in resp.text
    assert not FallbackManager(vault).key_is_parked(groq.id)


def test_classify_output_failed_400() -> None:
    for err in (_TOOL_USE_FAILED, _JSON_VALIDATE_FAILED):
        text = json.dumps({"error": {**err, "type": "invalid_request_error"}})
        outcome = classify_attempt(400, text)
        assert outcome.attempt_class == "output_failed", err["code"]
        assert outcome.job == "continue_chain"
        assert outcome.candidate == "eject_for_job"
        assert not outcome.counts_as_hard_fail
        assert not outcome.trip_provider_breaker
    # A body that carries only failed_generation (no code) is the same failure.
    bare = json.dumps({"error": {"message": "bad output", "failed_generation": "x"}})
    assert classify_attempt(400, bare).attempt_class == "output_failed"
    # Any other 400 is still the caller's request.
    assert classify_attempt(400, '{"error":{"message":"messages is required"}}').job == "dead"


# --- defect 3: rprobe-ladder-exhaust-502 ---------------------------------------


def _limited() -> MagicMock:
    return _resp(
        429,
        body={"error": {"message": "slow down"}},
        headers={"retry-after": "7"},
    )


def _sql_keys(vault: KeyVault) -> dict[str, KeyRecord]:
    return {p: _key(vault, p) for p in ("groq", "openrouter", "sea_lion")}


def test_every_ladder_hop_rate_limited_is_a_429_with_retry_after(vault: KeyVault) -> None:
    """Before the fix: 502 openvault_fallback_exhausted and no Retry-After."""
    _sql_keys(vault)
    client = _client(vault)
    rec = _Recorder(_limited(), _limited(), _limited())
    resp = _post(client, rec, {"role": "sql"})
    assert resp.status_code == 429, resp.text
    err = resp.json()["error"]
    assert err["type"] == "openvault_all_hops_rate_limited"
    retry = int(resp.headers["Retry-After"])
    assert 1 <= retry <= 7
    assert err["retry_after_s"] == retry
    assert rec.providers == ["groq", "openrouter", "sea_lion"]

    # The next request finds every ladder model parked: same answer, nothing sent.
    again = _Recorder()
    second = _post(client, again, {"role": "sql"})
    assert second.status_code == 429, second.text
    assert second.json()["error"]["type"] == "openvault_all_hops_rate_limited"
    assert 1 <= int(second.headers["Retry-After"]) <= 7
    assert again.urls == []


def test_every_ladder_hop_rate_limited_on_a_stream_is_a_429(vault: KeyVault) -> None:
    _sql_keys(vault)
    sent: list[dict[str, Any]] = []
    answers = [_StreamResp(429, [], err=b'{"error":{"message":"slow down"}}') for _ in range(3)]
    for a in answers:
        a.headers = {"retry-after": "7"}
    status, data, headers = _stream_post(
        _client(vault), _stream_client(sent, answers), {"role": "sql"}
    )
    assert status == 429, data
    assert json.loads(data)["error"]["type"] == "openvault_all_hops_rate_limited"
    assert 1 <= int(headers["retry-after"]) <= 7


def test_a_ladder_with_one_real_failure_is_still_a_502(vault: KeyVault) -> None:
    _sql_keys(vault)
    rec = _Recorder(_limited(), _resp(503, text="down"), _limited())
    resp = _post(_client(vault), rec, {"role": "sql"})
    assert resp.status_code == 502, resp.text
    assert resp.json()["error"]["type"] == "openvault_fallback_exhausted"


def test_a_ladder_with_no_keyed_provider_says_so(
    vault: KeyVault, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Before the fix: 502 'all OpenVault fallback hops failed' with details []."""
    _policy(
        tmp_path,
        monkeypatch,
        {
            "roles": {
                "sql": [
                    {"provider": "mistral", "model": "mistral-small-latest"},
                    {"provider": "cerebras", "model": "llama3.1-8b"},
                ]
            }
        },
    )
    _key(vault, "groq")
    rec = _Recorder()
    resp = _post(_client(vault), rec, {"role": "sql"})
    assert resp.status_code == 503, resp.text
    err = resp.json()["error"]
    assert err["type"] == "openvault_role_no_hops"
    assert "mistral" in err["message"] and "cerebras" in err["message"]
    assert err["details"]
    assert rec.urls == []
    assert "Retry-After" not in resp.headers


def test_a_ladder_whose_keys_are_all_parked_gives_the_soonest_park(vault: KeyVault) -> None:
    from openmw.openvault.vault.fallback import FallbackManager

    keys = _sql_keys(vault)
    _key(vault, "google")  # off the sql ladder, healthy: the pool is not empty
    fallback = FallbackManager(vault)
    fallback.record_park(keys["groq"].id, 40_000, "rate_limited", honor_cooldown=True)
    fallback.record_park(keys["openrouter"].id, 90_000, "rate_limited", honor_cooldown=True)
    fallback.record_park(keys["sea_lion"].id, 90_000, "rate_limited", honor_cooldown=True)
    rec = _Recorder()
    resp = _post(_client(vault), rec, {"role": "sql"})
    assert resp.status_code == 503, resp.text
    assert resp.json()["error"]["type"] == "openvault_all_hops_parked"
    assert 30 <= int(resp.headers["Retry-After"]) <= 40
    assert rec.urls == []


def test_a_ladder_whose_steps_were_all_skipped_says_no_hop_was_tried(vault: KeyVault) -> None:
    from openmw.openvault.route.breaker import get_circuit_breaker

    keys = _sql_keys(vault)
    for record in keys.values():
        breaker = get_circuit_breaker(record.id)
        for _ in range(5):
            breaker.record_failure(status=500)
    rec = _Recorder()
    resp = _post(_client(vault), rec, {"role": "sql"})
    assert resp.status_code == 503, resp.text
    err = resp.json()["error"]
    assert err["type"] == "openvault_role_no_hops"
    assert any("circuit open" in d for d in err["details"])
    assert rec.urls == []


# --- defect 4: route-sealed-check-after-candidates -----------------------------

_LOCAL_BASE = "http://127.0.0.1:8080/v1"


def _local_up(monkeypatch: pytest.MonkeyPatch) -> None:
    from openmw.openvault.vault import proxy
    from openmw.openvault.vault.local_hop import LocalProbe

    monkeypatch.setenv("OPENVAULT_LOCAL_BASE_URL", _LOCAL_BASE)
    monkeypatch.setattr(proxy, "probe_local", lambda: LocalProbe(None, "qwen", _LOCAL_BASE, 1.0))


def _assert_sealed(resp: Any) -> None:
    assert resp.status_code == 403, resp.text
    assert resp.json()["error"]["type"] == "openvault_vault_sealed"
    assert "Retry-After" not in resp.headers


def test_sealed_vault_with_parked_keys_says_sealed_not_parked(vault: KeyVault) -> None:
    """Before the fix: 503 all_hops_parked with Retry-After, then 403 at that time."""
    from openmw.openvault.vault.fallback import FallbackManager

    keys = [_key(vault, "groq"), _key(vault, "google", priority=1)]
    fallback = FallbackManager(vault)
    for record in keys:
        fallback.record_park(record.id, 60_000, "rate_limited", honor_cooldown=True)
    vault.seal.lock()
    rec = _Recorder()
    _assert_sealed(_post(_client(vault), rec, {}))
    assert rec.urls == []


def test_sealed_vault_with_no_usable_key_says_sealed_not_no_keys(vault: KeyVault) -> None:
    record = _key(vault, "groq")
    vault.set_precheck(record.id, status="auth_fail", latency_ms=None, error="HTTP 401")
    vault.seal.lock()
    rec = _Recorder()
    _assert_sealed(_post(_client(vault), rec, {}))


def test_sealed_vault_stream_with_parked_keys_says_sealed(vault: KeyVault) -> None:
    from openmw.openvault.vault.fallback import FallbackManager

    record = _key(vault, "groq")
    FallbackManager(vault).record_park(record.id, 60_000, "rate_limited", honor_cooldown=True)
    vault.seal.lock()
    sent: list[dict[str, Any]] = []
    status, data, headers = _stream_post(_client(vault), _stream_client(sent, []), {})
    assert status == 403, data
    assert json.loads(data)["error"]["type"] == "openvault_vault_sealed"
    assert "retry-after" not in headers


def test_sealed_vault_still_serves_local_only(
    vault: KeyVault, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The local hop uses a placeholder secret and never decrypts anything."""
    _local_up(monkeypatch)
    _key(vault, "groq")
    vault.seal.lock()
    rec = _Recorder(_ok("qwen"))
    resp = _post(_client(vault), rec, {"local_only": True})
    assert resp.status_code == 200, resp.text
    assert resp.json()["served_local"] is True
    assert rec.urls == [f"{_LOCAL_BASE}/chat/completions"]


def test_sealed_vault_serves_local_first_and_never_tries_a_cloud_key(
    vault: KeyVault, monkeypatch: pytest.MonkeyPatch
) -> None:
    _local_up(monkeypatch)
    _key(vault, "groq")
    vault.seal.lock()
    rec = _Recorder(_resp(503, text="local busy"))
    resp = _post(_client(vault), rec, {})
    # The local hop failed and every cloud hop needs a decrypt: the answer is sealed.
    _assert_sealed(resp)
    assert rec.urls == [f"{_LOCAL_BASE}/chat/completions"]

    rec_ok = _Recorder(_ok("qwen"))
    served = _post(_client(vault), rec_ok, {})
    assert served.status_code == 200, served.text
    assert served.json()["served_local"] is True


def test_sealed_vault_role_walk_is_still_sealed(
    vault: KeyVault, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A role ladder has no local hop, so a sealed vault cannot serve it."""
    _local_up(monkeypatch)
    _key(vault, "groq")
    vault.seal.lock()
    rec = _Recorder()
    _assert_sealed(_post(_client(vault), rec, {"role": "sql"}))
    assert rec.urls == []


# --- defect 5: rprobe-multimodal-cap-overshoot ---------------------------------

_IMAGE_BODY: dict[str, Any] = {
    "model": "auto",
    "max_tokens": 100,
    "messages": [
        {
            "role": "user",
            "content": [
                {"type": "text", "text": "what is this"},
                {"type": "image_url", "image_url": {"url": "https://example.invalid/cat.png"}},
            ],
        }
    ],
}


class _NoLedger:
    """Nothing settled yet: every admitted hop is still a pending hold, as in flight."""

    def spend_usd(
        self, *, vault_key_id: str | None = None, service_id: str | None = None, since: float
    ) -> float:
        return 0.0


def _vision_policy(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    *,
    usd_in: float,
    usd_out: float,
    daily_usd: float,
    image_tokens: int | None = None,
) -> Any:
    from openmw.openvault.vault.route_policy import load_route_policy

    entry: dict[str, Any] = {"usd_per_1m_in": usd_in, "usd_per_1m_out": usd_out}
    if image_tokens is not None:
        entry["image_tokens"] = image_tokens
    _policy(
        tmp_path,
        monkeypatch,
        {
            "roles": {"summarize": [{"provider": "openai", "model": _PAID}]},
            "models": {f"openai/{_PAID}": entry},
            "caps": {"callers": {"rp-svc-img": {"daily_usd": daily_usd}}},
        },
    )
    return load_route_policy()


def _in_flight_image_requests(vault: KeyVault, policy: Any, n: int, billed_in: int) -> int:
    """Admit ``n`` image requests whose holds all stay pending. Returns how many were sent."""
    import asyncio

    from openmw.openvault.vault.fallback import FallbackManager
    from openmw.openvault.vault.proxy import chat_completions
    from openmw.openvault.vault.route_policy import SpendGuard

    fallback = FallbackManager(vault)
    rec = _Recorder(*[_ok(_PAID, prompt=billed_in, completion=100) for _ in range(n)])

    async def _run() -> None:
        with patch("openmw.openvault.vault.proxy.httpx.AsyncClient", return_value=rec.mock):
            for _ in range(n):
                guard = SpendGuard(
                    policy=policy,
                    ledger=_NoLedger(),
                    caller_id="rp-svc-img",
                    route_role="summarize",
                )
                await chat_completions(vault, fallback, dict(_IMAGE_BODY), spend=guard)

    asyncio.run(_run())
    return len(rec.urls)


def test_concurrent_image_requests_never_overshoot_the_cap_with_a_model_allowance(
    vault: KeyVault, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The probe: 4 holds of ~$0.10 admitted, each billed $0.95, 7.6x the cap.

    With ``image_tokens: 8500`` for the model the hold covers what is billed.
    """
    _key(vault, "openai")
    cap = 2.0
    policy = _vision_policy(
        tmp_path, monkeypatch, usd_in=100, usd_out=1000, daily_usd=cap, image_tokens=8500
    )
    sent = _in_flight_image_requests(vault, policy, 8, billed_in=8500)
    billed = policy.price_for("openai", _PAID).cost(8500, 100)
    assert sent >= 1
    assert sent * billed <= cap, (sent, billed)


def test_concurrent_image_requests_never_overshoot_the_cap_with_the_default(
    vault: KeyVault, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """No per-model value: the documented default covers the worst published image."""
    from openmw.openvault.vault.route_policy import DEFAULT_IMAGE_TOKENS

    _key(vault, "openai")
    cap = 0.03
    policy = _vision_policy(tmp_path, monkeypatch, usd_in=0.15, usd_out=0.6, daily_usd=cap)
    sent = _in_flight_image_requests(vault, policy, 8, billed_in=DEFAULT_IMAGE_TOKENS)
    billed = policy.price_for("openai", _PAID).cost(DEFAULT_IMAGE_TOKENS, 100)
    assert sent >= 1
    assert sent * billed <= cap, (sent, billed)


def test_image_allowance_reserves_per_image_on_a_paid_hop_only() -> None:
    from openmw.openvault.vault.route_policy import (
        DEFAULT_IMAGE_TOKENS,
        ModelPrice,
        SpendCap,
        SpendGuard,
        load_route_policy,
    )

    # gpt-4o-mini high detail, worst case: 2,833 base + 8 tiles x 5,667.
    assert DEFAULT_IMAGE_TOKENS == 2_833 + 8 * 5_667
    base = load_route_policy()
    policy = type(base)(
        roles=base.roles,
        models=(
            (f"openai/{_PAID}", ModelPrice(False, 1.0, 1.0)),
            ("openai/gpt-4o", ModelPrice(False, 1.0, 1.0, image_tokens=1_000)),
            *base.models,
        ),
        key_caps={},
        caller_caps={"svc": SpendCap(daily_usd=1_000.0)},
        max_tokens_per_request=None,
    )

    def _hold(provider: str, model: str, images: int) -> float:
        guard = SpendGuard(policy=policy, ledger=_NoLedger(), caller_id="svc")
        assert (
            guard.admit(
                provider=provider,
                model=model,
                key_id="k",
                prompt_tokens=10,
                max_output=100,
                images=images,
            )
            is None
        )
        held = guard._held_usd
        guard.release()
        return held

    assert _hold("openai", _PAID, 0) == pytest.approx(110 / 1e6)
    assert _hold("openai", _PAID, 2) == pytest.approx((110 + 2 * DEFAULT_IMAGE_TOKENS) / 1e6)
    assert _hold("openai", "gpt-4o", 3) == pytest.approx((110 + 3_000) / 1e6)
    # A free hop holds nothing, images or not.
    guard = SpendGuard(policy=policy, ledger=_NoLedger(), caller_id="svc")
    assert (
        guard.admit(
            provider="groq",
            model="openai/gpt-oss-20b",
            key_id="k",
            prompt_tokens=10,
            max_output=100,
            images=5,
        )
        is None
    )
    assert not guard.holding


@pytest.mark.parametrize("bad", [0, -1, 1.5, True, "8500"])
def test_image_tokens_must_be_a_positive_integer(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, bad: Any
) -> None:
    from openmw.openvault.vault.route_policy import RoutePolicyError, load_route_policy

    _policy(
        tmp_path,
        monkeypatch,
        {
            "models": {
                f"openai/{_PAID}": {"usd_per_1m_in": 1, "usd_per_1m_out": 1, "image_tokens": bad}
            }
        },
    )
    with pytest.raises(RoutePolicyError):
        load_route_policy()


# --- defect 6: route-quota-provider-wide-vs-per-key ----------------------------

_GROQ_LIMIT = 200_000


def _spent(vault: KeyVault, provider: str, tokens: int, key_id: str = "") -> None:
    from openmw.openvault.vault.usage_store import UsageEvent, UsageStore

    UsageStore(db_path=vault.db_path).record(
        UsageEvent(
            identity="local",
            tier="free",
            provider=provider,
            vault_key_id=key_id,
            total_tokens=tokens,
            status=200,
        )
    )


def _available_ids(vault: KeyVault) -> set[str]:
    from openmw.openvault.vault.fallback import FallbackManager

    return {r.id for r in FallbackManager(vault).ordered_candidates()}


def test_groq_catalog_limit_is_the_one_these_tests_assume() -> None:
    from openmw.openvault.vault.providers import get_provider

    spec = get_provider("groq")
    assert spec is not None and spec.daily_token_limit == _GROQ_LIMIT


def test_two_accounts_each_keep_their_own_daily_limit(vault: KeyVault) -> None:
    """Before the fix both keys were hidden: the provider-wide sum hit 200,000."""
    a = _key(vault, "groq", 0, account_id="groq-acct-a")
    b = _key(vault, "groq", 1, account_id="groq-acct-b")
    _spent(vault, "groq", 100_000, a.id)
    _spent(vault, "groq", 100_000, b.id)
    assert {a.id, b.id} <= _available_ids(vault)


def test_an_exhausted_account_hides_only_its_own_keys(vault: KeyVault) -> None:
    a1 = _key(vault, "groq", 0, account_id="groq-acct-a")
    a2 = _key(vault, "groq", 1, account_id="groq-acct-a")
    b = _key(vault, "groq", 2, account_id="groq-acct-b")
    # Account a spent its limit across two keys; neither key alone did.
    _spent(vault, "groq", 120_000, a1.id)
    _spent(vault, "groq", 80_000, a2.id)
    available = _available_ids(vault)
    assert a1.id not in available
    assert a2.id not in available
    assert b.id in available

    rec = _Recorder(_ok("qwen/qwen3.8-27b"))
    resp = _post(_client(vault), rec, {"role": "sql"})
    assert resp.status_code == 200, resp.text
    assert rec.providers == ["groq"]

    from openmw.openvault.vault.fallback import FallbackManager

    hops = {h["key_id"]: h for h in FallbackManager(vault).status().hops}
    assert hops[a1.id]["health"] == "quota_exhausted"
    assert hops[b.id]["health"] == "ok"

    client = _client(vault)
    assert client.get(f"/api/keys/{a2.id}/health").json()["current_status"] == "quota_exhausted"
    assert client.get(f"/api/keys/{b.id}/health").json()["current_status"] == "ok"


def test_keys_with_no_account_keep_the_provider_wide_limit(vault: KeyVault) -> None:
    """Today's 52 pooled keys: nothing changes until accounts are recorded."""
    a = _key(vault, "groq", 0)
    b = _key(vault, "groq", 1, account_id="")
    _spent(vault, "groq", 100_000, a.id)
    _spent(vault, "groq", 100_000, b.id)
    available = _available_ids(vault)
    assert a.id not in available
    assert b.id not in available


def test_a_key_with_no_account_still_counts_keyless_rows(vault: KeyVault) -> None:
    a = _key(vault, "groq", 0)
    _spent(vault, "groq", _GROQ_LIMIT)  # no vault_key_id, as test_persisted_parks writes
    assert a.id not in _available_ids(vault)


def test_an_account_key_is_not_hidden_by_keyless_rows(vault: KeyVault) -> None:
    """A keyless row cannot be pinned to an account, so it gates only no-account keys."""
    a = _key(vault, "groq", 0, account_id="groq-acct-a")
    legacy = _key(vault, "groq", 1)
    _spent(vault, "groq", _GROQ_LIMIT)
    available = _available_ids(vault)
    assert a.id in available
    assert legacy.id not in available


def test_strict_pin_is_served_by_the_account_that_has_quota(vault: KeyVault) -> None:
    """Before the fix: 503 pin_unavailable quota_exhausted, though account b had quota."""
    from openmw.openvault.vault.fallback import FallbackManager
    from openmw.openvault.vault.proxy import _why_pin_blocked

    a = _key(vault, "groq", 0, account_id="groq-acct-a")
    b = _key(vault, "groq", 1, account_id="groq-acct-b")
    _spent(vault, "groq", _GROQ_LIMIT, a.id)
    rec = _Recorder(_ok("openai/gpt-oss-120b"))
    resp = _post(_client(vault), rec, {"model": "openai/gpt-oss-120b", "strict": True})
    assert resp.status_code == 200, resp.text
    assert rec.providers == ["groq"]

    # With b's circuit open the pin cannot serve. The reason names the quota
    # of the exhausted account a, and b is reported as a circuit, not quota.
    from openmw.openvault.route.breaker import get_circuit_breaker

    for _ in range(5):
        get_circuit_breaker(b.id).record_failure(status=500)
    block = _why_pin_blocked(vault, FallbackManager(vault), "openai/gpt-oss-120b", multimodal=False)
    assert block.reason == "quota_exhausted"
