"""#63 migrate SITE_/password KeyVault rows into SecretStore.

Fixtures are fake. No live dumps. Loopback custody only.
"""

from __future__ import annotations

import asyncio
import json
from pathlib import Path

import pytest
import structlog.testing
from cryptography.fernet import Fernet
from fastapi.testclient import TestClient

from openmw.openvault.app import create_app
from openmw.openvault.vault.airgpt_keyvault import upsert_env_secret
from openmw.openvault.vault.crypto import Seal, VaultSealedError
from openmw.openvault.vault.fallback import FallbackManager
from openmw.openvault.vault.migrate_passwords import migrate_site_password_keys
from openmw.openvault.vault.precheck import SITE_PASSWORD_NOT_HOP, probe_key
from openmw.openvault.vault.secrets import SecretKind, SecretRecord, SecretStore
from openmw.openvault.vault.store import KeyVault

FAKE_SITE_PW = "site-login-not-an-api-key"
FAKE_GROQ = "gsk_test_not_a_live_key_0001"
FAKE_CUSTOM_LLM = "sk-custom-llm-not-a-site-password"
_CONFIRM = {"X-OpenVault-Confirm": "migrate"}


@pytest.fixture()
def home(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    root = tmp_path / "ovhome"
    monkeypatch.setenv("OPENVAULT_HOME", str(root))
    return root


@pytest.fixture()
def vault(home: Path) -> KeyVault:
    return KeyVault(db_path=home / "keys.db", seal=Seal(Fernet.generate_key()))


@pytest.fixture()
def secrets(vault: KeyVault) -> SecretStore:
    return SecretStore(db_path=vault.db_path, seal=vault.seal)


def _client(vault: KeyVault, secrets: SecretStore, host: str = "127.0.0.1") -> TestClient:
    return TestClient(
        create_app(
            vault=vault,
            secrets=secrets,
            mock_health=True,
            enable_precheck_loop=False,
        ),
        client=(host, 5555),
    )


def test_migrate_moves_site_rows_and_leaves_llm_keys(vault: KeyVault, secrets: SecretStore) -> None:
    site = vault.create(
        label="SITE_accounts_google_com_test",
        provider="custom",
        secret=FAKE_SITE_PW,
        role="free",
        base_url="",
    )
    groq = vault.create(
        label="Groq",
        provider="groq",
        secret=FAKE_GROQ,
        role="free",
        base_url="https://api.groq.com/openai/v1",
    )
    custom_llm = vault.create(
        label="My OpenAI-compat hop",
        provider="custom",
        secret=FAKE_CUSTOM_LLM,
        role="free",
        base_url="",
    )
    result = migrate_site_password_keys(vault, secrets)
    assert result["ok"] is True
    assert result["migrated"] == 1
    assert result["failed"] == 0
    assert result["remaining_site_keys"] == 0
    assert vault.get(site.id) is None
    assert vault.get(groq.id) is not None
    assert vault.get(custom_llm.id) is not None
    listed = secrets.list_secrets(kind="password")
    assert len(listed) == 1
    assert listed[0].label == "SITE_accounts_google_com_test"
    assert listed[0].kind == "password"
    assert FAKE_SITE_PW not in listed[0].masked
    assert secrets.reveal(listed[0].id) == FAKE_SITE_PW


def test_migrate_skips_duplicate_secret_label_and_still_deletes_hop(
    vault: KeyVault, secrets: SecretStore
) -> None:
    # A true duplicate: the stored secret already holds this hop's password, so
    # deleting the hop loses nothing. A different password under the same label
    # is a conflict and is covered by the test below.
    secrets.create_password(label="SITE_PASSWORD", password=FAKE_SITE_PW)
    vault.create(
        label="SITE_PASSWORD",
        provider="custom",
        secret=FAKE_SITE_PW,
        role="free",
        base_url="",
    )
    result = migrate_site_password_keys(vault, secrets)
    assert result["ok"] is True
    assert result["migrated"] == 0
    assert result["already_in_secrets"] == 1
    assert vault.list_keys() == []
    rows = secrets.list_secrets(kind="password")
    assert len(rows) == 1
    assert secrets.reveal(rows[0].id) == FAKE_SITE_PW


def test_migrate_keeps_hop_when_same_label_holds_a_different_password(
    vault: KeyVault, secrets: SecretStore
) -> None:
    secrets.create_password(label="SITE_PASSWORD", password="already-stored-password")
    hop = vault.create(
        label="SITE_PASSWORD",
        provider="custom",
        secret=FAKE_SITE_PW,
        role="free",
        base_url="",
    )
    with structlog.testing.capture_logs() as logs:
        result = migrate_site_password_keys(vault, secrets)
    assert result["ok"] is False
    assert result["conflicts"] == 1
    assert result["migrated"] == 0
    assert result["already_in_secrets"] == 0
    # Neither password is lost: the hop survives and the stored secret is unchanged.
    assert vault.get(hop.id) is not None
    assert vault.get_secret(hop.id) == FAKE_SITE_PW
    rows = secrets.list_secrets(kind="password")
    assert len(rows) == 1
    assert secrets.reveal(rows[0].id) == "already-stored-password"
    blob = repr(logs)
    assert FAKE_SITE_PW not in blob
    assert "already-stored-password" not in blob
    assert any(entry.get("event") == "openvault_site_password_migrate_conflict" for entry in logs)


def test_password_compare_is_not_a_reveal(secrets: SecretStore) -> None:
    row = secrets.create_password(label="SITE_X_PASSWORD", password=FAKE_SITE_PW)
    assert secrets.active_password_matches("SITE_X_PASSWORD", FAKE_SITE_PW) is True
    assert secrets.active_password_matches("SITE_X_PASSWORD", "something-else") is False
    assert secrets.active_password_matches("SITE_NOT_THERE", FAKE_SITE_PW) is None
    stored = secrets.get(row.id)
    assert stored is not None
    assert stored.last_revealed_at is None


def test_concurrent_sweeps_write_one_secret(vault: KeyVault, secrets: SecretStore) -> None:
    import threading

    vault.create(
        label="SITE_BANK_PASSWORD",
        provider="custom",
        secret=FAKE_SITE_PW,
        role="free",
        base_url="",
    )
    barrier = threading.Barrier(4)
    results: list[dict[str, object]] = []

    def sweep() -> None:
        barrier.wait()
        results.append(migrate_site_password_keys(vault, secrets))

    threads = [threading.Thread(target=sweep) for _ in range(4)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join(timeout=30)
    assert len(results) == 4
    rows = [r for r in secrets.list_secrets(kind="password") if r.label == "SITE_BANK_PASSWORD"]
    assert len(rows) == 1
    assert sum(int(str(r["migrated"])) for r in results) == 1


def test_migrate_refuses_when_sealed(vault: KeyVault, secrets: SecretStore) -> None:
    vault.create(
        label="SITE_PASSWORD",
        provider="custom",
        secret=FAKE_SITE_PW,
        role="free",
        base_url="",
    )
    vault.seal.lock()
    with pytest.raises(VaultSealedError):
        migrate_site_password_keys(vault, secrets)
    assert len(vault.list_keys()) == 1
    assert secrets.list_secrets(kind="password") == []


def test_migrate_api_and_upsert_refuse(vault: KeyVault, secrets: SecretStore) -> None:
    vault.create(
        label="SITE_PASSWORD",
        provider="custom",
        secret=FAKE_SITE_PW,
        role="free",
        base_url="",
    )
    client = _client(vault, secrets)
    moved = client.post(
        "/api/vault/migrate-site-passwords", json={"dry_run": False}, headers=_CONFIRM
    )
    assert moved.status_code == 200, moved.text
    body = moved.json()
    assert body["migrated"] == 1
    assert body["remaining_site_keys"] == 0
    keys = client.get("/api/keys").json()["keys"]
    assert keys == []
    secret_rows = client.get("/api/secrets").json()["secrets"]
    assert len(secret_rows) == 1
    assert secret_rows[0]["kind"] == "password"
    refuse = upsert_env_secret(vault, env_key="SITE_PASSWORD", secret=FAKE_SITE_PW)
    assert refuse["ok"] is False
    assert "/api/secrets/passwords" in refuse["error"]
    lan = _client(vault, secrets, host="192.168.1.50")
    assert lan.post("/api/vault/migrate-site-passwords").status_code == 401


def test_list_keys_hides_site_password_rows(vault: KeyVault, secrets: SecretStore) -> None:
    vault.create(
        label="SITE_PASSWORD",
        provider="custom",
        secret=FAKE_SITE_PW,
        role="free",
        base_url="",
    )
    groq = vault.create(
        label="Groq",
        provider="groq",
        secret=FAKE_GROQ,
        role="free",
        base_url="https://api.groq.com/openai/v1",
    )
    client = _client(vault, secrets)
    keys = client.get("/api/keys").json()["keys"]
    assert [k["label"] for k in keys] == ["Groq"]
    assert keys[0]["id"] == groq.id
    snap = client.get("/api/keyvault/snapshot").json()
    assert snap["keys_count"] == 1
    assert all("SITE_" not in str(p.get("label") or "") for p in snap["providers"])


def test_patch_refuses_site_password_shape(vault: KeyVault, secrets: SecretStore) -> None:
    hop = vault.create(
        label="My OpenAI-compat hop",
        provider="custom",
        secret=FAKE_CUSTOM_LLM,
        role="free",
        base_url="",
    )
    client = _client(vault, secrets)
    refuse = client.patch(f"/api/keys/{hop.id}", json={"label": "SITE_PASSWORD"})
    assert refuse.status_code == 400, refuse.text
    assert "/api/secrets/passwords" in refuse.text
    left = client.get("/api/keys").json()["keys"]
    assert len(left) == 1
    assert left[0]["label"] == "My OpenAI-compat hop"


def test_precheck_skips_site_password_keeps_custom_llm_error(vault: KeyVault) -> None:
    site = vault.create(
        label="SITE_PASSWORD",
        provider="custom",
        secret=FAKE_SITE_PW,
        role="free",
        base_url="",
    )
    custom = vault.create(
        label="My OpenAI-compat hop",
        provider="custom",
        secret=FAKE_CUSTOM_LLM,
        role="free",
        base_url="",
    )
    site_res = asyncio.run(probe_key(site, FAKE_SITE_PW))
    assert site_res.error == SITE_PASSWORD_NOT_HOP
    assert site_res.status == "unknown"
    custom_res = asyncio.run(probe_key(custom, FAKE_CUSTOM_LLM))
    assert custom_res.error == "missing base_url for custom provider"
    assert custom_res.status == "error"


def test_fallback_skips_site_password_rows(vault: KeyVault) -> None:
    site = vault.create(
        label="SITE_PASSWORD",
        provider="custom",
        secret=FAKE_SITE_PW,
        role="free",
        base_url="",
    )
    groq = vault.create(
        label="Groq",
        provider="groq",
        secret=FAKE_GROQ,
        role="free",
        base_url="https://api.groq.com/openai/v1",
    )
    vault.set_precheck(site.id, status="error", latency_ms=None, error="missing base_url")
    vault.set_precheck(groq.id, status="ok", latency_ms=10.0, error=None)
    ids = [row.id for row in FallbackManager(vault).ordered_candidates()]
    assert site.id not in ids
    assert groq.id in ids


FAKE_REVOKED_PW = "revoked-leaked-password-not-real"
FAKE_STALE_PW = "stale-pre-rotation-password-not-real"
FAKE_COMPROMISED_PW = "compromised-password-not-real"
FAKE_FRESH_PW = "fresh-post-rotation-password-not-real"


def _inactive_fixture(vault: KeyVault) -> tuple[str, str, str, str, str]:
    """One active hop plus a revoked, a rotated and a compromised one.

    Returns ids as (active, revoked, rotated, compromised, replacement).
    """
    active = vault.create(
        label="SITE_ACTIVE_PASSWORD",
        provider="custom",
        secret=FAKE_SITE_PW,
        role="free",
        base_url="",
    )
    revoked = vault.create(
        label="SITE_REVOKED_PASSWORD",
        provider="custom",
        secret=FAKE_REVOKED_PW,
        role="free",
        base_url="",
    )
    assert vault.revoke(revoked.id) is not None
    stale = vault.create(
        label="SITE_STALE_PASSWORD",
        provider="custom",
        secret=FAKE_STALE_PW,
        role="free",
        base_url="",
    )
    replacement = vault.rotate(stale.id, new_secret=FAKE_FRESH_PW)
    assert replacement is not None
    burned = vault.create(
        label="SITE_COMPROMISED_PASSWORD",
        provider="custom",
        secret=FAKE_COMPROMISED_PW,
        role="free",
        base_url="",
        account_id="acct-burned",
    )
    vault.incident_kill("acct-burned")
    return active.id, revoked.id, stale.id, burned.id, replacement.id


def test_migrate_skips_revoked_rotated_and_compromised_hops(
    vault: KeyVault, secrets: SecretStore
) -> None:
    """A dead password must not come back as an ACTIVE secret under its label."""
    active_id, revoked_id, stale_id, burned_id, replacement_id = _inactive_fixture(vault)

    result = migrate_site_password_keys(vault, secrets)

    assert result["ok"] is True
    assert result["failed"] == 0
    # The active hop and the rotation's active replacement migrate; the three
    # dead rows do not.
    assert result["migrated"] == 2
    assert result["skipped_inactive"] == 3
    # Documented: remaining_site_keys still counts the rows left behind.
    assert result["remaining_site_keys"] == 3

    for key_id, lifecycle, password in (
        (revoked_id, "revoked", FAKE_REVOKED_PW),
        (stale_id, "rotated", FAKE_STALE_PW),
        (burned_id, "compromised", FAKE_COMPROMISED_PW),
    ):
        left = vault.get(key_id)
        assert left is not None, f"{lifecycle} hop was deleted"
        assert left.lifecycle == lifecycle
        # Audit-retained encrypted row still decrypts to the original value.
        assert vault.get_secret(key_id) == password
    assert vault.get(active_id) is None
    assert vault.get(replacement_id) is None

    rows = secrets.list_secrets(kind="password")
    assert {row.label for row in rows} == {
        "SITE_ACTIVE_PASSWORD",
        "SITE_STALE_PASSWORD (rotated)",
    }
    assert all(row.lifecycle == "active" for row in rows)
    revealed = {secrets.reveal(row.id) for row in rows}
    assert revealed == {FAKE_SITE_PW, FAKE_FRESH_PW}
    for dead in (FAKE_REVOKED_PW, FAKE_STALE_PW, FAKE_COMPROMISED_PW):
        assert dead not in revealed


def test_migrate_inactive_skip_is_stable_across_runs(vault: KeyVault, secrets: SecretStore) -> None:
    _inactive_fixture(vault)
    migrate_site_password_keys(vault, secrets)
    again = migrate_site_password_keys(vault, secrets)
    assert again["migrated"] == 0
    assert again["already_in_secrets"] == 0
    assert again["skipped_inactive"] == 3
    assert again["remaining_site_keys"] == 3
    assert len(secrets.list_secrets(kind="password")) == 2


def test_migrate_logs_skipped_inactive_count_without_values(
    vault: KeyVault, secrets: SecretStore
) -> None:
    _inactive_fixture(vault)
    with structlog.testing.capture_logs() as captured:
        migrate_site_password_keys(vault, secrets)
    summary = [e for e in captured if e["event"] == "openvault_site_password_migrate"]
    assert len(summary) == 1
    assert summary[0]["skipped_inactive"] == 3
    assert summary[0]["migrated"] == 2
    per_row = [
        e for e in captured if e["event"] == "openvault_site_password_migrate_skipped_inactive"
    ]
    assert sorted(e["lifecycle"] for e in per_row) == ["compromised", "revoked", "rotated"]
    blob = repr(captured)
    for secret in (FAKE_REVOKED_PW, FAKE_STALE_PW, FAKE_COMPROMISED_PW, FAKE_SITE_PW):
        assert secret not in blob


def test_migrate_api_reports_skipped_inactive(vault: KeyVault, secrets: SecretStore) -> None:
    vault.create(
        label="SITE_PASSWORD",
        provider="custom",
        secret=FAKE_SITE_PW,
        role="free",
        base_url="",
    )
    dead = vault.create(
        label="SITE_REVOKED_PASSWORD",
        provider="custom",
        secret=FAKE_REVOKED_PW,
        role="free",
        base_url="",
    )
    vault.revoke(dead.id)
    body = (
        _client(vault, secrets)
        .post("/api/vault/migrate-site-passwords", json={"dry_run": False}, headers=_CONFIRM)
        .json()
    )
    assert body["migrated"] == 1
    assert body["skipped_inactive"] == 1
    assert vault.get(dead.id) is not None


def test_secret_revoked_mid_sweep_keeps_the_password(
    vault: KeyVault, secrets: SecretStore, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The label is in the sweep's snapshot, then its secret is revoked before the compare."""
    stale = secrets.create_password(label="SITE_PASSWORD", password="old-stored-password")
    hop = vault.create(
        label="SITE_PASSWORD",
        provider="custom",
        secret=FAKE_SITE_PW,
        role="free",
        base_url="",
    )
    snapshot = secrets.list_secrets(kind="password")
    secrets.revoke(stale.id)
    real_list = secrets.list_secrets

    def list_from_snapshot(
        *, kind: SecretKind | None = None, account_id: str | None = None
    ) -> list[SecretRecord]:
        if kind == "password" and account_id is None:
            return list(snapshot)
        return real_list(kind=kind, account_id=account_id)

    monkeypatch.setattr(secrets, "list_secrets", list_from_snapshot)
    result = migrate_site_password_keys(vault, secrets)
    monkeypatch.setattr(secrets, "list_secrets", real_list)
    assert result["ok"] is True
    assert result["migrated"] == 1
    assert vault.get(hop.id) is None
    active = [
        row
        for row in secrets.list_secrets(kind="password")
        if row.label == "SITE_PASSWORD" and row.lifecycle == "active"
    ]
    assert len(active) == 1
    assert secrets.reveal(active[0].id) == FAKE_SITE_PW


def test_same_password_other_account_is_a_conflict(vault: KeyVault, secrets: SecretStore) -> None:
    secrets.create_password(label="SITE_PASSWORD", password=FAKE_SITE_PW, account_id=None)
    hop = vault.create(
        label="SITE_PASSWORD",
        provider="custom",
        secret=FAKE_SITE_PW,
        role="free",
        base_url="",
        account_id="acct-one",
    )
    result = migrate_site_password_keys(vault, secrets)
    assert result["conflicts"] == 1
    assert result["ok"] is False
    kept = vault.get(hop.id)
    assert kept is not None
    assert kept.account_id == "acct-one"


# --- explicit-only sweep (Security NO @ f4227155 item 1, grok DISAGREE @ 371c4311) ---


def _site_hop(vault: KeyVault, label: str = "SITE_BANK_PASSWORD") -> str:
    return vault.create(
        label=label, provider="custom", secret=FAKE_SITE_PW, role="free", base_url=""
    ).id


def test_migrate_route_defaults_to_a_dry_run(vault: KeyVault, secrets: SecretStore) -> None:
    hop = _site_hop(vault)
    client = _client(vault, secrets)
    for kwargs in ({}, {"json": {}}, {"json": {"dry_run": True}}):
        body = client.post("/api/vault/migrate-site-passwords", **kwargs).json()
        assert body["dry_run"] is True
        assert body["count"] == 1
        assert body["candidates"] == [{"key_ref": hop[:8], "label": "SITE_BANK_PASSWORD"}]
    assert vault.get(hop) is not None
    assert secrets.list_secrets(kind="password") == []


def test_dry_run_reads_labels_while_sealed(vault: KeyVault, secrets: SecretStore) -> None:
    _site_hop(vault)
    vault.seal.lock()
    body = _client(vault, secrets).post("/api/vault/migrate-site-passwords").json()
    assert body["count"] == 1


def test_real_move_needs_the_confirm_header(vault: KeyVault, secrets: SecretStore) -> None:
    hop = _site_hop(vault)
    client = _client(vault, secrets)
    resp = client.post("/api/vault/migrate-site-passwords", json={"dry_run": False})
    assert resp.status_code == 428, resp.text
    bad = client.post(
        "/api/vault/migrate-site-passwords",
        json={"dry_run": False},
        headers={"X-OpenVault-Confirm": "yes"},
    )
    assert bad.status_code == 428
    assert vault.get(hop) is not None


def test_unseal_does_not_migrate(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """Unseal only unseals: the sweep is never a side effect of it."""
    import openmw.openvault.app as app_mod

    calls: list[object] = []
    monkeypatch.setattr(
        app_mod, "migrate_site_password_keys", lambda *a, **k: calls.append(a) or {}
    )
    monkeypatch.setenv("OPENVAULT_HOME", str(tmp_path))
    first = TestClient(
        app_mod.create_app(mock_health=True, enable_precheck_loop=False),
        client=("127.0.0.1", 5555),
    )
    passphrase = "correct-horse-battery-staple"
    assert first.post("/api/vault/passphrase", json={"passphrase": passphrase}).status_code == 200
    restarted = TestClient(
        app_mod.create_app(mock_health=True, enable_precheck_loop=False),
        client=("127.0.0.1", 5555),
    )
    assert restarted.get("/api/vault/status").json()["sealed"] is True
    resp = restarted.post("/api/vault/unseal", json={"passphrase": passphrase})
    assert resp.status_code == 200, resp.text
    assert resp.json()["sealed"] is False
    assert calls == []


def test_migrate_audit_carries_conflicts_and_refs(
    home: Path, vault: KeyVault, secrets: SecretStore
) -> None:
    secrets.create_password(label="SITE_BANK_PASSWORD", password="a-different-fake-password")
    kept = _site_hop(vault)
    moved = _site_hop(vault, "SITE_SHOP_PASSWORD")
    body = (
        _client(vault, secrets)
        .post("/api/vault/migrate-site-passwords", json={"dry_run": False}, headers=_CONFIRM)
        .json()
    )
    assert body["conflicts"] == 1
    assert body["conflict_refs"] == [kept[:8]]
    assert body["moved_refs"] == [moved[:8]]
    text = (home / "secret_audit.jsonl").read_text(encoding="utf-8")
    rows = [json.loads(line) for line in text.splitlines() if line.strip()]
    audit = [r for r in rows if r.get("event") == "site_password_migrate"]
    assert audit, rows
    assert audit[-1]["conflicts"] == 1
    assert audit[-1]["conflict_refs"] == [kept[:8]]
    assert audit[-1]["moved_refs"] == [moved[:8]]
    assert FAKE_SITE_PW not in text


@pytest.mark.parametrize(
    "label",
    ["passwordless-gateway hop", "my password manager llm", "PASSWORDLESS", "sitemap gpt"],
)
def test_label_that_only_contains_password_stays_an_llm_hop(
    vault: KeyVault, secrets: SecretStore, label: str
) -> None:
    hop = vault.create(
        label=label, provider="custom", secret=FAKE_CUSTOM_LLM, role="free", base_url=""
    )
    body = migrate_site_password_keys(vault, secrets)
    assert body["migrated"] == 0
    assert vault.get(hop.id) is not None


@pytest.mark.parametrize(
    "label", ["SITE_BANK", "site bank", "BANK_PASSWORD", "bank password", "bank-passwd"]
)
def test_password_shaped_labels_still_migrate(
    vault: KeyVault, secrets: SecretStore, label: str
) -> None:
    _site_hop(vault, label)
    assert migrate_site_password_keys(vault, secrets)["migrated"] == 1


def test_vault_page_never_moves_passwords_on_load() -> None:
    vault = Path(__file__).resolve().parents[2] / "apps" / "web" / "src" / "app" / "vault"
    # The page that moves them is All details. The easy page does not know about it.
    assert "migrateSitePasswords" not in (vault / "page.tsx").read_text(encoding="utf-8")
    page = (vault / "all" / "page.tsx").read_text(encoding="utf-8")
    effect_start = page.index("useEffect(() => {")
    effect_end = page.index("}, [", effect_start)
    assert "migrateSitePasswords(" not in page[effect_start:effect_end]
    assert "window.confirm(" in page
