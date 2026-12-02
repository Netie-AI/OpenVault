"""Anthropic prompt cache: keep caller breakpoints, usage split, cache prices.

Must fail on current main: the adapter strips ``cache_control``, the usage
object has no cache split, and the ledger has no cache columns.
"""

from __future__ import annotations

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
from openmw.openvault.vault.crypto import Seal
from openmw.openvault.vault.route_policy import POLICY_ENV, ModelPrice, reset_pending
from openmw.openvault.vault.store import KeyVault
from openmw.openvault.vault.usage_store import HopTrace, UsageStore

_SECRET = "sk-ant-api03-PLACEHOLDERPLACEHOLDER0123456789"
_MODEL = "claude-sonnet-5-5"
_EPHEMERAL = {"type": "ephemeral"}

# Byte-identical to to_anthropic_body on main with OV_PROMPT_CACHE unset.
_GOLDEN_DEFAULT = (
    '{"max_tokens":4096,"messages":[{"content":"q1","role":"user"}],'
    '"model":"claude-sonnet-5-5","system":"be terse"}'
)


@pytest.fixture(autouse=True)
def _clean(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("OV_PROMPT_CACHE", raising=False)
    monkeypatch.delenv(POLICY_ENV, raising=False)
    reset_all_circuit_breakers()
    reset_pending()
    yield
    reset_all_circuit_breakers()
    reset_pending()


@pytest.fixture()
def vault(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> KeyVault:
    monkeypatch.setenv("OPENVAULT_HOME", str(tmp_path / "home"))
    return KeyVault(db_path=tmp_path / "keys.db", seal=Seal(Fernet.generate_key()))


def _body(**over: Any) -> dict[str, Any]:
    base: dict[str, Any] = {
        "model": _MODEL,
        "messages": [{"role": "user", "content": "hi"}],
    }
    base.update(over)
    return base


def _default_flag_body() -> dict[str, Any]:
    return {
        "model": _MODEL,
        "messages": [
            {"role": "system", "content": "be terse"},
            {"role": "user", "content": "q1"},
        ],
    }


def _dumps(body: dict[str, Any]) -> str:
    return json.dumps(body, sort_keys=True, separators=(",", ":"))


def test_cache_control_on_system_message_reaches_upstream() -> None:
    out = am.to_anthropic_body(
        _body(
            messages=[
                {
                    "role": "system",
                    "content": "stable catalog",
                    "cache_control": {"type": "ephemeral"},
                },
                {"role": "user", "content": "question"},
            ]
        )
    )
    assert isinstance(out["system"], list)
    assert out["system"][0]["type"] == "text"
    assert out["system"][0]["text"] == "stable catalog"
    assert out["system"][0]["cache_control"] == _EPHEMERAL


def test_cache_control_on_user_part_kept_as_block() -> None:
    out = am.to_anthropic_body(
        _body(
            messages=[
                {
                    "role": "user",
                    "content": [
                        {"type": "text", "text": "A", "cache_control": {"type": "ephemeral"}},
                        {"type": "text", "text": "B"},
                    ],
                }
            ]
        )
    )
    content = out["messages"][0]["content"]
    assert isinstance(content, list)
    assert len(content) == 2
    assert content[0] == {
        "type": "text",
        "text": "A",
        "cache_control": _EPHEMERAL,
    }
    assert content[1] == {"type": "text", "text": "B"}
    assert "cache_control" not in content[1]


def test_json_instruction_after_breakpoint() -> None:
    out = am.to_anthropic_body(
        _body(
            messages=[
                {
                    "role": "system",
                    "content": "catalog",
                    "cache_control": {"type": "ephemeral"},
                },
                {"role": "user", "content": "q"},
            ],
            response_format={"type": "json_object"},
        )
    )
    system = out["system"]
    assert isinstance(system, list)
    assert system[0]["cache_control"] == _EPHEMERAL
    assert "valid JSON object" in system[-1]["text"]
    assert "cache_control" not in system[-1]
    assert system[0]["text"] == "catalog"


def test_default_breakpoint_flag(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("OV_PROMPT_CACHE", raising=False)
    assert _dumps(am.to_anthropic_body(_default_flag_body())) == _GOLDEN_DEFAULT

    monkeypatch.setenv("OV_PROMPT_CACHE", "true")
    assert _dumps(am.to_anthropic_body(_default_flag_body())) == _GOLDEN_DEFAULT

    monkeypatch.setenv("OV_PROMPT_CACHE", "1")
    out = am.to_anthropic_body(_default_flag_body())
    assert "cache_control" not in out
    system = out["system"]
    assert isinstance(system, list)
    assert system[-1]["cache_control"] == _EPHEMERAL
    last = out["messages"][-1]
    if isinstance(last["content"], str):
        pass
    else:
        assert "cache_control" not in last["content"][-1]

    # First user part marked x-openvault-stable is the breakpoint, not system.
    stable_body = _body(
        messages=[
            {"role": "system", "content": "be terse"},
            {
                "role": "user",
                "content": [
                    {"type": "text", "text": "catalog", "x-openvault-stable": True},
                    {"type": "text", "text": "question"},
                ],
            },
        ]
    )
    marked = am.to_anthropic_body(stable_body)
    assert "cache_control" not in marked
    assert "cache_control" not in (marked["system"] if isinstance(marked["system"], str) else {})
    if isinstance(marked["system"], list):
        assert all("cache_control" not in b for b in marked["system"])
    content = marked["messages"][0]["content"]
    assert isinstance(content, list)
    assert content[0]["cache_control"] == _EPHEMERAL
    assert "x-openvault-stable" not in content[0]
    assert "cache_control" not in content[1]


def test_no_top_level_cache_control(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("OV_PROMPT_CACHE", "1")
    bodies = [
        am.to_anthropic_body(_default_flag_body()),
        am.to_anthropic_body(
            _body(
                messages=[
                    {
                        "role": "system",
                        "content": "s",
                        "cache_control": {"type": "ephemeral"},
                    },
                    {"role": "user", "content": "q"},
                ]
            )
        ),
        am.to_anthropic_body(_body()),
    ]
    for out in bodies:
        assert "cache_control" not in out


def test_usage_split_kept(vault: KeyVault, tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    mapped = am.from_anthropic_response(
        {
            "id": "msg_cache",
            "model": _MODEL,
            "content": [{"type": "text", "text": "ok"}],
            "stop_reason": "end_turn",
            "usage": {
                "input_tokens": 50,
                "cache_creation_input_tokens": 0,
                "cache_read_input_tokens": 1800,
                "output_tokens": 20,
            },
        }
    )
    usage = mapped["usage"]
    assert usage["prompt_tokens"] == 1850
    assert usage["prompt_tokens_details"]["cached_tokens"] == 1800
    assert usage["input_tokens_uncached"] == 50
    assert usage["cache_read_input_tokens"] == 1800
    assert usage["cache_creation_input_tokens"] == 0

    record = vault.create(
        label="anthropic",
        provider="anthropic",
        secret=_SECRET,
        role="primary",
        base_url="https://api.anthropic.com",
    )
    vault.set_precheck(record.id, status="ok", latency_ms=1.0, error=None)
    policy = tmp_path / "route_policy.override.json"
    policy.write_text(
        json.dumps(
            {
                "roles": {"sql": [{"provider": "anthropic", "model": _MODEL}]},
                "models": {
                    f"anthropic/{_MODEL}": {
                        "free": False,
                        "usd_per_1m_in": 2,
                        "usd_per_1m_out": 10,
                    }
                },
                "caps": {"callers": {"cortex": {"daily_usd": 10}}},
            }
        ),
        encoding="utf-8",
    )
    monkeypatch.setenv(POLICY_ENV, str(policy))

    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(
            200,
            json={
                "id": "msg_cache",
                "type": "message",
                "role": "assistant",
                "model": _MODEL,
                "content": [{"type": "text", "text": "ok"}],
                "stop_reason": "end_turn",
                "usage": {
                    "input_tokens": 50,
                    "cache_creation_input_tokens": 0,
                    "cache_read_input_tokens": 1800,
                    "output_tokens": 20,
                },
            },
        )

    app = create_app(
        vault=vault,
        mock_health=True,
        enable_precheck_loop=False,
        cortex_url="http://127.0.0.1:9",
    )
    client = TestClient(app, client=("127.0.0.1", 5555))
    transport = httpx.MockTransport(handler)
    real = httpx.AsyncClient

    def factory(*_args: Any, **kwargs: Any) -> httpx.AsyncClient:
        kwargs["transport"] = transport
        return real(**kwargs)

    with patch("openmw.openvault.vault.proxy.httpx.AsyncClient", factory):
        resp = client.post(
            "/v1/chat/completions",
            json={
                "role": "sql",
                "service_id": "cortex",
                "messages": [{"role": "user", "content": "q"}],
            },
        )
    assert resp.status_code == 200, resp.text
    hop_usage = resp.json()["usage"]
    assert hop_usage["prompt_tokens"] == 1850
    assert hop_usage["prompt_tokens_details"]["cached_tokens"] == 1800
    assert hop_usage["input_tokens_uncached"] == 50
    row = UsageStore().events()[-1]
    assert row["cache_read_tokens"] == 1800
    assert row["input_tokens_uncached"] == 50
    assert row["cache_write_tokens"] == 0


def test_cost_prices_cache_reads() -> None:
    usage = am.from_anthropic_response(
        {
            "id": "msg_cache",
            "model": _MODEL,
            "content": [{"type": "text", "text": "ok"}],
            "stop_reason": "end_turn",
            "usage": {
                "input_tokens": 50,
                "cache_creation_input_tokens": 0,
                "cache_read_input_tokens": 1800,
                "output_tokens": 20,
            },
        }
    )["usage"]
    tokens_in = usage["prompt_tokens"]
    tokens_out = usage["completion_tokens"]
    cache_read = usage["cache_read_input_tokens"]
    cache_write = usage["cache_creation_input_tokens"]
    today = ModelPrice(False, 2.0, 10.0)
    today_usd = round((1850 * 2.0 + 20 * 10.0) / 1_000_000.0, 8)
    assert today.cost(tokens_in, tokens_out) == today_usd
    assert today.cost(tokens_in, tokens_out, cache_read=cache_read, cache_write=cache_write) == (
        today_usd
    )
    priced = ModelPrice(
        False,
        2.0,
        10.0,
        usd_per_1m_cache_read=0.10,
        usd_per_1m_cache_write=2.5,
    )
    cached_usd = round((50 * 2.0 + 1800 * 0.10 + 20 * 10.0) / 1_000_000.0, 8)
    assert priced.cost(tokens_in, tokens_out, cache_read=cache_read, cache_write=cache_write) == (
        cached_usd
    )


def test_bad_cache_control_typed_400() -> None:
    with pytest.raises(am.UnsupportedRequestError):
        am.to_anthropic_body(
            _body(
                messages=[
                    {
                        "role": "system",
                        "content": "s",
                        "cache_control": {"type": "persistent"},
                    },
                    {"role": "user", "content": "q"},
                ]
            )
        )
    bad_ttl = {
        "role": "user",
        "content": [
            {
                "type": "text",
                "text": "A",
                "cache_control": {"type": "ephemeral", "ttl": "2h"},
            }
        ],
    }
    refused = am.refusal_for(_body(messages=[bad_ttl]))
    assert refused is not None
    status, body = refused
    assert status == 400
    assert body["error"]["type"] == "openvault_anthropic_unsupported"


def test_more_than_four_breakpoints_trimmed() -> None:
    messages: list[dict[str, Any]] = [
        {"role": "system", "content": f"s{i}", "cache_control": {"type": "ephemeral"}}
        for i in range(5)
    ]
    messages.append({"role": "user", "content": "q"})
    trace = HopTrace()
    out = am.to_anthropic_body(_body(messages=messages), trace=trace)
    system = out["system"]
    assert isinstance(system, list)
    marked = [b for b in system if isinstance(b, dict) and "cache_control" in b]
    assert len(marked) == 4
    assert [b["text"] for b in marked] == ["s0", "s1", "s2", "s3"]
    assert "cache_control" not in system[4]
    assert system[4]["text"] == "s4"
    assert trace.cache_breakpoints_dropped == 1
