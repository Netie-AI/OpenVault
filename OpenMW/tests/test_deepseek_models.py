"""DeepSeek's current model ids, and a tool loop that survives its second step.

No network and no key. The upstream is ``httpx.MockTransport``-style mocks and
every secret is a placeholder string. The facts come from DeepSeek's own pages,
read 2026-12-24:

* https://api-docs.deepseek.com/quick_start/pricing names ``deepseek-flash`` and
  ``deepseek-v4-pro``. ``deepseek-v4-flash`` is an old name, still accepted and
  billed as Flash. Pro costs several times as much.
* https://api-docs.deepseek.com/guides/thinking_mode/: thinking is on by default,
  and a request with ``tools`` that leaves out earlier ``reasoning_content`` is a 400.
"""

from __future__ import annotations

import asyncio
from pathlib import Path
from typing import Any
from unittest.mock import AsyncMock, MagicMock, patch

import pytest
from cryptography.fernet import Fernet

from openmw.openvault.route.breaker import reset_all_circuit_breakers
from openmw.openvault.vault.budget import prepare_hop_body
from openmw.openvault.vault.crypto import Seal
from openmw.openvault.vault.fallback import FallbackManager
from openmw.openvault.vault.providers import (
    MIN_REASONING_BUDGET,
    catalog_contains_model,
    models_for,
    resolve_model,
)
from openmw.openvault.vault.proxy import chat_completions
from openmw.openvault.vault.store import KeyVault

_BASES = {
    "deepseek": "https://api.deepseek.com/v1",
    "groq": "https://api.groq.com/openai/v1",
}
_TOOLS = [{"type": "function", "function": {"name": "find", "parameters": {"type": "object"}}}]
_OFF = {"type": "disabled"}


@pytest.fixture()
def vault(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Any:
    monkeypatch.setenv("OPENVAULT_HOME", str(tmp_path / "home"))
    for name in ("OPENVAULT_LOCAL_BASE_URL", "OPENVAULT_MAX_OUTPUT_TOKENS"):
        monkeypatch.delenv(name, raising=False)
    reset_all_circuit_breakers()
    yield KeyVault(db_path=tmp_path / "keys.db", seal=Seal(Fernet.generate_key()))
    reset_all_circuit_breakers()


def _add(vault: KeyVault, provider: str, priority: int) -> None:
    record = vault.create(
        label=provider,
        provider=provider,
        secret=f"placeholder-{provider}-not-a-key",
        role="primary",
        priority=priority,
        base_url=_BASES[provider],
    )
    vault.set_precheck(record.id, status="ok", latency_ms=5.0, error=None)


def _reply(status: int = 200, text: str = "") -> MagicMock:
    resp = MagicMock()
    resp.status_code = status
    resp.text = text
    resp.headers = {}
    resp.json = MagicMock(
        return_value={"choices": [{"message": {"role": "assistant", "content": "ok"}}]}
    )
    return resp


def _send(vault: KeyVault, body: dict[str, Any], *replies: MagicMock) -> list[tuple[str, Any]]:
    """What went upstream, in order: (url, body)."""
    sent: list[tuple[str, Any]] = []
    left = list(replies or (_reply(),))

    async def post(url: str, **kwargs: Any) -> MagicMock:
        sent.append((url, dict(kwargs.get("json") or {})))
        return left.pop(0)

    mock = MagicMock()
    mock.post = AsyncMock(side_effect=post)
    mock.__aenter__ = AsyncMock(return_value=mock)
    mock.__aexit__ = AsyncMock(return_value=None)
    mock.aclose = AsyncMock(return_value=None)
    asked = {"messages": [{"role": "user", "content": "hello"}], **body}
    with patch("openmw.openvault.vault.proxy.httpx.AsyncClient", return_value=mock):
        status, _data = asyncio.run(chat_completions(vault, FallbackManager(vault), asked))
    assert status == 200
    return sent


# --- the ids -----------------------------------------------------------------


@pytest.mark.parametrize("model", ["deepseek-flash", "deepseek-v4-pro", "deepseek-v4-flash"])
def test_a_named_deepseek_model_is_the_one_that_is_sent(vault: KeyVault, model: str) -> None:
    """Before ``deepseek-flash`` was listed, asking for it was served by Pro."""
    _add(vault, "deepseek", 0)
    assert catalog_contains_model(model)
    assert [b["model"] for _, b in _send(vault, {"model": model})] == [model]


def test_an_id_the_list_does_not_know_falls_back_to_the_cheap_model() -> None:
    assert models_for("deepseek")[0] == "deepseek-flash"
    assert resolve_model("deepseek", "deepseek-something-new") == "deepseek-flash"


def test_flash_gets_the_floor_of_a_model_that_thinks() -> None:
    decision = prepare_hop_body(
        {"model": "deepseek-flash", "messages": [], "max_tokens": 32},
        provider="deepseek",
        model="deepseek-flash",
    )
    assert decision.body is not None
    assert decision.body["max_tokens"] == MIN_REASONING_BUDGET


# --- thinking and tools ------------------------------------------------------


@pytest.mark.parametrize("asked", ["auto", "deepseek-flash"])
def test_a_tool_loop_that_sends_no_reasoning_back_runs_without_thinking(
    vault: KeyVault, asked: str
) -> None:
    _add(vault, "deepseek", 0)
    ((_, body),) = _send(vault, {"model": asked, "tools": _TOOLS})
    assert body["thinking"] == _OFF


@pytest.mark.parametrize(
    "extra",
    [
        {},
        {"tools": _TOOLS, "thinking": {"type": "enabled"}},
        {"tools": _TOOLS, "reasoning_effort": "high"},
        {
            "tools": _TOOLS,
            "messages": [
                {"role": "user", "content": "hello"},
                {"role": "assistant", "content": "hi", "reasoning_content": "a greeting"},
                {"role": "user", "content": "again"},
            ],
        },
    ],
    ids=["no tools", "asked for it", "asked for an effort", "sends it back"],
)
def test_a_caller_that_handles_thinking_itself_is_left_alone(
    vault: KeyVault, extra: dict[str, Any]
) -> None:
    _add(vault, "deepseek", 0)
    ((_, body),) = _send(vault, {"model": "deepseek-flash", **extra})
    assert body.get("thinking") == extra.get("thinking")
    if "messages" in extra:
        assert body["messages"] == extra["messages"]


def test_deepseeks_own_fields_do_not_follow_the_walk_to_another_provider(vault: KeyVault) -> None:
    _add(vault, "deepseek", 0)
    _add(vault, "groq", 1)
    turns = [
        {"role": "user", "content": "hello"},
        {"role": "assistant", "content": "hi", "reasoning_content": "a greeting"},
        {"role": "user", "content": "again"},
    ]
    asked = {"model": "deepseek-flash", "tools": _TOOLS, "thinking": _OFF, "messages": turns}
    first, second = _send(vault, asked, _reply(503, "overloaded"), _reply())
    assert first[0].startswith(_BASES["deepseek"]) and first[1]["thinking"] == _OFF
    assert first[1]["messages"] == turns
    assert second[0].startswith(_BASES["groq"])
    assert "thinking" not in second[1]
    assert all("reasoning_content" not in m for m in second[1]["messages"])
    assert [m["content"] for m in second[1]["messages"]] == ["hello", "hi", "again"]


def test_a_field_named_thinking_for_another_model_is_forwarded_as_sent(vault: KeyVault) -> None:
    _add(vault, "groq", 0)
    ((_, body),) = _send(vault, {"model": "openai/gpt-oss-120b", "thinking": {"type": "enabled"}})
    assert body["thinking"] == {"type": "enabled"}
