"""Cursor is an opt-in /v1 hop. No network and no real key.

``OV_CURSOR_PROVIDER`` must be the digit ``1``. Any other value, including
unset and ``true``, skips a policy that names the hop. Caps, keys, and bind
addresses are unchanged. The live Cursor API is not called from CI.
"""

from __future__ import annotations

import ast
import json
import logging
import os
from pathlib import Path
from typing import Any
from unittest.mock import patch

import httpx
import pytest
import structlog
from cryptography.fernet import Fernet
from fastapi.testclient import TestClient

from openmw.openvault.app import create_app
from openmw.openvault.route.breaker import reset_all_circuit_breakers
from openmw.openvault.vault import cursor_agents as ca
from openmw.openvault.vault.admin_token import admin_headers
from openmw.openvault.vault.crypto import Seal
from openmw.openvault.vault.providers import get_provider, spendable_for_freeroute
from openmw.openvault.vault.proxy import _compat_skip
from openmw.openvault.vault.route_policy import (
    DEFAULT_POLICY_PATH,
    POLICY_ENV,
    ROUTE_ROLES,
    RoutePolicyError,
    load_route_policy,
    reset_pending,
)
from openmw.openvault.vault.store import KeyRecord, KeyVault, ProviderKind
from openmw.openvault.vault.usage_store import UsageEvent, UsageStore

_SECRET = "key_abcdefghijklmnopqrstuvwxyz0123456789"
_GROQ = "https://api.groq.com/openai/v1"
_MODEL = "grok-4.6"
_IN_USD = 2.0
_OUT_USD = 6.0
_CACHE_READ_USD = 0.5
_CACHE_WRITE_USD = 2.0


class FakeSdk:
    """Injected SDK runner. Records the call and never touches the network."""

    def __init__(self) -> None:
        self.calls: list[dict[str, Any]] = []
        self.error: ca.CursorHttpError | None = None
        self.fail_n = 0
        self.text = "ok from cursor"
        self.usage = ca.SdkUsage(
            input_tokens=1200,
            output_tokens=80,
            cache_read_tokens=900,
            cache_write_tokens=0,
            total_tokens=1280,
            reasoning_tokens=30,
        )
        self.run_id = "run_abc"
        self.billed_usd: float | None = None

    async def __call__(self, **kwargs: Any) -> ca.SdkRunResult:
        self.calls.append(kwargs)
        if self.error is not None and (self.fail_n == 0 or len(self.calls) <= self.fail_n):
            raise self.error
        model = kwargs["model"]
        return ca.SdkRunResult(
            text=self.text,
            usage=self.usage,
            run_id=self.run_id,
            billed_usd=self.billed_usd,
            model=model.id,
        )


@pytest.fixture(autouse=True)
def _clean(monkeypatch: pytest.MonkeyPatch) -> None:
    for name in (
        POLICY_ENV,
        ca.PROVIDER_FLAG,
        ca.REST_FLAG,
        "OPENVAULT_LOCAL_BASE_URL",
        "OPENVAULT_MAX_OUTPUT_TOKENS",
    ):
        monkeypatch.delenv(name, raising=False)
    reset_all_circuit_breakers()
    reset_pending()
    ca.set_sdk_runner(None)
    ca.set_models_catalog(None)
    yield
    ca.set_sdk_runner(None)
    ca.set_models_catalog(None)
    reset_all_circuit_breakers()
    reset_pending()


@pytest.fixture()
def vault(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> KeyVault:
    monkeypatch.setenv("OPENVAULT_HOME", str(tmp_path / "home"))
    return KeyVault(db_path=tmp_path / "keys.db", seal=Seal(Fernet.generate_key()))


@pytest.fixture()
def fake_sdk() -> FakeSdk:
    runner = FakeSdk()
    ca.set_sdk_runner(runner)
    ca.set_models_catalog(dict(ca.PINNED_MODELS))
    return runner


def _key(
    vault: KeyVault, provider: ProviderKind, *, label: str = "", base_url: str = ""
) -> KeyRecord:
    hosts = {"groq": _GROQ, "cursor": "https://api.cursor.com"}
    secret = _SECRET if provider == "cursor" else f"placeholder-{provider}-not-a-key"
    record = vault.create(
        label=label or provider,
        provider=provider,
        secret=secret,
        role="primary",
        base_url=base_url or hosts[provider],
    )
    vault.set_precheck(record.id, status="ok", latency_ms=1.0, error=None)
    return record


def _policy(tmp_path: Path, monkeypatch: pytest.MonkeyPatch, doc: dict[str, Any]) -> None:
    path = tmp_path / "route_policy.override.json"
    path.write_text(json.dumps(doc), encoding="utf-8")
    monkeypatch.setenv(POLICY_ENV, str(path))


def _priced(model: str = _MODEL, **caps: Any) -> dict[str, Any]:
    doc: dict[str, Any] = {
        "roles": {
            "reason": [{"provider": "cursor", "model": model, "effort": "high", "fast": "false"}]
        },
        "models": {
            f"cursor/{model}": {
                "free": False,
                "usd_per_1m_in": _IN_USD,
                "usd_per_1m_out": _OUT_USD,
                "usd_per_1m_cache_read": _CACHE_READ_USD,
                "usd_per_1m_cache_write": _CACHE_WRITE_USD,
            }
        },
    }
    if caps:
        doc["caps"] = caps
    return doc


def _client(vault: KeyVault) -> TestClient:
    app = create_app(
        vault=vault,
        mock_health=True,
        enable_precheck_loop=False,
        cortex_url="http://127.0.0.1:9",
    )
    return TestClient(app, client=("127.0.0.1", 5555))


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


def _models_payload() -> dict[str, Any]:
    return {
        "models": [
            {
                "id": mid,
                "parameters": [
                    {"id": pid, "values": list(values)} for pid, values in params.items()
                ],
            }
            for mid, params in ca.PINNED_MODELS.items()
        ]
    }


def _post(
    client: TestClient,
    handler: Any,
    body: dict[str, Any],
    *,
    headers: dict[str, str] | None = None,
) -> Any:
    transport = httpx.MockTransport(handler)
    real = httpx.AsyncClient

    def factory(*_args: Any, **kwargs: Any) -> httpx.AsyncClient:
        kwargs["transport"] = transport
        return real(**kwargs)

    payload = {"model": "auto", "messages": [{"role": "user", "content": "hello"}], **body}
    with patch("openmw.openvault.vault.proxy.httpx.AsyncClient", factory):
        return client.post("/v1/chat/completions", json=payload, headers=headers or {})


def _handler(urls: list[str]) -> Any:
    def handler(request: httpx.Request) -> httpx.Response:
        urls.append(str(request.url))
        if request.method == "GET" and str(request.url).endswith("/v1/models"):
            return httpx.Response(200, json=_models_payload())
        if "groq.com" in str(request.url):
            return httpx.Response(200, json=_groq_ok())
        return httpx.Response(500, json={"error": {"message": "unexpected cursor http"}})

    return handler


def test_only_the_catalog_and_proxy_import_the_adapter() -> None:
    root = Path(__file__).resolve().parents[1] / "openmw"
    me = Path(ca.__file__).resolve()
    offenders: list[str] = []
    for path in root.rglob("*.py"):
        if path.resolve() == me:
            continue
        tree = ast.parse(path.read_text(encoding="utf-8"))
        for node in ast.walk(tree):
            names: list[str] = []
            if isinstance(node, ast.ImportFrom):
                names = [node.module or ""] + [a.name for a in node.names]
            elif isinstance(node, ast.Import):
                names = [a.name for a in node.names]
            if any("cursor_agents" in n for n in names):
                offenders.append(path.relative_to(root).as_posix())
                break
    assert sorted(set(offenders)) == [
        "openvault/vault/providers.py",
        "openvault/vault/proxy.py",
    ]


def test_catalog_lists_cursor_without_putting_it_in_any_pool() -> None:
    spec = get_provider("cursor")
    assert spec is not None
    assert spec.openai_compatible is False
    assert spec.chat_models == ca.CHAT_MODELS
    assert spec.to_dict()["spendable"] is False
    assert "cursor" not in {row["id"] for row in spendable_for_freeroute()}
    assert _compat_skip("C", "cursor") == "C: cursor chat not via /v1 proxy yet"
    assert _compat_skip("C", "cursor", cursor_enabled=True) is None


def test_default_policy_has_no_cursor_hop() -> None:
    policy = load_route_policy()
    assert policy.sources == (str(DEFAULT_POLICY_PATH),)
    text = DEFAULT_POLICY_PATH.read_text(encoding="utf-8")
    assert "cursor" not in text
    for role in ROUTE_ROLES:
        assert all(hop.provider != "cursor" for hop in policy.hops_for(role)), role


def test_a_policy_cannot_mark_cursor_free(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    _policy(
        tmp_path,
        monkeypatch,
        {
            "roles": {"reason": [{"provider": "cursor", "model": _MODEL}]},
            "models": {"cursor/*": {"free": True}},
        },
    )
    with pytest.raises(RoutePolicyError, match="cannot be marked free"):
        load_route_policy()


def test_system_prefix_is_stable_for_cache() -> None:
    first = ca.to_cursor_prompt(
        {
            "messages": [
                {"role": "system", "content": "SYS"},
                {"role": "user", "content": "q1"},
            ]
        }
    )
    second = ca.to_cursor_prompt(
        {
            "messages": [
                {"role": "system", "content": "SYS"},
                {"role": "user", "content": "q2"},
            ]
        }
    )
    assert first.startswith("SYS\n\nUser: ")
    assert first.split("User: ", 1)[0] == second.split("User: ", 1)[0]


@pytest.mark.parametrize(
    ("model", "effort", "want_id", "want_value"),
    [
        ("grok-4.6", "high", "effort", "high"),
        ("claude-sonnet-5-5", "high", "reasoning_effort", "high"),
        ("claude-opus-5-5", "low", "effort", "low"),
        ("grok-4.7", "medium", "reasoning_effort", "medium"),
    ],
)
def test_cursor_effort_param_per_model(
    model: str, effort: str, want_id: str, want_value: str
) -> None:
    chosen = ca.select_model({"model": model, "effort": effort}, ca.PINNED_MODELS)
    assert chosen.id == model
    assert chosen.params == (ca.ModelParam(id=want_id, value=want_value),)


def test_cursor_effort_unknown_is_typed_400() -> None:
    with pytest.raises(ca.CursorParamError) as composer:
        ca.select_model({"model": "composer-2.5", "effort": "high"}, ca.PINNED_MODELS)
    assert composer.value.param == "effort"
    with pytest.raises(ca.CursorParamError) as grok:
        ca.select_model({"model": "grok-4.6", "effort": "max"}, ca.PINNED_MODELS)
    assert grok.value.param == "effort"


def test_cursor_flag_off_identical(
    vault: KeyVault, tmp_path: Path, monkeypatch: pytest.MonkeyPatch, fake_sdk: FakeSdk
) -> None:
    _key(vault, "groq")
    _policy(
        tmp_path,
        monkeypatch,
        {
            "roles": {
                "reason": [
                    {"provider": "cursor", "model": _MODEL, "effort": "high"},
                    {"provider": "groq", "model": "openai/gpt-oss-20b"},
                ]
            },
            "models": {
                f"cursor/{_MODEL}": {
                    "free": False,
                    "usd_per_1m_in": _IN_USD,
                    "usd_per_1m_out": _OUT_USD,
                }
            },
            "caps": {"callers": {"cortex": {"daily_usd": 10}}},
        },
    )
    urls: list[str] = []
    client = _client(vault)
    first = _post(client, _handler(urls), {"role": "reason", "service_id": "cortex"})
    assert first.status_code == 200, first.text
    golden = first.json()
    _key(vault, "cursor")
    monkeypatch.setenv(ca.PROVIDER_FLAG, "true")
    urls.clear()
    second = _post(client, _handler(urls), {"role": "reason", "service_id": "cortex"})
    assert second.status_code == 200
    assert second.json() == golden
    assert golden["provider"] == "groq"
    assert fake_sdk.calls == []
    assert all("api.cursor.com" not in url for url in urls)


def test_cursor_tools_refused(
    vault: KeyVault, tmp_path: Path, monkeypatch: pytest.MonkeyPatch, fake_sdk: FakeSdk
) -> None:
    monkeypatch.setenv(ca.PROVIDER_FLAG, "1")
    _key(vault, "cursor")
    _policy(tmp_path, monkeypatch, _priced(callers={"cortex": {"daily_usd": 10}}))
    client = _client(vault)
    cases: list[dict[str, Any]] = [
        {"tools": [{"type": "function", "function": {"name": "x", "parameters": {}}}]},
        {
            "messages": [
                {
                    "role": "user",
                    "content": [
                        {"type": "image_url", "image_url": {"url": "https://x/a.png"}},
                    ],
                }
            ]
        },
        {"n": 2},
        {"stream": True},
    ]
    for extra in cases:
        urls: list[str] = []
        resp = _post(client, _handler(urls), {"role": "reason", "service_id": "cortex", **extra})
        assert resp.status_code == 400, extra
        err = resp.json()["error"]
        assert err["type"] == "openvault_cursor_unsupported"
        assert err["provider"] == "cursor"
        assert urls == []
        assert _SECRET not in resp.text
    assert fake_sdk.calls == []


def test_cursor_sdk_called_text_only(
    vault: KeyVault, tmp_path: Path, monkeypatch: pytest.MonkeyPatch, fake_sdk: FakeSdk
) -> None:
    monkeypatch.setenv(ca.PROVIDER_FLAG, "1")
    _key(vault, "cursor")
    _policy(tmp_path, monkeypatch, _priced(callers={"cortex": {"daily_usd": 10}}))
    urls: list[str] = []
    resp = _post(
        _client(vault),
        _handler(urls),
        {"role": "reason", "service_id": "cortex"},
    )
    assert resp.status_code == 200, resp.text
    assert len(fake_sdk.calls) == 1
    call = fake_sdk.calls[0]
    assert call["tools"] == []
    assert set(call["disallowed_tools"]) >= {"task", "mcp", "shell"}
    cwd = call["cwd"]
    assert cwd
    assert not os.path.exists(cwd)
    assert call["model"].id == _MODEL
    params = {p.id: p.value for p in call["model"].params}
    assert params["effort"] == "high"
    assert params["fast"] == "false"
    assert all("api.cursor.com" not in url or url.endswith("/v1/models") for url in urls)


def test_cursor_usage_split(
    vault: KeyVault, tmp_path: Path, monkeypatch: pytest.MonkeyPatch, fake_sdk: FakeSdk
) -> None:
    monkeypatch.setenv(ca.PROVIDER_FLAG, "1")
    _key(vault, "cursor")
    _policy(tmp_path, monkeypatch, _priced(callers={"cortex": {"daily_usd": 10}}))
    client = _client(vault)
    resp = _post(
        client,
        _handler([]),
        {"role": "reason", "service_id": "cortex"},
        headers={
            "X-OpenVault-Stage": "answer",
            "X-OpenVault-Ask-Id": "ask_1",
            "X-OpenVault-Question-Id": "q_99",
        },
    )
    assert resp.status_code == 200, resp.text
    usage = resp.json()["usage"]
    assert usage["prompt_tokens"] == 1200
    assert usage["completion_tokens"] == 80
    assert usage["prompt_tokens_details"]["cached_tokens"] == 900
    assert usage["cache_read_input_tokens"] == 900
    assert usage["cache_creation_input_tokens"] == 0
    assert usage["input_tokens_uncached"] == 300
    assert usage["reasoning_tokens"] == 30
    assert usage["provider_run_id"] == "run_abc"
    events = client.get("/api/usage").json()["events"]
    assert events
    row = events[0]
    assert row["stage"] == "answer"
    assert row["ask_id"] == "ask_1"
    assert row["question_id"] == "q_99"
    assert row["cache_read_tokens"] == 900
    assert row["cache_write_tokens"] == 0
    assert row["input_tokens_uncached"] == 300
    assert row["reasoning_tokens"] == 30
    assert row["provider_run_id"] == "run_abc"
    assert row["effort"] == "high"
    assert row["cost_source"] == "estimate"
    expected = round((300 * _IN_USD + 900 * _CACHE_READ_USD + 80 * _OUT_USD) / 1_000_000.0, 8)
    assert resp.json()["est_cost_usd"] == expected


def test_cursor_key_never_logged(
    vault: KeyVault,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    fake_sdk: FakeSdk,
    caplog: pytest.LogCaptureFixture,
) -> None:
    monkeypatch.setenv(ca.PROVIDER_FLAG, "1")
    _key(vault, "cursor")
    _policy(tmp_path, monkeypatch, _priced(callers={"cortex": {"daily_usd": 10}}))
    fake_sdk.error = ca.CursorHttpError(401, f"invalid api key {_SECRET}")
    captured: list[dict[str, Any]] = []

    def processor(_logger: Any, _method: str, event: dict[str, Any]) -> dict[str, Any]:
        captured.append(dict(event))
        return event

    saved = structlog.get_config()
    structlog.configure(processors=[processor, *saved["processors"]])
    caplog.set_level(logging.DEBUG)
    try:
        resp = _post(
            _client(vault),
            _handler([]),
            {"role": "reason", "service_id": "cortex"},
        )
    finally:
        structlog.configure(**saved)

    blob = json.dumps({"body": resp.json(), "logs": captured}, default=str)
    assert _SECRET not in blob
    assert _SECRET not in caplog.text
    assert _SECRET not in resp.text


def test_cursor_429_parks(
    vault: KeyVault, tmp_path: Path, monkeypatch: pytest.MonkeyPatch, fake_sdk: FakeSdk
) -> None:
    monkeypatch.setenv(ca.PROVIDER_FLAG, "1")
    _key(vault, "cursor")
    _key(vault, "groq")
    _policy(
        tmp_path,
        monkeypatch,
        {
            "roles": {
                "reason": [
                    {"provider": "cursor", "model": _MODEL, "effort": "high"},
                    {"provider": "groq", "model": "openai/gpt-oss-20b"},
                ]
            },
            "models": {
                f"cursor/{_MODEL}": {
                    "free": False,
                    "usd_per_1m_in": _IN_USD,
                    "usd_per_1m_out": _OUT_USD,
                }
            },
            "caps": {"callers": {"cortex": {"daily_usd": 10}}},
        },
    )
    fake_sdk.error = ca.CursorHttpError(429, "slow down", headers={"X-RateLimit-Limit": "100"})
    urls: list[str] = []
    client = _client(vault)
    first = _post(client, _handler(urls), {"role": "reason", "service_id": "cortex"})
    assert first.status_code == 200, first.text
    assert first.json()["provider"] == "groq"
    assert len(fake_sdk.calls) == 1
    urls.clear()
    fake_sdk.error = ca.CursorHttpError(500, "should not be reached")
    second = _post(client, _handler(urls), {"role": "reason", "service_id": "cortex"})
    assert second.status_code == 200
    assert second.json()["provider"] == "groq"
    assert len(fake_sdk.calls) == 1


@pytest.mark.parametrize("flag", [{"local_only": True}, {"strict": True, "model": "grok-4.6"}])
def test_cursor_local_only_never_reaches(
    vault: KeyVault,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    fake_sdk: FakeSdk,
    flag: dict[str, Any],
) -> None:
    monkeypatch.setenv(ca.PROVIDER_FLAG, "1")
    _key(vault, "cursor")
    _policy(tmp_path, monkeypatch, _priced(callers={"cortex": {"daily_usd": 10}}))
    resp = _post(_client(vault), _handler([]), flag)
    assert resp.status_code >= 400
    assert fake_sdk.calls == []
    assert _SECRET not in resp.text


def test_usage_breakdown_aggregates_only(tmp_path: Path) -> None:
    store = UsageStore(db_path=tmp_path / "keys.db")
    store.record(
        UsageEvent(
            identity="loop",
            tier="local",
            model_served="grok-4.6",
            provider="cursor",
            prompt_tokens=1200,
            completion_tokens=80,
            total_tokens=1280,
            status=200,
            latency_ms=40,
            service_id="cortex",
            route_role="reason",
            est_cost_usd=0.00153,
            input_tokens_uncached=300,
            cache_read_tokens=900,
            cache_write_tokens=0,
            reasoning_tokens=30,
            stage="answer",
            question_id="q_99",
            ask_id="ask_1",
            cost_source="estimate",
        )
    )
    store.record(
        UsageEvent(
            identity="loop",
            tier="local",
            model_served="grok-4.6",
            provider="cursor",
            prompt_tokens=200,
            completion_tokens=10,
            total_tokens=210,
            status=200,
            latency_ms=20,
            service_id="cortex",
            route_role="reason",
            est_cost_usd=0.0004,
            input_tokens_uncached=200,
            cache_read_tokens=0,
            cache_write_tokens=0,
            reasoning_tokens=0,
            stage="answer",
            question_id="q_99",
            ask_id="ask_2",
            cost_source="estimate",
        )
    )
    out = store.breakdown(group="model,role,stage,question", since=0.0)
    assert out["ok"] is True
    assert out["group"] == ["model", "role", "stage", "question"]
    assert len(out["rows"]) == 1
    row = out["rows"][0]
    assert row["model"] == "grok-4.6"
    assert row["role"] == "reason"
    assert row["stage"] == "answer"
    assert row["question"] == "q_99"
    assert row["calls"] == 2
    assert row["input_tokens"] == 1400
    assert row["uncached_tokens"] == 500
    assert row["cache_read_tokens"] == 900
    assert row["cache_write_tokens"] == 0
    assert row["output_tokens"] == 90
    assert row["reasoning_tokens"] == 30
    assert row["cache_hit_rate"] == pytest.approx(900 / (900 + 0 + 500))
    blob = json.dumps(out)
    assert "hello" not in blob
    assert "SYS" not in blob
    assert "prompt" not in blob


def test_usage_breakdown_http_has_same_auth(
    vault: KeyVault, tmp_path: Path, monkeypatch: pytest.MonkeyPatch, fake_sdk: FakeSdk
) -> None:
    monkeypatch.setenv(ca.PROVIDER_FLAG, "1")
    _key(vault, "cursor")
    _policy(tmp_path, monkeypatch, _priced(callers={"cortex": {"daily_usd": 10}}))
    client = _client(vault)
    chat = _post(
        client,
        _handler([]),
        {"role": "reason", "service_id": "cortex"},
        headers={"X-OpenVault-Stage": "answer", "X-OpenVault-Question-Id": "q_99"},
    )
    assert chat.status_code == 200, chat.text
    data = client.get("/api/usage/breakdown", params={"group": "model,stage,question", "since": 0})
    assert data.status_code == 200, data.text
    body = data.json()
    assert body["ok"] is True
    assert body["rows"]
    blob = json.dumps(body)
    assert "hello" not in blob
    v1 = client.get(
        "/v1/usage/breakdown",
        params={"group": "model", "since": 0},
        headers=admin_headers(),
    )
    assert v1.status_code == 200
    assert v1.json()["ok"] is True


def test_models_cache_refresh_on_400(
    vault: KeyVault, tmp_path: Path, monkeypatch: pytest.MonkeyPatch, fake_sdk: FakeSdk
) -> None:
    monkeypatch.setenv(ca.PROVIDER_FLAG, "1")
    _key(vault, "cursor")
    _policy(tmp_path, monkeypatch, _priced(callers={"cortex": {"daily_usd": 10}}))
    fake_sdk.error = ca.CursorHttpError(400, "unknown param")
    fake_sdk.fail_n = 1
    gets = 0

    def handler(request: httpx.Request) -> httpx.Response:
        nonlocal gets
        if request.method == "GET" and str(request.url).endswith("/v1/models"):
            gets += 1
            return httpx.Response(200, json=_models_payload())
        return httpx.Response(500, json={"error": {"message": "nope"}})

    before = ca.models_cache().fetch_count
    resp = _post(
        _client(vault),
        handler,
        {"role": "reason", "service_id": "cortex"},
    )
    assert resp.status_code == 200, resp.text
    assert len(fake_sdk.calls) == 2
    assert gets == 1
    assert ca.models_cache().fetch_count == before + 1


def test_composer_effort_through_proxy_is_typed_400(
    vault: KeyVault, tmp_path: Path, monkeypatch: pytest.MonkeyPatch, fake_sdk: FakeSdk
) -> None:
    monkeypatch.setenv(ca.PROVIDER_FLAG, "1")
    _key(vault, "cursor")
    _policy(
        tmp_path,
        monkeypatch,
        _priced(model="composer-2.5", callers={"cortex": {"daily_usd": 10}}),
    )
    resp = _post(
        _client(vault),
        _handler([]),
        {"role": "reason", "service_id": "cortex"},
    )
    assert resp.status_code == 400
    err = resp.json()["error"]
    assert err["type"] == "cursor_model_param_unknown"
    assert err["param"] == "effort"
    assert fake_sdk.calls == []
