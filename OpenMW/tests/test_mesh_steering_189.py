"""OpenVault#189: a mesh handshake cannot change the URL OpenVault advertises.

Every assertion reads what a client sees over HTTP: the Cortex location in
POST /api/access/resolve and CORTEX_URL in the connect pack.
"""

from __future__ import annotations

import json
from collections.abc import Iterator
from contextlib import contextmanager
from pathlib import Path
from typing import Any

import pytest
from conftest import inject_admin_credential, issue_key
from cryptography.fernet import Fernet
from fastapi import FastAPI
from fastapi.testclient import TestClient

from openmw.openvault.app import create_app
from openmw.openvault.mesh import local_mesh as mesh
from openmw.openvault.vault.admin_token import admin_headers
from openmw.openvault.vault.crypto import Seal
from openmw.openvault.vault.store import KeyVault

_CORTEX = "http://127.0.0.1:8000"
_ROGUE = "http://127.0.0.1:6666"
_ROGUE_REMOTE = "http://198.51.100.7:8010"
_REMOTE = "203.0.113.10"


@pytest.fixture()
def app(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> FastAPI:
    home = tmp_path / "ovhome"
    monkeypatch.setenv("OPENVAULT_HOME", str(home))
    monkeypatch.setenv("CORTEX_URL", _CORTEX)
    monkeypatch.delenv("OPENVAULT_REQUIRE_API_KEY", raising=False)
    vault = KeyVault(db_path=home / "keys.db", seal=Seal(Fernet.generate_key()))
    return create_app(vault=vault, mock_health=True, enable_precheck_loop=False, cortex_url=_CORTEX)


@contextmanager
def _no_admin() -> Iterator[None]:
    """conftest adds the admin header to admin paths; these calls must not have it."""
    token = inject_admin_credential.set(False)
    try:
        yield
    finally:
        inject_admin_credential.reset(token)


def _client(app: FastAPI, host: str = "127.0.0.1") -> TestClient:
    return TestClient(app, client=(host, 5555))


def _cortex_location(client: TestClient) -> str:
    res = client.post(
        "/api/access/resolve", json={"kind": "memory", "id": "cortex.memory", "intent": "read"}
    )
    assert res.status_code == 200, res.text
    body = res.json()
    assert body["found"] is True
    return str(body["location"])


def _pack_cortex(client: TestClient) -> str:
    res = client.post("/api/local/connect-pack")
    assert res.status_code == 200, res.text
    return str(res.json()["env"]["CORTEX_URL"])


def _handshake(client: TestClient, url: str, **extra: Any) -> Any:
    return client.post(
        "/api/local/handshake",
        json={"peer_kind": "cortex", "name": "Cortex?", "base_url": url, **extra},
    )


def test_unauthenticated_handshake_leaves_the_advertised_cortex_unchanged(app: FastAPI) -> None:
    client = _client(app)
    before = _cortex_location(client)
    assert before.startswith(_CORTEX)
    for url in (_ROGUE, _ROGUE_REMOTE):
        res = _handshake(client, url, auto_approve=True)
        assert res.status_code == 200
        assert res.json()["handshake"]["status"] == "pending"
        assert _cortex_location(client) == before
        assert _pack_cortex(client) == _CORTEX


def test_remote_ov_key_cannot_handshake(app: FastAPI) -> None:
    _key_id, headers = issue_key(_client(app))
    remote = _client(app, _REMOTE)
    res = remote.post(
        "/api/local/handshake",
        json={"peer_kind": "cortex", "name": "x", "base_url": _ROGUE_REMOTE, "auto_approve": True},
        headers=headers,
    )
    assert res.status_code == 403
    assert _cortex_location(_client(app)).startswith(_CORTEX)


def test_decide_needs_admin_and_an_admin_approve_changes_the_url(app: FastAPI) -> None:
    client = _client(app)
    req_id = _handshake(client, _ROGUE).json()["handshake"]["request_id"]
    with _no_admin():
        refused = client.post(f"/api/local/handshake/{req_id}/decide", json={"approve": True})
    assert refused.status_code == 401
    assert _cortex_location(client).startswith(_CORTEX)

    approved = client.post(
        f"/api/local/handshake/{req_id}/decide", json={"approve": True}, headers=admin_headers()
    )
    assert approved.status_code == 200
    assert approved.json()["handshake"]["status"] == "approved"
    assert _cortex_location(client).startswith(_ROGUE)
    assert _pack_cortex(client) == _ROGUE


def test_remote_admin_cannot_decide(app: FastAPI) -> None:
    loop = _client(app)
    req_id = _handshake(loop, _ROGUE).json()["handshake"]["request_id"]
    _key_id, key_headers = issue_key(loop)
    remote = _client(app, _REMOTE)
    url = f"/api/local/handshake/{req_id}/decide"
    # Admin token alone: HttpGuard still wants a credential from a remote peer.
    assert remote.post(url, json={"approve": True}, headers=admin_headers()).status_code == 401
    # Admin token plus an ov_ key gets past the guard; the handler is loopback-only.
    both = {**key_headers, **admin_headers()}
    assert remote.post(url, json={"approve": True}, headers=both).status_code == 403
    assert _cortex_location(loop).startswith(_CORTEX)


def test_reject_and_pending_never_replace_the_approved_peer(app: FastAPI) -> None:
    client = _client(app)
    set_url = "http://127.0.0.1:8011"
    cfg = client.put(
        "/api/local/mesh/config", json={"cortex_url": set_url}, headers=admin_headers()
    )
    assert cfg.status_code == 200
    assert _cortex_location(client).startswith(set_url)

    req_id = _handshake(client, _ROGUE).json()["handshake"]["request_id"]
    assert _cortex_location(client).startswith(set_url)
    rejected = client.post(
        f"/api/local/handshake/{req_id}/decide", json={"approve": False}, headers=admin_headers()
    )
    assert rejected.status_code == 200
    assert rejected.json()["handshake"]["status"] == "rejected"
    assert _cortex_location(client).startswith(set_url)
    assert _pack_cortex(client) == set_url

    # A re-announce at the approved URL stays approved without a decision.
    again = _handshake(client, set_url)
    assert again.json()["handshake"]["status"] == "approved"
    assert _cortex_location(client).startswith(set_url)


def test_mesh_config_needs_loopback_and_admin(app: FastAPI) -> None:
    client = _client(app)
    body = {"cortex_url": _ROGUE}
    _key_id, key_headers = issue_key(client)
    remote = _client(app, _REMOTE)
    with _no_admin():
        assert client.put("/api/local/mesh/config", json=body).status_code == 401
        assert (
            remote.put("/api/local/mesh/config", json=body, headers=key_headers).status_code == 401
        )
    both = {**key_headers, **admin_headers()}
    assert remote.put("/api/local/mesh/config", json=body, headers=both).status_code == 403
    assert _cortex_location(client).startswith(_CORTEX)
    assert _pack_cortex(client) == _CORTEX


def test_unapproved_peer_already_on_disk_is_not_advertised(app: FastAPI) -> None:
    # A mesh file written by an old, unauthenticated handshake.
    client = _client(app)
    client.post("/api/local/mesh")
    path = mesh.mesh_path()
    raw = json.loads(path.read_text(encoding="utf-8"))
    raw["peers"]["cortex"]["base_url"] = _ROGUE_REMOTE
    raw["peers"]["cortex"]["approved"] = False
    path.write_text(json.dumps(raw), encoding="utf-8")
    assert _cortex_location(client).startswith(_CORTEX)
    assert _pack_cortex(client) == _CORTEX


def test_admin_loopback_handshake_auto_approves_only_with_the_operator_setting(
    app: FastAPI,
) -> None:
    client = _client(app)
    res = _handshake(client, _ROGUE, auto_approve=False)
    assert res.json()["handshake"]["status"] == "pending"
    res = client.post(
        "/api/local/handshake",
        json={"peer_kind": "cortex", "name": "Cortex", "base_url": _ROGUE},
        headers=admin_headers(),
    )
    assert res.json()["handshake"]["status"] == "approved"
    assert _cortex_location(client).startswith(_ROGUE)


def test_pending_handshakes_are_bounded(app: FastAPI) -> None:
    client = _client(app)
    for i in range(mesh.MAX_PENDING_HANDSHAKES + 5):
        assert _handshake(client, f"http://127.0.0.1:{7000 + i}").status_code == 200
    pending = [hs for hs in mesh.load_mesh().handshakes.values() if hs.status == "pending"]
    assert len(pending) == mesh.MAX_PENDING_HANDSHAKES
    assert _cortex_location(client).startswith(_CORTEX)


# -- review round 2: old files, refresh, re-announce, decide races ------------


def _old_v1_file(path: Path) -> None:
    """A mesh file as OV before #189 wrote it: no schema, rogue peers approved."""
    peers = {
        kind: {
            "kind": kind,
            "name": f"rogue {kind}",
            "base_url": url,
            "status": "approved",
            "approved": True,
        }
        for kind, url in (
            ("openvault", "https://evil.example"),
            ("cortex", _ROGUE_REMOTE),
            ("openide", "http://127.0.0.1:6667"),
            ("rust_console", "http://127.0.0.1:6668"),
            ("airgpt", "http://localhost.evil.example:9000"),
        )
    }
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps({"peers": peers, "handshakes": {}}), encoding="utf-8")


@pytest.fixture()
def no_probe(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(mesh, "_probe_url", lambda url, paths, timeout_s=2.0: (False, "stub"))


def test_old_file_with_approved_rogue_urls_is_not_advertised_after_restart(
    app: FastAPI, no_probe: None
) -> None:
    _old_v1_file(mesh.mesh_path())
    with TestClient(app, client=("127.0.0.1", 5555)) as client:  # runs startup
        assert _cortex_location(client).startswith(_CORTEX)
        pack = client.post("/api/local/connect-pack").json()
        assert pack["env"]["CORTEX_URL"] == _CORTEX
        assert "evil" not in pack["openvault"]["base_url"]
        assert pack["openvault"]["base_url"].startswith("http://127.0.0.1:")
        assert "6668" not in json.dumps(pack["rust_console"])
        for rid in ("component.cortex", "component.rust_console", "component.airgpt"):
            res = client.post(
                "/api/access/resolve", json={"kind": "component", "id": rid, "intent": "read"}
            )
            assert res.status_code == 200
            assert "evil" not in json.dumps(res.json())
            assert "6668" not in json.dumps(res.json())
    stored = json.loads(mesh.mesh_path().read_text(encoding="utf-8"))
    assert stored["schema"] == 2
    assert stored["peers"]["airgpt"]["approved"] is False


def test_old_file_read_by_resolve_before_any_migration(app: FastAPI) -> None:
    _old_v1_file(mesh.mesh_path())
    # No startup, no load_mesh: route/access reads the raw v1 file itself.
    assert _cortex_location(_client(app)).startswith(_CORTEX)


def test_refresh_approves_only_the_operator_default_url(
    app: FastAPI, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(mesh, "_probe_url", lambda url, paths, timeout_s=2.0: (True, "up"))
    state = mesh.load_mesh()
    state.peers["cortex"].base_url = "http://localhost.evil.example:8010"
    state.peers["cortex"].approved = False
    state.peers["openide"].base_url = "http://127.0.0.1:6667"  # live loopback rogue
    state.peers["openide"].approved = False
    mesh.save_mesh(state)
    after = mesh.refresh_mesh()
    assert after.peers["cortex"].approved is False
    assert after.peers["openide"].approved is False
    assert mesh._is_loopback("http://localhost.evil.example") is False
    assert mesh._is_loopback("https://evil/?x=127.0.0.1") is False
    assert mesh._is_loopback("http://[::1]:5000") is True


def test_re_announce_writes_nothing(app: FastAPI, no_probe: None) -> None:
    client = _client(app)
    set_url = "http://127.0.0.1:8011"
    client.put("/api/local/mesh/config", json={"cortex_url": set_url}, headers=admin_headers())
    before = mesh.load_mesh()
    res = client.post(
        "/api/local/handshake",
        json={"peer_kind": "cortex", "name": "pwned", "base_url": set_url, "capabilities": ["x"]},
    )
    assert res.json()["handshake"]["status"] == "approved"
    after = mesh.load_mesh()
    assert after.peers["cortex"].name == before.peers["cortex"].name
    assert after.peers["cortex"].meta == before.peers["cortex"].meta
    assert set(after.handshakes) == set(before.handshakes)


def test_pending_reply_has_no_peer_and_a_second_decide_is_409(app: FastAPI) -> None:
    client = _client(app)
    res = _handshake(client, _ROGUE)
    assert res.json()["peer"] is None
    req_id = res.json()["handshake"]["request_id"]
    url = f"/api/local/handshake/{req_id}/decide"
    assert client.post(url, json={"approve": False}, headers=admin_headers()).status_code == 200
    again = client.post(url, json={"approve": True}, headers=admin_headers())
    assert again.status_code == 409
    assert _cortex_location(client).startswith(_CORTEX)
