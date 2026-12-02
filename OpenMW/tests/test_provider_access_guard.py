"""PROVIDER-ACCESS-01: the route policy can close a provider to every caller but listed keys.

Founder rule 2026-12-02: no Claude API use by DMS, Cortex or lane callers, while
a key the founder holds keeps access. ``provider_access`` in the route policy is
the switch. Only an issued OpenVault key id unlocks a closed provider; a
loopback ``service_id`` is the caller's own claim and never does. Every
assertion reads the HTTP response the caller gets and the upstream calls made.
"""

from __future__ import annotations

from pathlib import Path
from typing import Any

import pytest
from conftest import issue_key
from test_anthropic_optin_wire import (  # noqa: F401 (fixtures)
    _ANTHROPIC_URL,
    _SONNET,
    _claude_ok,
    _clean,
    _client,
    _key,
    _openai_ok,
    _optin_policy,
    _policy,
    _post,
    _Recorder,
    vault,
)

from openmw.openvault.vault.route_policy import (
    PROVIDER_RESTRICTED_TYPE,
    RoutePolicyError,
    load_route_policy,
)
from openmw.openvault.vault.store import KeyVault

_GROQ_MODEL = "openai/gpt-oss-20b"


def _closed(claude_id: str, allowed: list[str]) -> dict[str, Any]:
    doc = _optin_policy(claude_id)
    doc["provider_access"] = {"anthropic": allowed}
    return doc


def _refused(resp: Any) -> dict[str, Any]:
    assert resp.status_code == 402, resp.text
    err = resp.json()["error"]
    assert err["type"] == PROVIDER_RESTRICTED_TYPE
    assert err["reason"] == "provider_restricted"
    assert err["cap"] == "provider_access"
    assert "anthropic is restricted" in err["message"]
    return err


@pytest.mark.parametrize("allowed", [[], ["k_founder_only"]])
def test_loopback_service_cannot_reach_a_closed_provider(
    vault: KeyVault,  # noqa: F811
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    allowed: list[str],
) -> None:
    claude = _key(vault, "anthropic")
    _policy(tmp_path, monkeypatch, _closed(claude.id, allowed))
    rec = _Recorder()
    resp = _post(_client(vault), rec, {"role": "escalate", "service_id": "dms"})
    _refused(resp)
    assert rec.urls == []


def test_a_service_id_that_names_the_listed_key_does_not_unlock_it(
    vault: KeyVault,  # noqa: F811
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    claude = _key(vault, "anthropic")
    _policy(tmp_path, monkeypatch, _closed(claude.id, ["k_founder_only"]))
    rec = _Recorder()
    resp = _post(_client(vault), rec, {"role": "escalate", "service_id": "k_founder_only"})
    _refused(resp)
    assert rec.urls == []


def test_the_listed_key_is_served_and_an_unlisted_key_is_refused(
    vault: KeyVault,  # noqa: F811
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    claude = _key(vault, "anthropic")
    client = _client(vault)
    founder_id, founder = issue_key(client, label="founder")
    _lane_id, lane = issue_key(client, label="lane")
    _policy(tmp_path, monkeypatch, _closed(claude.id, [founder_id]))
    payload = {
        "model": "auto",
        "role": "escalate",
        "messages": [{"role": "user", "content": "hello"}],
    }

    rec = _Recorder(_claude_ok("claude says hi"))
    with pytest.MonkeyPatch.context() as mp:
        mp.setattr("openmw.openvault.vault.proxy.httpx.AsyncClient", lambda *a, **k: rec.mock)
        served = client.post("/v1/chat/completions", json=payload, headers=founder)
        refused = client.post("/v1/chat/completions", json=payload, headers=lane)

    assert served.status_code == 200, served.text
    assert served.json()["choices"][0]["message"]["content"] == "claude says hi"
    assert served.json()["served_provider"] == "anthropic"
    _refused(refused)
    assert rec.urls == [_ANTHROPIC_URL]


def test_a_closed_provider_falls_through_to_the_next_hop(
    vault: KeyVault,  # noqa: F811
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    claude = _key(vault, "anthropic")
    _key(vault, "groq", priority=1)
    doc = _closed(claude.id, [])
    doc["roles"]["sql"] = [
        {"provider": "anthropic", "model": _SONNET},
        {"provider": "groq", "model": _GROQ_MODEL},
    ]
    _policy(tmp_path, monkeypatch, doc)
    rec = _Recorder(_openai_ok(_GROQ_MODEL))
    resp = _post(_client(vault), rec, {"role": "sql", "service_id": "cortex"})
    assert resp.status_code == 200, resp.text
    assert resp.json()["choices"][0]["message"]["content"] == "ok"
    assert resp.json()["served_provider"] == "groq"
    assert rec.anthropic_calls == 0


def test_without_provider_access_the_capped_opt_in_still_serves(
    vault: KeyVault,  # noqa: F811
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    claude = _key(vault, "anthropic")
    _policy(tmp_path, monkeypatch, _optin_policy(claude.id))
    rec = _Recorder(_claude_ok("claude says hi"))
    resp = _post(_client(vault), rec, {"role": "escalate", "service_id": "cortex"})
    assert resp.status_code == 200, resp.text
    assert rec.urls == [_ANTHROPIC_URL]


@pytest.mark.parametrize(
    "raw",
    [["k1"], {"anthropic": "k1"}, {"anthropic": [1]}, {"anthropic": [""]}],
)
def test_a_malformed_provider_access_is_refused(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, raw: Any
) -> None:
    _policy(tmp_path, monkeypatch, {"provider_access": raw})
    with pytest.raises(RoutePolicyError, match="provider_access"):
        load_route_policy()
