"""Cited context windows: unknown stays open, a cited window can refuse, env wins."""

from __future__ import annotations

import json

import pytest

from openmw.openvault.vault.budget import context_window_for, prepare_hop_body
from openmw.openvault.vault.providers import (
    CITED_CONTEXT_WINDOWS,
    PROVIDER_CATALOG,
    get_provider,
)

_GROQ_MODEL = "openai/gpt-oss-120b"


def _long_prompt(tokens: int) -> dict[str, object]:
    """A user message whose 4-chars-per-token estimate is ``tokens``."""
    return {"messages": [{"role": "user", "content": "x" * (tokens * 4)}]}


def test_zero_does_not_refuse(monkeypatch: pytest.MonkeyPatch) -> None:
    """An uncited model on a provider that has other cited windows stays open."""
    monkeypatch.delenv("OPENVAULT_CONTEXT_WINDOWS", raising=False)
    provider = "together"
    model = "openai/gpt-oss-120b"
    assert (provider, model) not in CITED_CONTEXT_WINDOWS
    assert context_window_for(provider, model) == 0
    spec = get_provider(provider)
    assert spec is not None and spec.context_window == 0

    decision = prepare_hop_body(_long_prompt(300_000), provider=provider, model=model)
    assert decision.body is not None
    assert decision.context_exceeded is False
    assert decision.refusal == ""


def test_cited_window_refuses_a_longer_prompt(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("OPENVAULT_CONTEXT_WINDOWS", raising=False)
    window = context_window_for("groq", _GROQ_MODEL)
    assert window == CITED_CONTEXT_WINDOWS[("groq", _GROQ_MODEL)]
    assert window == 131_072

    fits = prepare_hop_body(
        {"messages": [{"role": "user", "content": "hi"}]},
        provider="groq",
        model=_GROQ_MODEL,
    )
    assert fits.body is not None
    assert fits.context_exceeded is False

    over = prepare_hop_body(_long_prompt(window), provider="groq", model=_GROQ_MODEL)
    assert over.body is None
    assert over.context_exceeded is True
    assert str(window) in over.refusal


def test_env_override_beats_the_table(monkeypatch: pytest.MonkeyPatch) -> None:
    window = CITED_CONTEXT_WINDOWS[("groq", _GROQ_MODEL)]
    monkeypatch.setenv(
        "OPENVAULT_CONTEXT_WINDOWS",
        json.dumps({f"groq/{_GROQ_MODEL}": window + 10_000}),
    )
    allowed = prepare_hop_body(_long_prompt(window), provider="groq", model=_GROQ_MODEL)
    assert allowed.body is not None
    assert allowed.context_exceeded is False
    assert context_window_for("groq", _GROQ_MODEL) == window + 10_000

    monkeypatch.setenv(
        "OPENVAULT_CONTEXT_WINDOWS",
        json.dumps({f"groq/{_GROQ_MODEL}": 64}),
    )
    # 100 tokens fits the cited 131,072 window and does not fit the override.
    refused = prepare_hop_body(_long_prompt(100), provider="groq", model=_GROQ_MODEL)
    assert refused.body is None
    assert refused.context_exceeded is True
    assert context_window_for("groq", _GROQ_MODEL) == 64


def test_cited_rows_are_catalog_models_and_the_rest_stay_unknown(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.delenv("OPENVAULT_CONTEXT_WINDOWS", raising=False)
    for spec in PROVIDER_CATALOG:
        assert spec.context_window == 0
        for model in spec.chat_models:
            got = context_window_for(spec.id, model)
            cited = CITED_CONTEXT_WINDOWS.get((spec.id, model), 0)
            assert got == cited
            if cited:
                assert cited > 0
                assert model in spec.chat_models
    for provider, model in CITED_CONTEXT_WINDOWS:
        spec = get_provider(provider)
        assert spec is not None
        assert model in spec.chat_models
        assert CITED_CONTEXT_WINDOWS[(provider, model)] > 0


def test_request_cap_below_the_floor_is_not_a_context_refusal(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A cited window must not turn a token-cap skip into a 400."""
    monkeypatch.delenv("OPENVAULT_CONTEXT_WINDOWS", raising=False)
    decision = prepare_hop_body(
        {"messages": [{"role": "user", "content": "hello"}], "max_tokens": 32},
        provider="groq",
        model=_GROQ_MODEL,
        request_cap=64,
    )
    assert decision.body is None
    assert decision.context_exceeded is False
    assert "needs at least" in decision.refusal


def test_floor_that_does_not_fit_the_window_is_a_context_refusal(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.delenv("OPENVAULT_CONTEXT_WINDOWS", raising=False)
    window = context_window_for("groq", _GROQ_MODEL)
    decision = prepare_hop_body(
        {"messages": [{"role": "user", "content": "hello"}], "max_tokens": 32},
        provider="groq",
        model=_GROQ_MODEL,
        prompt_tokens=window - 100,
    )
    assert decision.body is None
    assert decision.context_exceeded is True
