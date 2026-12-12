"""Gateway hot-path caching: WAL pool, policy mtime, key lookup, shared HTTP client."""

from __future__ import annotations

import asyncio
import json
import os
from pathlib import Path
from typing import Any
from unittest.mock import AsyncMock, MagicMock, patch

import pytest
from cryptography.fernet import Fernet

from openmw.openvault.vault.api_keys import ApiKeyStore
from openmw.openvault.vault.crypto import Seal
from openmw.openvault.vault.fallback import FallbackManager
from openmw.openvault.vault.proxy import (
    chat_completions,
    drop_upstream_client,
    get_upstream_client,
)
from openmw.openvault.vault.route_policy import (
    POLICY_ENV,
    RoutePolicyError,
    load_route_policy,
    reset_policy_cache,
)
from openmw.openvault.vault.sqlite_pool import (
    close_pooled_connections,
    connect_keys_db,
    journal_mode,
)
from openmw.openvault.vault.store import KeyVault


def test_keys_db_opens_in_wal_and_reuses_connection(tmp_path: Path) -> None:
    db = tmp_path / "keys.db"
    first = connect_keys_db(db)
    second = connect_keys_db(db)
    assert first is second
    assert journal_mode(db) == "wal"
    first.execute("CREATE TABLE IF NOT EXISTS t (id INTEGER)")
    first.execute("INSERT INTO t (id) VALUES (1)")
    first.commit()
    assert second.execute("SELECT id FROM t").fetchone()[0] == 1
    close_pooled_connections()
    third = connect_keys_db(db)
    assert third is not first
    close_pooled_connections()


def test_policy_cache_reloads_when_override_changes(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    path = tmp_path / "route_policy.override.json"
    path.write_text(
        json.dumps({"roles": {"sql": [{"provider": "groq", "model": "a"}]}}),
        encoding="utf-8",
    )
    monkeypatch.setenv(POLICY_ENV, str(path))
    reset_policy_cache()
    first = load_route_policy()
    second = load_route_policy()
    assert first is second
    path.write_text(
        json.dumps({"roles": {"sql": [{"provider": "groq", "model": "b"}]}}),
        encoding="utf-8",
    )
    os.utime(path, None)
    third = load_route_policy()
    assert third is not first
    assert third.hops_for("sql")[0].model == "b"


def test_policy_cache_does_not_stick_a_bad_file_after_fix(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    path = tmp_path / "route_policy.override.json"
    path.write_text("{", encoding="utf-8")
    monkeypatch.setenv(POLICY_ENV, str(path))
    reset_policy_cache()
    with pytest.raises(RoutePolicyError):
        load_route_policy()
    path.write_text("{}", encoding="utf-8")
    os.utime(path, None)
    policy = load_route_policy()
    assert policy.hops_for("sql")


def test_issued_key_cache_drops_on_revoke(tmp_path: Path) -> None:
    store = ApiKeyStore(db_path=tmp_path / "keys.db")
    _record, token = store.issue(label="perf-cache", tier="free")
    first = store.verify(token)
    second = store.verify(token)
    assert first is not None
    assert second is not None
    assert first.key_id == second.key_id
    assert store.revoke(first.key_id) is True
    assert store.verify(token) is None


def test_issued_key_cache_drops_on_tier_change(tmp_path: Path) -> None:
    store = ApiKeyStore(db_path=tmp_path / "keys.db")
    record, token = store.issue(label="perf-tier", tier="free")
    assert store.verify(token) is not None
    updated = store.set_tier(record.key_id, "pro")
    assert updated.tier == "pro"
    again = store.verify(token)
    assert again is not None
    assert again.tier == "pro"


def test_vault_list_and_secret_cache_invalidate(tmp_path: Path) -> None:
    vault = KeyVault(db_path=tmp_path / "keys.db", seal=Seal(Fernet.generate_key()))
    rec = vault.create(
        label="perf-key",
        provider="groq",
        secret="sk-test-perf-cache-aaaa",
        role="primary",
        priority=1,
        base_url="https://example.invalid/v1",
    )
    listed = vault.list_keys()
    again = vault.list_keys()
    assert listed[0].id == rec.id
    assert again[0].id == rec.id
    assert vault.get_secret(rec.id) == "sk-test-perf-cache-aaaa"
    assert vault.get_secret(rec.id) == "sk-test-perf-cache-aaaa"
    vault.update(rec.id, secret="sk-test-perf-cache-bbbb")
    assert vault.get_secret(rec.id) == "sk-test-perf-cache-bbbb"
    vault.delete(rec.id)
    assert vault.list_keys() == []
    assert vault.get_secret(rec.id) is None


def test_shared_upstream_client_reused_across_chat_calls(tmp_path: Path) -> None:
    drop_upstream_client()
    vault = KeyVault(db_path=tmp_path / "keys.db", seal=Seal(Fernet.generate_key()))
    rec = vault.create(
        label="groq",
        provider="groq",
        secret="sk-test-perf-client-aaaa",
        role="free",
        priority=1,
        base_url="https://example.invalid/v1",
    )
    vault.set_precheck(rec.id, status="ok", latency_ms=1.0, error=None)
    resp = MagicMock()
    resp.status_code = 200
    resp.text = "{}"
    resp.headers = {}
    resp.json = MagicMock(
        return_value={
            "id": "perf",
            "choices": [],
            "usage": {"prompt_tokens": 1, "completion_tokens": 1, "total_tokens": 2},
        }
    )
    mock = MagicMock()
    mock.post = AsyncMock(return_value=resp)
    mock.__aenter__ = AsyncMock(return_value=mock)
    mock.__aexit__ = AsyncMock(return_value=None)
    mock.is_closed = False
    body: dict[str, Any] = {
        "model": "openai/gpt-oss-120b",
        "messages": [{"role": "user", "content": "hi"}],
    }
    constructed: list[int] = []

    def factory(*_args: Any, **_kwargs: Any) -> MagicMock:
        constructed.append(1)
        return mock

    with patch("openmw.openvault.vault.proxy.httpx.AsyncClient", factory):
        first = asyncio.run(chat_completions(vault, FallbackManager(vault), body))
        second = asyncio.run(chat_completions(vault, FallbackManager(vault), body))
    drop_upstream_client()
    assert first[0] == 200
    assert second[0] == 200
    assert len(constructed) == 1


def test_get_upstream_client_returns_same_instance() -> None:
    drop_upstream_client()
    mock = MagicMock()
    mock.is_closed = False
    mock.aclose = AsyncMock()
    with patch("openmw.openvault.vault.proxy.httpx.AsyncClient", return_value=mock):
        first = asyncio.run(get_upstream_client(30.0))
        second = asyncio.run(get_upstream_client(60.0))
    drop_upstream_client()
    assert first is mock
    assert second is mock
