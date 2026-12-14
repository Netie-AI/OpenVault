"""OV-DEV-TEST-MODE: unsealed dev start, its refusals, and sealed mode unchanged.

Accept criteria covered here:

* a fresh dev start serves a request with no human step (through the real
  ``openmw console`` entry point, uvicorn.run captured);
* sealed mode is unchanged: a passphrase vault still starts sealed and the
  gateway answers 403 ``openvault_vault_sealed``;
* an audit line (usage-ledger row) is written for every gateway call;
* dev mode never sends a hop to the Anthropic API.

Every vault here is a throwaway under ``tmp_path``.
"""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any
from unittest.mock import patch

import httpx
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from ov_dev_support import (
    CHAT,
    add_upstream_key,
    clear_env,
    completion,
    enter_dev_env,
    free_openai_policy,
    mocked_upstream,
)
from typer.testing import CliRunner

from openmw.cli import app as cli_app
from openmw.openvault.app import create_app
from openmw.openvault.budget_lease import Budget, BudgetLease, dev_admin_headers
from openmw.openvault.dev_mode import (
    DEV_MARKER_FILENAME,
    DEV_NO_CLAUDE_API,
    DevModeRefusedError,
    check_dev_start,
    dev_hop_refusal,
    open_dev_vault,
    production_markers,
)
from openmw.openvault.vault import keywrap
from openmw.openvault.vault.api_keys import ApiKeyStore
from openmw.openvault.vault.crypto import Seal
from openmw.openvault.vault.lookup_cache import CachingApiKeyStore
from openmw.openvault.vault.proxy import _compat_skip
from openmw.openvault.vault.store import KeyVault


def _start_console(*args: str) -> tuple[Any, FastAPI | None]:
    """Run ``openmw console`` with uvicorn.run captured. Returns (result, app)."""
    captured: dict[str, FastAPI] = {}

    def _fake_run(app: FastAPI, **_kwargs: Any) -> None:
        captured["app"] = app

    with patch("uvicorn.run", side_effect=_fake_run):
        result = CliRunner().invoke(cli_app, ["console", "--no-open-browser", *args])
    return result, captured.get("app")


def _passphrase_home(home: Path) -> bytes:
    """A real-shaped sealed vault (passphrase wrap) in a throwaway home."""
    from cryptography.fernet import Fernet

    home.mkdir(parents=True, exist_ok=True)
    blob = keywrap.wrap_passphrase(Fernet.generate_key(), "throwaway-test-passphrase")
    (home / "master.key").write_bytes(blob)
    return blob


# ─── a fresh dev start serves with no human step ─────────────────────────────


class TestFreshDevStart:
    def test_console_dev_start_serves_a_chat_with_no_unseal_call(
        self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        home = enter_dev_env(tmp_path, monkeypatch)
        assert not home.exists(), "a fresh start: nothing on disk yet"

        result, app = _start_console("--host", "127.0.0.1", "--mock-health")
        assert result.exit_code == 0, result.output
        assert "DEV MODE" in result.output
        assert app is not None
        assert (home / DEV_MARKER_FILENAME).is_file()
        assert keywrap.peek_method((home / "master.key").read_bytes()) == keywrap.METHOD_PLAIN

        client = TestClient(app, client=("127.0.0.1", 5555))
        assert client.get("/api/vault/status").json()["sealed"] is False
        add_upstream_key(client)
        lease = BudgetLease.open(client, Budget(max_calls=1), admin=dev_admin_headers(home))
        with mocked_upstream() as seen:
            resp = lease.chat(CHAT)
        assert resp.status_code == 200, resp.text
        assert resp.json()["choices"][0]["message"]["content"] == "ok"
        assert resp.json()["served_provider"] == "openai"
        assert len(seen) == 1
        assert seen[0].url.host == "upstream.test"
        assert lease.close().calls == 1

    def test_dev_start_turns_the_lookup_cache_on(
        self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        enter_dev_env(tmp_path, monkeypatch)
        _result, app = _start_console("--mock-health")
        assert app is not None
        assert isinstance(app.state.api_keys, CachingApiKeyStore)

    def test_second_start_on_the_same_dev_home_reuses_the_dev_key(
        self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        home = enter_dev_env(tmp_path, monkeypatch)
        first = open_dev_vault()
        rec = first.create(label="k", provider="openai", secret="sk-test-keep-0000")
        second = open_dev_vault()
        assert not second.seal.is_sealed
        assert second.get_secret(rec.id) == "sk-test-keep-0000"
        assert (home / DEV_MARKER_FILENAME).is_file()


# ─── refusals ────────────────────────────────────────────────────────────────


class TestDevModeRefusals:
    @pytest.mark.parametrize("host", ["0.0.0.0", "::", "10.0.0.5", "192.168.1.20", "example.com"])
    def test_non_loopback_bind_is_refused(
        self, host: str, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        enter_dev_env(tmp_path, monkeypatch)
        with pytest.raises(DevModeRefusedError, match="loopback only"):
            check_dev_start(host)

    @pytest.mark.parametrize("host", ["127.0.0.1", "::1", "[::1]", "localhost", ""])
    def test_loopback_bind_is_accepted(
        self, host: str, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        home = enter_dev_env(tmp_path, monkeypatch)
        assert check_dev_start(host) == home.resolve()

    def test_console_refuses_a_lan_bind_in_dev_mode(
        self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        enter_dev_env(tmp_path, monkeypatch)
        result, app = _start_console("--host", "192.168.1.20")
        assert result.exit_code == 2
        assert app is None
        assert "loopback only" in result.output

    @pytest.mark.parametrize(
        ("env", "value", "needle"),
        [
            ("OPENVAULT_REQUIRE_API_KEY", "1", "OPENVAULT_REQUIRE_API_KEY"),
            ("OPENVAULT_REQUIRE_API_KEY", "true", "OPENVAULT_REQUIRE_API_KEY"),
            ("OPENVAULT_ALLOW_PUBLIC_BIND", "1", "OPENVAULT_ALLOW_PUBLIC_BIND"),
            ("OPENVAULT_ALLOW_PUBLIC_BIND", "0", "OPENVAULT_ALLOW_PUBLIC_BIND"),
        ],
    )
    def test_production_env_marker_refuses(
        self,
        env: str,
        value: str,
        needle: str,
        tmp_path: Path,
        monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        enter_dev_env(tmp_path, monkeypatch)
        monkeypatch.setenv(env, value)
        with pytest.raises(DevModeRefusedError, match=needle):
            check_dev_start("127.0.0.1")
        result, app = _start_console()
        assert result.exit_code == 2
        assert app is None

    def test_unset_home_is_the_real_vault_and_refuses(
        self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        enter_dev_env(tmp_path, monkeypatch)
        monkeypatch.delenv("OPENVAULT_HOME")
        assert any("OPENVAULT_HOME is unset" in m for m in production_markers())
        with pytest.raises(DevModeRefusedError):
            check_dev_start("127.0.0.1")

    def test_home_named_dot_openvault_refuses(
        self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        enter_dev_env(tmp_path, monkeypatch)
        monkeypatch.setenv("OPENVAULT_HOME", str(tmp_path / "OpenVault" / ".openvault"))
        with pytest.raises(DevModeRefusedError, match=r"named \.openvault"):
            check_dev_start("127.0.0.1")

    def test_deploy_image_home_refuses(
        self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        enter_dev_env(tmp_path, monkeypatch)
        monkeypatch.setenv("OPENVAULT_HOME", "/var/lib/openvault")
        assert any("deploy image" in m for m in production_markers())

    def test_admin_token_outside_the_dev_home_refuses(
        self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        enter_dev_env(tmp_path, monkeypatch)
        outside = tmp_path / "elsewhere" / "admin_token"
        monkeypatch.setenv("OPENVAULT_ADMIN_TOKEN_PATH", str(outside))
        with pytest.raises(DevModeRefusedError, match="OPENVAULT_ADMIN_TOKEN_PATH"):
            check_dev_start("127.0.0.1")

    def test_real_vault_in_the_home_is_refused_and_left_byte_identical(
        self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        home = enter_dev_env(tmp_path, monkeypatch)
        blob = _passphrase_home(home)
        with pytest.raises(DevModeRefusedError, match="did not create"):
            open_dev_vault()
        result, app = _start_console()
        assert result.exit_code == 2
        assert app is None
        assert (home / "master.key").read_bytes() == blob
        assert not (home / DEV_MARKER_FILENAME).exists()
        assert sorted(p.name for p in home.iterdir()) == ["master.key"]

    def test_dev_home_rewrapped_under_a_passphrase_is_refused(
        self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        home = enter_dev_env(tmp_path, monkeypatch)
        vault = open_dev_vault()
        vault.seal.set_passphrase("someone-set-this")
        with pytest.raises(DevModeRefusedError, match="not the plain dev root key"):
            open_dev_vault()
        assert keywrap.peek_method((home / "master.key").read_bytes()) == keywrap.METHOD_PASSPHRASE

    def test_flag_must_be_exactly_the_digit_one(
        self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        enter_dev_env(tmp_path, monkeypatch)
        for value in ("true", "yes", "on", " 1", "2"):
            monkeypatch.setenv("OPENVAULT_DEV_MODE", value)
            with pytest.raises(DevModeRefusedError, match="dev mode is off"):
                check_dev_start("127.0.0.1")


# ─── sealed mode unchanged ───────────────────────────────────────────────────


class TestSealedModeUnchanged:
    def test_passphrase_vault_still_starts_sealed_without_dev_mode(
        self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        clear_env(monkeypatch)
        home = tmp_path / "sealed-home"
        monkeypatch.setenv("OPENVAULT_HOME", str(home))
        monkeypatch.setenv("OPENVAULT_ROUTE_POLICY", str(free_openai_policy(tmp_path)))
        # The operator's flow: a vault with a pooled key, then a passphrase,
        # then a restart. The restart must come up sealed.
        seal = Seal(key_path=home / "master.key")
        vault = KeyVault(db_path=home / "keys.db", seal=seal)
        vault.create(
            label="pooled",
            provider="openai",
            secret="sk-test-sealed-000000",
            role="primary",
            base_url="https://upstream.test/v1",
        )
        seal.set_passphrase("throwaway-test-passphrase")
        blob = (home / "master.key").read_bytes()
        assert keywrap.peek_method(blob) == keywrap.METHOD_PASSPHRASE

        result, app = _start_console("--mock-health")
        assert result.exit_code == 0, result.output
        assert "DEV MODE" not in result.output
        assert app is not None
        assert type(app.state.api_keys) is ApiKeyStore, "lookup cache stays off by default"
        client = TestClient(app, client=("127.0.0.1", 5555))
        assert client.get("/api/vault/status").json()["sealed"] is True
        with mocked_upstream() as seen:
            resp = client.post("/v1/chat/completions", json=CHAT)
        assert resp.status_code == 403
        assert resp.json()["error"]["type"] == "openvault_vault_sealed"
        assert seen == []
        assert (home / "master.key").read_bytes() == blob
        assert not (home / DEV_MARKER_FILENAME).exists()

    def test_create_app_default_is_the_uncached_store(
        self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        clear_env(monkeypatch)
        monkeypatch.setenv("OPENVAULT_HOME", str(tmp_path / "home"))
        vault = KeyVault(db_path=tmp_path / "keys.db", seal=Seal(key_path=tmp_path / "m.key"))
        app = create_app(vault=vault, mock_health=True, enable_precheck_loop=False)
        assert type(app.state.api_keys) is ApiKeyStore


# ─── audit stays on: one ledger row per call ─────────────────────────────────


def test_every_gateway_call_writes_an_audit_row(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    home = enter_dev_env(tmp_path, monkeypatch)
    _result, app = _start_console("--mock-health")
    assert app is not None
    client = TestClient(app, client=("127.0.0.1", 5555))
    add_upstream_key(client)
    lease = BudgetLease.open(client, Budget(max_calls=10), admin=dev_admin_headers(home))

    statuses = iter([200, 200, 500, 200])

    def _handler(_request: httpx.Request) -> httpx.Response:
        status = next(statuses)
        if status != 200:
            return httpx.Response(status, json={"error": {"message": "boom"}})
        return httpx.Response(200, json=completion())

    sent: list[int] = []
    with mocked_upstream(_handler):
        for body in (CHAT, CHAT, CHAT, CHAT, {**CHAT, "role": "not-a-role"}):
            sent.append(lease.chat(body).status_code)

    assert sent[:2] == [200, 200]
    assert sent[2] >= 500, "upstream 500 with no other hop is a gateway failure"
    assert sent[3] == 200
    assert sent[4] == 422

    ledger = client.get("/api/usage", params={"api_key_id": lease.key_id}).json()
    rows = ledger["events"]
    assert len(rows) == len(sent) == 5
    assert [row["status"] for row in rows] == sent
    assert all(row["api_key_id"] == lease.key_id for row in rows)
    report = lease.close()
    assert report.calls == 5
    assert report.failed == 2

    audit = [
        json.loads(line)
        for line in (home / "secret_audit.jsonl").read_text(encoding="utf-8").splitlines()
    ]
    events = [(row["event"], row.get("key_id")) for row in audit]
    assert ("api_key_issued", lease.key_id) in events
    assert ("api_key_revoked", lease.key_id) in events


# ─── never the Claude API ────────────────────────────────────────────────────


class TestNeverTheClaudeApi:
    def test_compat_skip_refuses_anthropic_in_dev_even_when_policy_enables_it(
        self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        enter_dev_env(tmp_path, monkeypatch)
        skip = _compat_skip("A", "anthropic", anthropic_enabled=True)
        assert skip == f"A: {DEV_NO_CLAUDE_API}"
        skip = _compat_skip("X", "openai", base_url="https://api.anthropic.com/v1")
        assert skip == f"X: {DEV_NO_CLAUDE_API}"
        assert _compat_skip("Y", "openai", base_url="https://upstream.test/v1") is None

    def test_production_walk_is_unchanged(self, monkeypatch: pytest.MonkeyPatch) -> None:
        clear_env(monkeypatch)
        assert dev_hop_refusal("anthropic", "https://api.anthropic.com") is None
        assert _compat_skip("A", "anthropic", anthropic_enabled=True) is None
        assert _compat_skip("A", "anthropic") == "A: anthropic chat not via /v1 proxy yet"

    def test_dev_gateway_never_sends_to_an_anthropic_host(
        self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        enter_dev_env(tmp_path, monkeypatch)
        _result, app = _start_console("--mock-health")
        assert app is not None
        client = TestClient(app, client=("127.0.0.1", 5555))
        add_upstream_key(client, base_url="https://api.anthropic.com/v1")
        with mocked_upstream() as seen:
            resp = client.post("/v1/chat/completions", json=CHAT)
        assert resp.status_code != 200
        assert seen == [], "no request may reach an Anthropic host in dev mode"
