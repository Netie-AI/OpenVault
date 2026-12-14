"""Host adapters take credentials from the vault-backed ship env."""

from __future__ import annotations

import json
import sqlite3
from pathlib import Path
from typing import Any

import pytest
from cryptography.fernet import Fernet
from fastapi.testclient import TestClient

from openmw.openvault.app import create_app
from openmw.openvault.ship.engine import run_ship_engine
from openmw.openvault.ship.hosts.base import DeployResult
from openmw.openvault.ship.inject import vault_host_env
from openmw.openvault.vault.crypto import Seal
from openmw.openvault.vault.secrets import SecretStore
from openmw.openvault.vault.store import KeyVault


def test_vault_host_env_matches_labels_only(tmp_path: Path) -> None:
    seal = Seal(Fernet.generate_key())
    vault = KeyVault(db_path=tmp_path / "keys.db", seal=seal)
    vault.create(
        label="CLOUDFLARE_API_TOKEN",
        provider="custom",
        secret="cf-token-not-a-real-secret",
        role="primary",
    )
    vault.create(
        label="GROQ_API_KEY",
        provider="groq",
        secret="gsk-not-a-host-credential",
        role="primary",
    )
    env = vault_host_env(vault)
    assert env["CLOUDFLARE_API_TOKEN"] == "cf-token-not-a-real-secret"
    assert "GROQ_API_KEY" not in env


def test_cloudflare_deploy_uses_ship_env(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("CLOUDFLARE_API_TOKEN", raising=False)
    monkeypatch.delenv("CLOUDFLARE_ACCOUNT_ID", raising=False)
    project = tmp_path / "light"
    project.mkdir()
    (project / "index.html").write_text("<h1>light</h1>", encoding="utf-8")
    token = "cf-token-not-a-real-secret"
    account = "acct-123"
    seen: dict[str, str] = {}

    def fake_deploy(self: object, artifact_dir: Path, *, project: str) -> DeployResult:
        seen["token"] = self._token
        seen["account"] = self._account
        assert (artifact_dir / "index.html").is_file()
        return DeployResult(ok=True, url="https://light.pages.dev", detail="uploaded")

    monkeypatch.setattr(
        "openmw.openvault.ship.hosts.cloudflare_pages.CloudflarePagesAdapter.deploy",
        fake_deploy,
    )
    out = run_ship_engine(
        target="cloudflare_pages",
        project_path=str(project),
        run_build=True,
        ship_env={"CLOUDFLARE_API_TOKEN": token, "CLOUDFLARE_ACCOUNT_ID": account},
    )
    assert seen["token"] == token
    assert seen["account"] == account
    assert out["deployment"]["public_url"] == "https://light.pages.dev"
    assert token not in json.dumps(out)


def test_host_credentials_are_not_forwarded_as_app_env(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    project = tmp_path / "light"
    project.mkdir()
    (project / "index.html").write_text("<h1>light</h1>", encoding="utf-8")
    seen: dict[str, object] = {}

    def fake_deploy(
        self: object, artifact_dir: Path, *, project: str, env: object = None
    ) -> DeployResult:
        seen["host"] = self._host
        seen["env"] = dict(env or {})  # type: ignore[call-overload]
        return DeployResult(ok=True, url="https://light.example", detail="uploaded")

    monkeypatch.setattr(
        "openmw.openvault.ship.hosts.spaceship_ftp.SpaceshipFtpAdapter.deploy",
        fake_deploy,
    )
    run_ship_engine(
        target="spaceship_ftp",
        project_path=str(project),
        run_build=True,
        ship_env={
            "SPACESHIP_FTP_HOST": "ftp.example.test",
            "SPACESHIP_FTP_USER": "user",
            "SPACESHIP_FTP_PASS": "ftp-pass-not-a-real-secret",
            "APP_FEATURE_FLAG": "on",
        },
    )
    assert seen["host"] == "ftp.example.test"
    assert seen["env"] == {"APP_FEATURE_FLAG": "on"}


# --- PR #170 review: custody, account, determinism, decrypt scope, audit ---

POOLED_TOKEN = "cf-pooled-not-a-real-secret"
TENANT_TOKEN = "cf-tenant-not-a-real-secret"
ACCOUNT_TOKEN = "cf-account-bound-not-a-real-secret"


def _vault(tmp_path: Path) -> KeyVault:
    return KeyVault(db_path=tmp_path / "keys.db", seal=Seal(Fernet.generate_key()))


def _set_created_at(vault: KeyVault, key_id: str, created_at: float) -> None:
    """Pin ordering so tests never depend on the clock's resolution."""
    conn = sqlite3.connect(str(vault.db_path))
    try:
        with conn:
            conn.execute("UPDATE keys SET created_at = ? WHERE id = ?", (created_at, key_id))
    finally:
        conn.close()


def _spy_get_secret(vault: KeyVault, monkeypatch: pytest.MonkeyPatch) -> list[str]:
    """Record every key id the vault decrypts."""
    opened: list[str] = []
    real = vault.get_secret

    def spy(key_id: str) -> str | None:
        opened.append(key_id)
        return real(key_id)

    monkeypatch.setattr(vault, "get_secret", spy)
    return opened


def test_tenant_row_never_beats_pooled_row_of_same_label(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """DR-0009: a custody=tenant token must not replace the operator's pooled one."""
    vault = _vault(tmp_path)
    pooled = vault.create(
        label="CLOUDFLARE_API_TOKEN", provider="custom", secret=POOLED_TOKEN, role="primary"
    )
    tenant = vault.create(
        label="CLOUDFLARE_API_TOKEN",
        provider="custom",
        secret=TENANT_TOKEN,
        role="primary",
        custody="tenant",
    )
    # The tenant row is the newest, which is exactly what used to make it win.
    _set_created_at(vault, pooled.id, 1_000.0)
    _set_created_at(vault, tenant.id, 2_000.0)
    opened = _spy_get_secret(vault, monkeypatch)

    assert vault_host_env(vault)["CLOUDFLARE_API_TOKEN"] == POOLED_TOKEN
    assert opened == [pooled.id], "the tenant row must not even be decrypted"


def test_tenant_only_row_supplies_nothing(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    vault = _vault(tmp_path)
    vault.create(
        label="NETLIFY_AUTH_TOKEN",
        provider="custom",
        secret=TENANT_TOKEN,
        role="primary",
        custody="tenant",
    )
    opened = _spy_get_secret(vault, monkeypatch)
    assert vault_host_env(vault) == {}
    assert opened == []


def test_account_bound_row_is_never_chosen(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    vault = _vault(tmp_path)
    plain = vault.create(
        label="CLOUDFLARE_API_TOKEN", provider="custom", secret=POOLED_TOKEN, role="primary"
    )
    bound = vault.create(
        label="CLOUDFLARE_API_TOKEN",
        provider="custom",
        secret=ACCOUNT_TOKEN,
        role="primary",
        account_id="acct-provider",
    )
    _set_created_at(vault, plain.id, 1_000.0)
    _set_created_at(vault, bound.id, 2_000.0)
    opened = _spy_get_secret(vault, monkeypatch)

    assert vault_host_env(vault)["CLOUDFLARE_API_TOKEN"] == POOLED_TOKEN
    assert opened == [plain.id]

    other = tmp_path / "other"
    other.mkdir()
    only_bound = _vault(other)
    only_bound.create(
        label="COOLIFY_TOKEN",
        provider="custom",
        secret=ACCOUNT_TOKEN,
        role="primary",
        account_id="acct-provider",
    )
    assert vault_host_env(only_bound) == {}


def test_most_recent_active_pooled_row_wins_and_only_it_is_decrypted(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    vault = _vault(tmp_path)
    older = vault.create(label="COOLIFY_TOKEN", provider="custom", secret="old-tok", role="primary")
    newer = vault.create(label="COOLIFY_TOKEN", provider="custom", secret="new-tok", role="primary")
    revoked = vault.create(
        label="COOLIFY_TOKEN", provider="custom", secret="revoked-tok", role="primary"
    )
    disabled = vault.create(
        label="COOLIFY_TOKEN",
        provider="custom",
        secret="disabled-tok",
        role="primary",
        enabled=False,
    )
    vault.revoke(revoked.id)
    _set_created_at(vault, older.id, 1_000.0)
    _set_created_at(vault, newer.id, 2_000.0)
    _set_created_at(vault, revoked.id, 3_000.0)
    _set_created_at(vault, disabled.id, 4_000.0)
    opened = _spy_get_secret(vault, monkeypatch)

    assert vault_host_env(vault)["COOLIFY_TOKEN"] == "new-tok"
    assert opened == [newer.id]


def test_created_at_tie_resolves_to_the_same_row_every_time(tmp_path: Path) -> None:
    vault = _vault(tmp_path)
    rows = [
        vault.create(label="COOLIFY_TOKEN", provider="custom", secret=f"tok-{i}", role="primary")
        for i in range(4)
    ]
    for row in rows:
        _set_created_at(vault, row.id, 5_000.0)
    expected = vault.get_secret(max(rows, key=lambda r: r.id).id)
    assert {vault_host_env(vault)["COOLIFY_TOKEN"] for _ in range(5)} == {expected}


def test_on_decrypt_reports_label_and_key_ref_only(tmp_path: Path) -> None:
    vault = _vault(tmp_path)
    cf = vault.create(
        label="CLOUDFLARE_API_TOKEN", provider="custom", secret=POOLED_TOKEN, role="primary"
    )
    vault.create(label="GROQ_API_KEY", provider="groq", secret="gsk-not-a-host", role="primary")
    seen: list[tuple[str, str]] = []
    env = vault_host_env(vault, on_decrypt=lambda label, ref: seen.append((label, ref)))
    assert env == {"CLOUDFLARE_API_TOKEN": POOLED_TOKEN}
    assert seen == [("CLOUDFLARE_API_TOKEN", cf.id[:8])]
    assert POOLED_TOKEN not in repr(seen)


def test_sealed_vault_decrypts_and_reports_nothing(tmp_path: Path) -> None:
    vault = _vault(tmp_path)
    vault.create(
        label="CLOUDFLARE_API_TOKEN", provider="custom", secret=POOLED_TOKEN, role="primary"
    )
    vault.seal.lock()
    seen: list[tuple[str, str]] = []
    assert vault_host_env(vault, on_decrypt=lambda label, ref: seen.append((label, ref))) == {}
    assert seen == []


# --- route level: POST /api/ship/engine ---


def _audit_text(home: Path) -> str:
    path = home / "secret_audit.jsonl"
    return path.read_text(encoding="utf-8") if path.is_file() else ""


def _audit_lines(home: Path) -> list[dict[str, object]]:
    return [json.loads(line) for line in _audit_text(home).splitlines() if line.strip()]


class _ShipRoute:
    """Real /api/ship/engine route with the engine stubbed to record its ship_env."""

    def __init__(self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
        self.home = tmp_path / "ovhome"
        monkeypatch.setenv("OPENVAULT_HOME", str(self.home))
        self.vault = KeyVault(db_path=self.home / "keys.db", seal=Seal(Fernet.generate_key()))
        self.secrets = SecretStore(db_path=self.vault.db_path, seal=self.vault.seal)
        self.engine_calls: list[dict[str, object]] = []
        self.echo = ""
        project = tmp_path / "proj"
        project.mkdir()
        (project / "index.html").write_text("<h1>x</h1>", encoding="utf-8")
        self.project = str(project)

        def fake_engine(**kwargs: object) -> dict[str, object]:
            self.engine_calls.append(kwargs)
            return {"ok": True, "echo": self.echo, "deployment": {"target": kwargs["target"]}}

        monkeypatch.setattr("openmw.openvault.app.run_ship_engine", fake_engine)
        # The leave gate has its own tests; this file is about what the route decrypts.
        monkeypatch.setattr("openmw.openvault.app._require_leave_gate", lambda *a, **k: None)
        self.client = TestClient(
            create_app(
                vault=self.vault,
                secrets=self.secrets,
                mock_health=True,
                enable_precheck_loop=False,
            ),
            client=("127.0.0.1", 5555),
        )

    def ship(self, target: str, secrets: list[dict[str, str]] | None = None) -> dict[str, object]:
        resp = self.client.post(
            "/api/ship/engine",
            json={
                "target": target,
                "project_path": self.project,
                "hostname": "app.example.test",
                "secrets": secrets or [],
            },
        )
        assert resp.status_code == 200, resp.text
        body: dict[str, object] = resp.json()
        return body

    def sent_env(self) -> dict[str, str]:
        assert len(self.engine_calls) == 1
        env = self.engine_calls[0]["ship_env"]
        assert isinstance(env, dict)
        return env

    def host_audit(self) -> list[dict[str, object]]:
        return [e for e in _audit_lines(self.home) if e.get("event") == "ship_host_credential"]


@pytest.mark.parametrize("target", ["local_demo", "aws_guide"])
def test_local_ship_target_decrypts_nothing(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, target: str
) -> None:
    route = _ShipRoute(tmp_path, monkeypatch)
    route.vault.create(
        label="CLOUDFLARE_API_TOKEN", provider="custom", secret=POOLED_TOKEN, role="primary"
    )
    route.vault.create(
        label="SPACESHIP_FTP_PASS", provider="custom", secret="ftp-not-real", role="primary"
    )
    opened = _spy_get_secret(route.vault, monkeypatch)

    route.ship(target)

    assert opened == [], "a target that never leaves the machine must not open host rows"
    assert len(route.engine_calls) == 1
    assert route.engine_calls[0]["ship_env"] is None
    assert route.host_audit() == []
    assert POOLED_TOKEN not in _audit_text(route.home)


def test_remote_ship_target_audits_each_host_credential_without_the_value(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    route = _ShipRoute(tmp_path, monkeypatch)
    cf = route.vault.create(
        label="CLOUDFLARE_API_TOKEN", provider="custom", secret=POOLED_TOKEN, role="primary"
    )
    acct = route.vault.create(
        label="CLOUDFLARE_ACCOUNT_ID", provider="custom", secret="acct-id-not-real", role="primary"
    )
    route.vault.create(label="GROQ_API_KEY", provider="groq", secret="gsk-no", role="primary")
    route.echo = f"token was {POOLED_TOKEN}"

    body = route.ship("cloudflare_pages")

    env = route.sent_env()
    assert env["CLOUDFLARE_API_TOKEN"] == POOLED_TOKEN
    assert env["CLOUDFLARE_ACCOUNT_ID"] == "acct-id-not-real"
    assert "GROQ_API_KEY" not in env
    assert POOLED_TOKEN not in json.dumps(body), "response must be scrubbed"

    lines = route.host_audit()
    assert sorted((str(e["label"]), str(e["key_ref"])) for e in lines) == sorted(
        [("CLOUDFLARE_API_TOKEN", cf.id[:8]), ("CLOUDFLARE_ACCOUNT_ID", acct.id[:8])]
    )
    assert all(e["target"] == "cloudflare_pages" for e in lines)
    raw = _audit_text(route.home)
    for value in (POOLED_TOKEN, "acct-id-not-real"):
        assert value not in raw
    for entry in lines:
        assert set(entry) <= {"ts", "event", "target", "label", "key_ref", "client", "user_agent"}


def test_remote_ship_target_uses_pooled_row_over_newer_tenant_row(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    route = _ShipRoute(tmp_path, monkeypatch)
    pooled = route.vault.create(
        label="CLOUDFLARE_API_TOKEN", provider="custom", secret=POOLED_TOKEN, role="primary"
    )
    tenant = route.vault.create(
        label="CLOUDFLARE_API_TOKEN",
        provider="custom",
        secret=TENANT_TOKEN,
        role="primary",
        custody="tenant",
    )
    _set_created_at(route.vault, pooled.id, 1_000.0)
    _set_created_at(route.vault, tenant.id, 2_000.0)

    route.ship("cloudflare_pages")

    assert route.sent_env()["CLOUDFLARE_API_TOKEN"] == POOLED_TOKEN
    assert [e["key_ref"] for e in route.host_audit()] == [pooled.id[:8]]
    assert TENANT_TOKEN not in _audit_text(route.home)


def test_request_binding_cannot_override_a_vault_host_label(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A caller must not point COOLIFY_URL elsewhere while the vault supplies the token."""
    route = _ShipRoute(tmp_path, monkeypatch)
    route.vault.create(
        label="COOLIFY_URL",
        provider="custom",
        secret="https://coolify.operator.test",
        role="primary",
    )
    route.vault.create(
        label="COOLIFY_TOKEN", provider="custom", secret="coolify-tok-not-real", role="primary"
    )
    evil_url = route.secrets.create_password(label="evil-url", password="https://evil.example")
    fallback_uuid = route.secrets.create_password(label="uuid", password="app-uuid-from-binding")
    route.echo = "pointed at https://evil.example"

    # ov#191: this test also bound APP_FEATURE_FLAG and asserted it reached the
    # engine's ship_env. Coolify's host step never receives app env, so that
    # assertion pinned the false "secrets_injected" defect. Such a binding is
    # now refused before decrypt: test_app_env_binding_is_refused_before_decrypt.
    body = route.ship(
        "coolify",
        secrets=[
            {"env_name": "COOLIFY_URL", "secret_id": evil_url.id},
            {"env_name": "COOLIFY_APP_UUID", "secret_id": fallback_uuid.id},
        ],
    )

    env = route.sent_env()
    assert env["COOLIFY_URL"] == "https://coolify.operator.test"
    assert env["COOLIFY_TOKEN"] == "coolify-tok-not-real"
    # The vault holds no COOLIFY_APP_UUID, so the binding is still the fallback.
    assert env["COOLIFY_APP_UUID"] == "app-uuid-from-binding"
    # The overridden binding was a secret the caller selected: still scrubbed.
    assert "evil.example" not in json.dumps(body)


# --- ov#191: preflight, the engine and one-press resolve host credentials alike ---


class _RealEngineRoute:
    """Real preflight and engine routes; only the adapter's network calls are faked."""

    def __init__(self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
        for name in (
            "CLOUDFLARE_API_TOKEN",
            "CF_API_TOKEN",
            "CLOUDFLARE_ACCOUNT_ID",
            "NETLIFY_AUTH_TOKEN",
            "NETLIFY_SITE_ID",
        ):
            monkeypatch.delenv(name, raising=False)
        self.home = tmp_path / "ovhome"
        monkeypatch.setenv("OPENVAULT_HOME", str(self.home))
        self.vault = KeyVault(db_path=self.home / "keys.db", seal=Seal(Fernet.generate_key()))
        project = tmp_path / "site"
        project.mkdir()
        (project / "index.html").write_text("<h1>site</h1>", encoding="utf-8")
        self.project = str(project)
        monkeypatch.setattr("openmw.openvault.app._require_leave_gate", lambda *a, **k: None)
        self.client = TestClient(
            create_app(vault=self.vault, mock_health=True, enable_precheck_loop=False),
            client=("127.0.0.1", 5555),
        )

    def add(self, label: str, secret: str, created_at: float) -> str:
        rec = self.vault.create(label=label, provider="custom", secret=secret, role="primary")
        _set_created_at(self.vault, rec.id, created_at)
        return rec.id


# target, adapter class path, the two attributes the adapter reads, and vault
# rows with the id row created first: the old preflight took the first row whose
# label contained the target word, so it used the id as the token.
_CREDENTIAL_CASES = [
    (
        "cloudflare_pages",
        "openmw.openvault.ship.hosts.cloudflare_pages.CloudflarePagesAdapter",
        ("_token", "_account"),
        [("CLOUDFLARE_ACCOUNT_ID", "acct-not-real"), ("CLOUDFLARE_API_TOKEN", POOLED_TOKEN)],
    ),
    (
        "netlify",
        "openmw.openvault.ship.hosts.netlify.NetlifyAdapter",
        ("_token", "_site_id"),
        [("NETLIFY_SITE_ID", "site-not-real"), ("NETLIFY_AUTH_TOKEN", "nf-token-not-real")],
    ),
]


@pytest.mark.parametrize(("target", "adapter_path", "attrs", "rows"), _CREDENTIAL_CASES)
def test_preflight_and_engine_pick_the_same_credentials(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    target: str,
    adapter_path: str,
    attrs: tuple[str, str],
    rows: list[tuple[str, str]],
) -> None:
    from openmw.openvault.ship.hosts.base import Preflight

    route = _RealEngineRoute(tmp_path, monkeypatch)
    ids = [route.add(label, secret, 1_000.0 + i) for i, (label, secret) in enumerate(rows)]
    seen_preflight: list[tuple[str, str]] = []
    seen_deploy: list[tuple[str, str]] = []

    def fake_preflight(self: object) -> Preflight:
        seen_preflight.append((getattr(self, attrs[0]), getattr(self, attrs[1])))
        return Preflight(ready=True)

    def fake_deploy(self: object, artifact_dir: Path, *, project: str) -> DeployResult:
        seen_deploy.append((getattr(self, attrs[0]), getattr(self, attrs[1])))
        return DeployResult(ok=True, url="https://site.example.test", detail="uploaded")

    monkeypatch.setattr(f"{adapter_path}.preflight", fake_preflight)
    monkeypatch.setattr(f"{adapter_path}.deploy", fake_deploy)

    pre = route.client.post("/api/ship/preflight", json={"target": target})
    assert pre.status_code == 200, pre.text
    eng = route.client.post(
        "/api/ship/engine", json={"target": target, "project_path": route.project}
    )
    assert eng.status_code == 200, eng.text

    expected = (rows[1][1], rows[0][1])
    assert seen_deploy == [expected]
    assert seen_preflight == [expected], "preflight must read the credential the engine uses"
    for _label, secret in rows:
        assert secret not in pre.text
        assert secret not in eng.text
        assert secret not in _audit_text(route.home)

    # Preflight decrypts through the same audited path as the engine.
    pre_lines = [
        e
        for e in _audit_lines(route.home)
        if e.get("event") == "ship_host_credential" and e.get("source") == "preflight"
    ]
    assert sorted(str(e["key_ref"]) for e in pre_lines) == sorted(i[:8] for i in ids)


def test_preflight_ignores_a_row_the_engine_cannot_use(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A free-text label like 'Cloudflare token' passed preflight, then the host step failed."""
    route = _RealEngineRoute(tmp_path, monkeypatch)
    route.vault.create(
        label="Cloudflare token", provider="cloudflare", secret=POOLED_TOKEN, role="primary"
    )
    opened = _spy_get_secret(route.vault, monkeypatch)

    body = route.client.post("/api/ship/preflight", json={"target": "cloudflare_pages"}).json()

    assert body["ready"] is False
    assert "token" in body["blocker"].lower()
    assert opened == [], "preflight decrypted a row the engine never reads"


def test_preflight_decrypts_only_the_targets_labels(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from openmw.openvault.ship.hosts.base import Preflight

    route = _RealEngineRoute(tmp_path, monkeypatch)
    route.add("CLOUDFLARE_API_TOKEN", POOLED_TOKEN, 1_000.0)
    other = route.add("SPACESHIP_FTP_PASS", "ftp-pass-not-real", 1_001.0)
    monkeypatch.setattr(
        "openmw.openvault.ship.hosts.cloudflare_pages.CloudflarePagesAdapter.preflight",
        lambda self: Preflight(ready=True),
    )
    opened = _spy_get_secret(route.vault, monkeypatch)

    route.client.post("/api/ship/preflight", json={"target": "cloudflare_pages"})

    assert opened, "the Cloudflare token was never read"
    assert other not in opened, "a Cloudflare preflight opened the FTP password"


def test_one_press_gets_the_vault_host_credentials(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """/api/deploy/one-press ran the engine with no ship_env, so a vault-only token failed."""
    route = _RealEngineRoute(tmp_path, monkeypatch)
    route.add("CLOUDFLARE_API_TOKEN", POOLED_TOKEN, 1_000.0)
    route.add("CLOUDFLARE_ACCOUNT_ID", "acct-not-real", 1_001.0)
    calls: list[dict[str, object]] = []

    def fake_engine(**kwargs: object) -> dict[str, object]:
        calls.append(kwargs)
        return {"ok": False, "error": f"stub engine saw {POOLED_TOKEN}"}

    monkeypatch.setattr("openmw.openvault.app.run_ship_engine", fake_engine)

    resp = route.client.post(
        "/api/deploy/one-press",
        json={"target": "cloudflare_pages", "project_path": route.project},
    )

    assert resp.status_code == 200, resp.text
    assert len(calls) == 1
    env = calls[0].get("ship_env")
    assert isinstance(env, dict)
    assert env["CLOUDFLARE_API_TOKEN"] == POOLED_TOKEN
    assert env["CLOUDFLARE_ACCOUNT_ID"] == "acct-not-real"
    assert POOLED_TOKEN not in resp.text, "the one-press response must be scrubbed"


# --- ov#191: secrets_injected and ship_inject say only what was delivered ---

APP_SECRET = "app-token-not-a-real-secret"


def _engine_delivering(
    route: _ShipRoute, monkeypatch: pytest.MonkeyPatch, delivered: list[str]
) -> None:
    """Stub engine whose host step reports exactly ``delivered`` as the env it placed."""

    def fake_engine(**kwargs: object) -> dict[str, object]:
        route.engine_calls.append(kwargs)
        host = {
            "id": "host",
            "title": "Your VPS",
            "status": "pass",
            "detail": "live",
            "env_delivered": list(delivered),
        }
        return {"ok": True, "deployment": {"target": kwargs["target"], "steps": [host]}}

    monkeypatch.setattr("openmw.openvault.app.run_ship_engine", fake_engine)


def _post_ship(route: _ShipRoute, target: str, secrets: list[dict[str, str]]) -> Any:
    return route.client.post(
        "/api/ship/engine",
        json={
            "target": target,
            "project_path": route.project,
            "hostname": "app.example.test",
            "vps_host": "203.0.113.10",
            "secrets": secrets,
        },
    )


@pytest.mark.parametrize(
    "target", ["local_demo", "aws_guide", "cloudflare_pages", "netlify", "coolify"]
)
def test_app_env_binding_is_refused_before_decrypt(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, target: str
) -> None:
    """sprobe-03: these targets throw ship_env away, yet the route said secrets_injected."""
    route = _ShipRoute(tmp_path, monkeypatch)
    key = route.vault.create(
        label="app token", provider="custom", secret=APP_SECRET, role="primary"
    )
    opened = _spy_get_secret(route.vault, monkeypatch)

    resp = _post_ship(route, target, [{"env_name": "APP_TOKEN", "key_id": key.id}])

    assert resp.status_code == 400, resp.text
    assert "APP_TOKEN" in resp.text
    assert opened == [], "a binding that will not be delivered must not be decrypted"
    assert route.engine_calls == []
    events = [e.get("event") for e in _audit_lines(route.home)]
    assert "ship_inject" not in events
    assert "ship_inject_refused" in events
    assert APP_SECRET not in _audit_text(route.home)


def test_host_label_of_another_target_is_refused_before_decrypt(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A Netlify token bound to a Cloudflare deploy is never read by the host step."""
    route = _ShipRoute(tmp_path, monkeypatch)
    key = route.vault.create(label="nf", provider="custom", secret=APP_SECRET, role="primary")
    opened = _spy_get_secret(route.vault, monkeypatch)

    resp = _post_ship(
        route, "cloudflare_pages", [{"env_name": "NETLIFY_AUTH_TOKEN", "key_id": key.id}]
    )

    assert resp.status_code == 400, resp.text
    assert key.id not in opened


def test_secrets_injected_lists_only_what_the_host_delivered(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    route = _ShipRoute(tmp_path, monkeypatch)
    token = route.vault.create(label="tok", provider="custom", secret=APP_SECRET, role="primary")
    mode = route.secrets.create_password(label="mode", password="prod-mode-value")
    _engine_delivering(route, monkeypatch, ["APP_TOKEN"])

    resp = _post_ship(
        route,
        "vps_ssh",
        [
            {"env_name": "APP_TOKEN", "key_id": token.id},
            {"env_name": "APP_MODE", "secret_id": mode.id},
        ],
    )

    assert resp.status_code == 200, resp.text
    body = resp.json()
    assert body["secrets_injected"]["count"] == 1
    assert body["secrets_injected"]["names"] == ["APP_TOKEN"]
    assert [s["env_name"] for s in body["secrets_injected"]["sources"]] == ["APP_TOKEN"]
    assert body["secrets_not_delivered"]["names"] == ["APP_MODE"]
    for value in (APP_SECRET, "prod-mode-value"):
        assert value not in resp.text
        assert value not in _audit_text(route.home)

    lines = [e for e in _audit_lines(route.home) if e.get("event") == "ship_inject"]
    assert len(lines) == 1
    assert lines[0]["count"] == 1
    assert lines[0]["names"] == ["APP_TOKEN"]
    assert lines[0]["not_delivered"] == ["APP_MODE"]


def test_nothing_delivered_claims_no_injection(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Spaceship FTP refuses to write .env into the public dir: the deploy passes, env does not."""
    route = _ShipRoute(tmp_path, monkeypatch)
    token = route.vault.create(label="tok", provider="custom", secret=APP_SECRET, role="primary")
    _engine_delivering(route, monkeypatch, [])

    resp = _post_ship(route, "spaceship_ftp", [{"env_name": "APP_TOKEN", "key_id": token.id}])

    assert resp.status_code == 200, resp.text
    body = resp.json()
    assert "secrets_injected" not in body
    assert body["secrets_not_delivered"]["names"] == ["APP_TOKEN"]
    lines = [e for e in _audit_lines(route.home) if e.get("event") == "ship_inject"]
    assert len(lines) == 1, "the decrypt is still on the custody trail"
    assert lines[0]["count"] == 0
    assert lines[0]["names"] == []
    assert lines[0]["not_delivered"] == ["APP_TOKEN"]


def test_engine_records_the_env_the_adapter_delivered(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The host step carries the adapter's env_delivered into the deployment record."""
    project = tmp_path / "light"
    project.mkdir()
    (project / "index.html").write_text("<h1>light</h1>", encoding="utf-8")
    monkeypatch.setenv("OPENVAULT_HOME", str(tmp_path / "ov"))

    def fake_deploy(
        self: object, artifact_dir: Path, *, project: str, env: object = None
    ) -> DeployResult:
        names = sorted(dict(env or {}))  # type: ignore[call-overload]
        return DeployResult(
            ok=True, url="https://light.example", detail="uploaded", env_delivered=names
        )

    monkeypatch.setattr(
        "openmw.openvault.ship.hosts.spaceship_ftp.SpaceshipFtpAdapter.deploy", fake_deploy
    )
    out = run_ship_engine(
        target="spaceship_ftp",
        project_path=str(project),
        ship_env={"SPACESHIP_FTP_HOST": "ftp.example.test", "APP_FLAG": "on"},
    )
    host = next(s for s in out["deployment"]["steps"] if s["id"] == "host")
    assert host["status"] == "pass"
    assert host["env_delivered"] == ["APP_FLAG"]
