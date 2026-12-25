"""OV-DEV-TEST-MODE fast lookups: cached in memory, refreshed on change.

Counted, not timed: a cache that "seems faster" proves nothing. These tests
count the store reads and writes the gateway makes, and prove that a revoke,
a tier change from another process, and a policy edit each apply on the very
next request.
"""

from __future__ import annotations

import contextlib
import json
import sqlite3
import time
from pathlib import Path

import pytest
from fastapi.testclient import TestClient
from ov_dev_support import CHAT, add_upstream_key, enter_dev_env, mocked_upstream

from openmw.openvault.app import create_app
from openmw.openvault.budget_lease import dev_admin_headers
from openmw.openvault.dev_mode import open_dev_vault
from openmw.openvault.vault import route_policy as route_policy_mod
from openmw.openvault.vault.api_keys import ApiKeyRecord, ApiKeyStore, generation_path
from openmw.openvault.vault.lookup_cache import (
    CachingApiKeyStore,
    RoutePolicyCache,
    configured_ttl_s,
    lookup_cache_enabled,
)
from openmw.openvault.vault.route_policy import RoutePolicy


@pytest.fixture
def dev_client(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> TestClient:
    enter_dev_env(tmp_path, monkeypatch)
    app = create_app(
        vault=open_dev_vault(),
        mock_health=True,
        enable_precheck_loop=False,
        cortex_url="http://127.0.0.1:9",
    )
    client = TestClient(app, client=("127.0.0.1", 5555))
    add_upstream_key(client)
    return client


def _issue(client: TestClient, home: Path, tier: str = "pro") -> tuple[str, dict[str, str]]:
    resp = client.post(
        "/api/apikeys", json={"label": "cache-test", "tier": tier}, headers=dev_admin_headers(home)
    )
    assert resp.status_code == 200, resp.text
    body = resp.json()
    return body["key"]["key_id"], {"Authorization": f"Bearer {body['token']}"}


def _chat(client: TestClient, headers: dict[str, str]) -> int:
    return client.post("/v1/chat/completions", json=CHAT, headers=headers).status_code


class _Counting(ApiKeyStore):
    """The uncached store with its reads and writes counted."""

    def __init__(self, db_path: Path) -> None:
        super().__init__(db_path)
        self.verifies = 0
        self.touches = 0

    def verify(self, token: str) -> ApiKeyRecord | None:
        self.verifies += 1
        return super().verify(token)

    def touch(self, key_id: str, *, when: float | None = None) -> None:
        self.touches += 1
        super().touch(key_id, when=when)


class TestFlag:
    def test_off_by_default(self, monkeypatch: pytest.MonkeyPatch) -> None:
        monkeypatch.delenv("OPENVAULT_LOOKUP_CACHE", raising=False)
        monkeypatch.delenv("OPENVAULT_DEV_MODE", raising=False)
        assert lookup_cache_enabled() is False

    @pytest.mark.parametrize("value", ["true", "yes", "on", "0", " 1"])
    def test_only_the_digit_one_turns_it_on(
        self, value: str, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        monkeypatch.delenv("OPENVAULT_DEV_MODE", raising=False)
        monkeypatch.setenv("OPENVAULT_LOOKUP_CACHE", value)
        assert lookup_cache_enabled() is False

    def test_explicit_flag_and_dev_mode_turn_it_on(self, monkeypatch: pytest.MonkeyPatch) -> None:
        monkeypatch.delenv("OPENVAULT_DEV_MODE", raising=False)
        monkeypatch.setenv("OPENVAULT_LOOKUP_CACHE", "1")
        assert lookup_cache_enabled() is True
        monkeypatch.delenv("OPENVAULT_LOOKUP_CACHE")
        monkeypatch.setenv("OPENVAULT_DEV_MODE", "1")
        assert lookup_cache_enabled() is True

    @pytest.mark.parametrize(
        ("raw", "expected"), [("", 30.0), ("5", 5.0), ("x", 30.0), ("-1", 30.0)]
    )
    def test_ttl_env(self, raw: str, expected: float, monkeypatch: pytest.MonkeyPatch) -> None:
        monkeypatch.setenv("OPENVAULT_LOOKUP_CACHE_TTL_S", raw)
        assert configured_ttl_s() == expected


class TestTokenCache:
    def test_repeat_calls_hit_memory_not_the_store(
        self, dev_client: TestClient, tmp_path: Path
    ) -> None:
        store = dev_client.app.state.api_keys
        assert isinstance(store, CachingApiKeyStore)
        _key_id, headers = _issue(dev_client, tmp_path / "ov-dev-home")
        with mocked_upstream():
            for _ in range(10):
                assert _chat(dev_client, headers) == 200
        assert store.misses == 1
        assert store.hits == 9

    def test_uncached_store_reads_and_writes_every_call(self, tmp_path: Path) -> None:
        store = _Counting(db_path=tmp_path / "keys.db")
        _record, token = store.issue(label="x", tier="pro")
        for _ in range(5):
            record = store.verify(token)
            assert record is not None
            store.touch(record.key_id)
        assert (store.verifies, store.touches) == (5, 5)

    def test_touch_is_coalesced_while_cached(self, tmp_path: Path) -> None:
        store = CachingApiKeyStore(db_path=tmp_path / "keys.db", touch_interval_s=60.0)
        record, _token = store.issue(label="x", tier="pro")
        store.touch(record.key_id, when=100.0)
        store.touch(record.key_id, when=200.0)
        got = store.get(record.key_id)
        assert got is not None
        assert got.last_used_at == 100.0

    def test_revoke_applies_on_the_very_next_request(
        self, dev_client: TestClient, tmp_path: Path
    ) -> None:
        key_id, headers = _issue(dev_client, tmp_path / "ov-dev-home")
        with mocked_upstream():
            assert _chat(dev_client, headers) == 200
            assert _chat(dev_client, headers) == 200
            revoked = dev_client.delete(
                f"/api/apikeys/{key_id}", headers=dev_admin_headers(tmp_path / "ov-dev-home")
            )
            assert revoked.status_code == 200
            after = dev_client.post("/v1/chat/completions", json=CHAT, headers=headers)
        assert after.status_code == 401

    def test_tier_change_from_another_process_applies_next_request(
        self, dev_client: TestClient, tmp_path: Path
    ) -> None:
        home = tmp_path / "ov-dev-home"
        key_id, headers = _issue(dev_client, home, tier="pro")
        with mocked_upstream():
            first = dev_client.post("/v1/chat/completions", json=CHAT, headers=headers)
            assert first.headers.get("X-RateLimit-Tier") == "pro"
            # A second store on the same keys.db is what `openmw apikey-tier`
            # runs in its own process. It never touches this app's memory.
            ApiKeyStore(db_path=home / "keys.db").set_tier(key_id, "free")
            second = dev_client.post("/v1/chat/completions", json=CHAT, headers=headers)
        assert second.headers.get("X-RateLimit-Tier") == "free"

    def test_revoke_from_another_process_applies_next_request(self, tmp_path: Path) -> None:
        db = tmp_path / "keys.db"
        cached = CachingApiKeyStore(db_path=db, ttl_s=3600.0)
        record, token = cached.issue(label="x", tier="pro")
        assert cached.verify(token) is not None
        assert cached.verify(token) is not None
        assert cached.hits == 1
        assert ApiKeyStore(db_path=db).revoke(record.key_id) is True
        assert generation_path(db).is_file()
        assert cached.verify(token) is None

    def test_ttl_bounds_staleness_when_the_generation_file_is_gone(self, tmp_path: Path) -> None:
        db = tmp_path / "keys.db"
        cached = CachingApiKeyStore(db_path=db, ttl_s=0.05)
        record, token = cached.issue(label="x", tier="pro")
        assert cached.verify(token) is not None
        # A writer that bypasses ApiKeyStore and leaves no generation trace.
        with contextlib.closing(sqlite3.connect(db)) as conn, conn:
            conn.execute("UPDATE api_keys SET lifecycle='revoked' WHERE key_id=?", (record.key_id,))
        time.sleep(0.1)
        assert cached.verify(token) is None

    def test_unknown_tokens_are_never_cached(self, tmp_path: Path) -> None:
        cached = CachingApiKeyStore(db_path=tmp_path / "keys.db")
        for _ in range(3):
            assert cached.verify("ov_not-a-real-token-123456") is None
        assert cached.misses == 3
        assert cached.hits == 0
        assert cached._entries == {}

    def test_cache_holds_digests_never_raw_tokens(self, tmp_path: Path) -> None:
        cached = CachingApiKeyStore(db_path=tmp_path / "keys.db")
        _record, token = cached.issue(label="x", tier="pro")
        cached.verify(token)
        assert token not in cached._entries
        assert all(len(k) == 64 for k in cached._entries)


class TestPolicyCache:
    def test_loader_runs_once_until_the_file_changes(
        self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        policy = tmp_path / "policy.json"
        policy.write_text(json.dumps({"caps": {"max_tokens_per_request": 100}}), encoding="utf-8")
        monkeypatch.setenv("OPENVAULT_ROUTE_POLICY", str(policy))
        calls = {"n": 0}
        real = route_policy_mod.load_route_policy

        def _counted() -> RoutePolicy:
            calls["n"] += 1
            return real()

        monkeypatch.setattr("openmw.openvault.vault.lookup_cache.load_route_policy", _counted)
        cache = RoutePolicyCache()
        for _ in range(5):
            assert cache.load().max_tokens_per_request == 100
        assert calls["n"] == 1

        policy.write_text(json.dumps({"caps": {"max_tokens_per_request": 7}}), encoding="utf-8")
        assert cache.load().max_tokens_per_request == 7
        assert calls["n"] == 2

        other = tmp_path / "other.json"
        other.write_text(json.dumps({"caps": {"max_tokens_per_request": 9}}), encoding="utf-8")
        monkeypatch.setenv("OPENVAULT_ROUTE_POLICY", str(other))
        assert cache.load().max_tokens_per_request == 9
        assert calls["n"] == 3

    def test_a_broken_policy_still_fails_closed_every_time(
        self, dev_client: TestClient, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        bad = tmp_path / "bad.json"
        bad.write_text("{not json", encoding="utf-8")
        monkeypatch.setenv("OPENVAULT_ROUTE_POLICY", str(bad))
        for _ in range(2):
            resp = dev_client.post("/v1/chat/completions", json=CHAT)
            assert resp.status_code == 503
        missing = tmp_path / "gone.json"
        monkeypatch.setenv("OPENVAULT_ROUTE_POLICY", str(missing))
        assert dev_client.post("/v1/chat/completions", json=CHAT).status_code == 503
