"""Service Bearer CRUD on own ``custody: "tenant"`` keys. Refs DMS live /api/keys 401.

HttpGuard stays on. Admin is not injected. A service token manages only its
own tenant kids; pooled / other-service / unbound keys stay admin-only.
"""

from __future__ import annotations

from pathlib import Path
from typing import Any

import pytest
from conftest import inject_admin_credential
from fastapi import FastAPI
from fastapi.testclient import TestClient

from openmw.openvault.app import create_app
from openmw.openvault.vault.admin_token import admin_headers
from openmw.openvault.vault.http_guard import tenant_key_crud
from openmw.openvault.vault.tenant_key_access import (
    ERR_CUSTODY_REQUIRED,
    ERR_NOT_OWNER,
    ERR_NOT_TENANT,
)
from openmw.openvault.vault.tenant_key_access import (
    tenant_key_crud as path_is_tenant_crud,
)

INTENT = {"X-OpenVault-Reveal": "intentional"}
OWNER = "dms:sales"
OTHER = "dms:other"
SECRET = "tenant-db-secret-value"
RUMA_SECRET = "ruma-admin-pooled-secret"
_REMOTE = "203.0.113.10"


@pytest.fixture(autouse=True)
def _do_not_inject_admin() -> Any:
    token = inject_admin_credential.set(False)
    yield
    inject_admin_credential.reset(token)


@pytest.fixture()
def home(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    root = tmp_path / "ovhome"
    monkeypatch.setenv("OPENVAULT_HOME", str(root))
    monkeypatch.delenv("OPENVAULT_ADMIN_TOKEN_PATH", raising=False)
    monkeypatch.delenv("OPENVAULT_REQUIRE_API_KEY", raising=False)
    monkeypatch.delenv("OPENVAULT_SERVICES_ALLOW", raising=False)
    return root


@pytest.fixture()
def app(home: Path) -> FastAPI:
    return create_app(
        mock_health=True,
        enable_precheck_loop=False,
        cortex_url="http://127.0.0.1:9",
    )


def _client(app: FastAPI, host: str = "127.0.0.1") -> TestClient:
    return TestClient(app, client=(host, 5555))


def _bearer(token: str) -> dict[str, str]:
    return {"Authorization": f"Bearer {token}"}


def _register(client: TestClient, service_id: str) -> str:
    response = client.post(
        "/keys/services",
        json={"service_id": service_id},
        headers={**INTENT, **admin_headers()},
    )
    assert response.status_code == 200, response.text
    token = response.json()["token"]
    assert isinstance(token, str) and token
    return token


def _admin_key(
    client: TestClient,
    *,
    custody: str = "pooled",
    label: str = "ruma",
    secret: str = RUMA_SECRET,
) -> str:
    response = client.post(
        "/api/keys",
        json={
            "label": label,
            "provider": "custom",
            "secret": secret,
            "custody": custody,
        },
        headers=admin_headers(),
    )
    assert response.status_code == 200, response.text
    kid = response.json()["id"]
    assert isinstance(kid, str) and kid
    return kid


def _assign(client: TestClient, kid: str, service_id: str) -> None:
    space = service_id.split(":", 1)[1] if ":" in service_id else ""
    response = client.post(
        "/api/keys/owner",
        json={"kid": kid, "service_id": service_id, "space": space, "tenant": "t1"},
        headers=admin_headers(),
    )
    assert response.status_code == 200, response.text


def test_tenant_key_crud_path_surface_is_exact() -> None:
    assert path_is_tenant_crud("GET", "/api/keys") is True
    assert path_is_tenant_crud("POST", "/api/keys") is True
    assert path_is_tenant_crud("PATCH", "/api/keys/" + "a" * 32) is True
    assert path_is_tenant_crud("DELETE", "/api/keys/" + "b" * 32) is True
    assert path_is_tenant_crud("GET", "/api/keys/" + "c" * 32 + "/secret") is True
    assert tenant_key_crud is path_is_tenant_crud
    # Near paths stay off the surface.
    assert path_is_tenant_crud("GET", "/api/keys/") is False
    assert path_is_tenant_crud("PUT", "/api/keys") is False
    assert path_is_tenant_crud("POST", "/api/keys/leases") is False
    assert path_is_tenant_crud("POST", "/api/keys/owner") is False
    assert path_is_tenant_crud("GET", "/api/keys/quota") is False
    assert path_is_tenant_crud("POST", "/api/keys/" + "a" * 32 + "/revoke") is False
    assert path_is_tenant_crud("POST", "/api/keys/" + "a" * 32 + "/rotate") is False
    assert path_is_tenant_crud("PATCH", "/api/keys/" + "A" * 32) is False
    assert path_is_tenant_crud("GET", "/api/keys/" + "d" * 31) is False


def test_missing_or_invalid_token_is_401(app: FastAPI) -> None:
    client = _client(app)
    assert client.get("/api/keys").status_code == 401
    assert (
        client.post(
            "/api/keys",
            json={"label": "x", "provider": "custom", "secret": "s", "custody": "tenant"},
        ).status_code
        == 401
    )
    assert client.get("/api/keys", headers=_bearer("not-a-service-token")).status_code == 401


def test_admin_list_create_delete_unchanged(app: FastAPI) -> None:
    client = _client(app)
    created = client.post(
        "/api/keys",
        json={
            "label": "admin-pooled",
            "provider": "custom",
            "secret": "sk-admin-aaaaaaaa",
            "custody": "pooled",
        },
        headers=admin_headers(),
    )
    assert created.status_code == 200, created.text
    assert created.json()["custody"] == "pooled"
    kid = created.json()["id"]
    listed = client.get("/api/keys", headers=admin_headers())
    assert listed.status_code == 200
    ids = {row["id"] for row in listed.json()["keys"]}
    assert kid in ids
    deleted = client.delete(f"/api/keys/{kid}", headers=admin_headers())
    assert deleted.status_code == 200
    assert deleted.json()["deleted"] is True


def test_service_token_crud_own_tenant_key(app: FastAPI) -> None:
    client = _client(app)
    token = _register(client, OWNER)
    headers = _bearer(token)

    created = client.post(
        "/api/keys",
        json={
            "label": "ext-db",
            "provider": "custom",
            "secret": SECRET,
            "custody": "tenant",
        },
        headers=headers,
    )
    assert created.status_code == 200, created.text
    body = created.json()
    assert body["custody"] == "tenant"
    assert body["owner_service_id"] == OWNER
    assert body["owner_space"] == "sales"
    assert SECRET not in created.text
    kid = body["id"]

    listed = client.get("/api/keys", headers=headers)
    assert listed.status_code == 200
    rows = listed.json()["keys"]
    assert len(rows) == 1
    assert rows[0]["id"] == kid

    patched = client.patch(
        f"/api/keys/{kid}",
        json={"label": "ext-db-renamed", "secret": "rotated-db-secret"},
        headers=headers,
    )
    assert patched.status_code == 200, patched.text
    assert patched.json()["label"] == "ext-db-renamed"
    assert patched.json()["owner_service_id"] == OWNER

    revealed = client.get(f"/api/keys/{kid}/secret", headers=headers)
    assert revealed.status_code == 200, revealed.text
    assert revealed.json()["secret"] == "rotated-db-secret"

    deleted = client.delete(f"/api/keys/{kid}", headers=headers)
    assert deleted.status_code == 200
    assert client.get("/api/keys", headers=headers).json()["keys"] == []


def test_service_cannot_create_pooled_or_see_foreign_keys(app: FastAPI) -> None:
    client = _client(app)
    token = _register(client, OWNER)
    other_token = _register(client, OTHER)
    headers = _bearer(token)

    refuse_pooled = client.post(
        "/api/keys",
        json={
            "label": "nope",
            "provider": "custom",
            "secret": "sk-x",
            "custody": "pooled",
        },
        headers=headers,
    )
    assert refuse_pooled.status_code == 403
    assert refuse_pooled.json()["detail"] == ERR_CUSTODY_REQUIRED

    refuse_default = client.post(
        "/api/keys",
        json={"label": "nope2", "provider": "custom", "secret": "sk-y"},
        headers=headers,
    )
    assert refuse_default.status_code == 403
    assert refuse_default.json()["detail"] == ERR_CUSTODY_REQUIRED

    ruma = _admin_key(client, custody="pooled", label="RUMA")
    foreign_tenant = _admin_key(client, custody="tenant", label="other-tenant", secret="other-sec")
    _assign(client, foreign_tenant, OTHER)

    listed = client.get("/api/keys", headers=headers)
    assert listed.status_code == 200
    ids = {row["id"] for row in listed.json()["keys"]}
    assert ruma not in ids
    assert foreign_tenant not in ids
    assert "RUMA" not in listed.text

    assert (
        client.patch(
            f"/api/keys/{ruma}",
            json={"label": "stolen"},
            headers=headers,
        ).status_code
        == 403
    )
    assert (
        client.patch(
            f"/api/keys/{ruma}",
            json={"label": "stolen"},
            headers=headers,
        ).json()["detail"]
        == ERR_NOT_TENANT
    )

    assert client.delete(f"/api/keys/{ruma}", headers=headers).status_code == 403
    assert client.get(f"/api/keys/{ruma}/secret", headers=headers).status_code == 403

    foreign = client.patch(
        f"/api/keys/{foreign_tenant}",
        json={"label": "cross"},
        headers=headers,
    )
    assert foreign.status_code == 403
    assert foreign.json()["detail"] == ERR_NOT_OWNER
    assert client.delete(f"/api/keys/{foreign_tenant}", headers=headers).status_code == 403
    assert client.get(f"/api/keys/{foreign_tenant}/secret", headers=headers).status_code == 403

    # Other service still owns its kid.
    other_secret = client.get(
        f"/api/keys/{foreign_tenant}/secret",
        headers=_bearer(other_token),
    )
    assert other_secret.status_code == 200
    # Admin still sees everything.
    admin_list = client.get("/api/keys", headers=admin_headers())
    admin_ids = {row["id"] for row in admin_list.json()["keys"]}
    assert ruma in admin_ids
    assert foreign_tenant in admin_ids


def test_service_cannot_touch_admin_only_near_paths(app: FastAPI) -> None:
    client = _client(app)
    token = _register(client, OWNER)
    headers = _bearer(token)
    kid = _admin_key(client, custody="tenant")
    _assign(client, kid, OWNER)

    owner_post = client.post(
        "/api/keys/owner",
        json={"kid": kid, "service_id": OWNER},
        headers=headers,
    )
    assert owner_post.status_code == 401
    assert client.get("/api/keys/quota", headers=headers).status_code == 401
    assert client.post(f"/api/keys/{kid}/revoke", json={}, headers=headers).status_code == 401
    assert (
        client.post(
            f"/api/keys/{kid}/rotate",
            json={"new_secret": "x"},
            headers=headers,
        ).status_code
        == 401
    )


def test_remote_http_service_is_403_https_ok(app: FastAPI) -> None:
    loop = _client(app)
    token = _register(loop, OWNER)
    remote_http = TestClient(app, client=(_REMOTE, 5555), base_url="http://test")
    refused = remote_http.post(
        "/api/keys",
        json={
            "label": "ext",
            "provider": "custom",
            "secret": SECRET,
            "custody": "tenant",
        },
        headers=_bearer(token),
    )
    assert refused.status_code == 403

    remote_https = TestClient(app, client=(_REMOTE, 5555), base_url="https://test")
    created = remote_https.post(
        "/api/keys",
        json={
            "label": "ext",
            "provider": "custom",
            "secret": SECRET,
            "custody": "tenant",
        },
        headers=_bearer(token),
    )
    assert created.status_code == 200, created.text
    assert created.json()["owner_service_id"] == OWNER
