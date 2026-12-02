"""OV-209: an issued ov_ key cannot read or write the account or cloud planes.

``/api/accounts`` and ``/api/cloud`` are admin roots. ``path_needs_admin``
covers every method. The existing ``_ACCOUNT_KEY`` rule stays. A later narrow
view is a scoped route filtered on the caller's api_key_id (the ``/api/usage``
pattern), not a bare bearer check.

Run: uv run pytest tests/test_accounts_cloud_admin_gate.py -q
"""

from __future__ import annotations

import re
from pathlib import Path
from typing import Any

import pytest
from conftest import inject_admin_credential, issue_key
from cryptography.fernet import Fernet
from fastapi import FastAPI
from fastapi.testclient import TestClient

from openmw.openvault.app import create_app
from openmw.openvault.vault.admin_token import admin_headers, path_needs_admin
from openmw.openvault.vault.crypto import Seal
from openmw.openvault.vault.store import KeyVault

_LOOPBACK = "127.0.0.1"
# TEST-NET-3, the same remote peer the guard suite already uses.
_REMOTE = "203.0.113.10"
_READS = frozenset({"GET", "HEAD"})
_WRITES = frozenset({"POST", "PUT", "PATCH", "DELETE"})
_GUARD_TYPES = frozenset({"openvault_unauthenticated", "openvault_forbidden"})
_PARAM = re.compile(r"\{[^}]+\}")
_ROOTS = ("/api/accounts", "/api/cloud")
#: Floor, not the walk list. A route added under either root is covered by the
#: walk below. Dropping one of these from the app fails this test on purpose.
_FLOOR: frozenset[tuple[str, str]] = frozenset(
    {
        ("GET", "/api/accounts"),
        ("POST", "/api/accounts"),
        ("GET", "/api/accounts/{account_id}"),
        ("POST", "/api/accounts/{account_id}/relay"),
        ("POST", "/api/accounts/{account_id}/keys"),
        ("POST", "/api/accounts/{account_id}/incident"),
        ("POST", "/api/accounts/{account_id}/cortex-key"),
        ("GET", "/api/cloud/rules"),
        ("GET", "/api/cloud/devices"),
        ("POST", "/api/cloud/firewall/check"),
        ("GET", "/api/cloud/shares"),
        ("POST", "/api/cloud/shares"),
        ("GET", "/api/cloud/shares/{share_id}"),
        ("GET", "/api/cloud/sessions"),
        ("POST", "/api/cloud/sessions"),
        ("GET", "/api/cloud/sessions/{session_id}"),
        ("POST", "/api/cloud/sessions/{session_id}/join"),
        ("POST", "/api/cloud/sessions/{session_id}/events"),
    }
)
_ADMIN_GETS = (
    "/api/accounts",
    "/api/cloud/rules",
    "/api/cloud/devices",
    "/api/cloud/shares",
    "/api/cloud/sessions",
)


def _under_admin_plane(path: str) -> bool:
    return any(path == root or path.startswith(root + "/") for root in _ROOTS)


def _concrete(path: str) -> str:
    return _PARAM.sub("missing", path)


def _walk(routes: Any, seen: set[int], found: set[tuple[str, str]]) -> None:
    for route in routes:
        marker = id(route)
        if marker in seen:
            continue
        seen.add(marker)
        path = getattr(route, "path", None)
        methods = getattr(route, "methods", None)
        if isinstance(path, str) and methods and _under_admin_plane(path):
            for method in methods:
                found.add((str(method).upper(), path))
        nested = getattr(route, "original_router", None)
        if nested is not None:
            _walk(getattr(nested, "routes", []), seen, found)
        nested_routes = getattr(route, "routes", None)
        if nested_routes is not None and nested_routes is not routes:
            _walk(nested_routes, seen, found)


def _plane_routes(app: FastAPI) -> set[tuple[str, str]]:
    found: set[tuple[str, str]] = set()
    _walk(app.routes, set(), found)
    return found


def _guard_refused(response: Any) -> bool:
    status = response.status_code
    if status not in (401, 403):
        return False
    content = response.content or b""
    if not content:
        return True
    body = response.json()
    error = body.get("error") if isinstance(body, dict) else None
    if not isinstance(error, dict):
        return False
    return error.get("type") in _GUARD_TYPES


@pytest.fixture
def app(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> FastAPI:
    monkeypatch.setenv("OPENVAULT_HOME", str(tmp_path / "home"))
    seal = Seal(Fernet.generate_key())
    vault = KeyVault(db_path=tmp_path / "keys.db", seal=seal)
    return create_app(
        vault=vault,
        mock_health=True,
        enable_precheck_loop=False,
        cortex_url="http://127.0.0.1:9",
    )


def test_accounts_and_cloud_roots_are_admin_on_every_method() -> None:
    assert path_needs_admin("/api/accounts")
    assert path_needs_admin("/api/accounts/acct")
    assert path_needs_admin("/api/accounts/acct/keys")
    assert path_needs_admin("/api/accounts/acct/cortex-key")
    assert path_needs_admin("/api/accounts/acct/relay")
    assert path_needs_admin("/api/accounts/acct/incident")
    assert path_needs_admin("/api/cloud")
    assert path_needs_admin("/api/cloud/devices")
    assert path_needs_admin("/api/cloud/sessions/s/join")
    assert path_needs_admin("/api/cloud/sessions/s/events")
    assert not path_needs_admin("/api/account")
    assert not path_needs_admin("/api/clouds")
    assert not path_needs_admin("/api/usage")
    assert not path_needs_admin("/api/usage/asks")
    assert not path_needs_admin("/api/providers/catalog")


def test_issued_ov_key_is_refused_on_every_accounts_and_cloud_route(app: FastAPI) -> None:
    """Loopback and a remote peer. GET, HEAD, and every write. Guard body, not a handler 403."""
    routes = _plane_routes(app)
    missed = _FLOOR - routes
    assert not missed, f"route walk missed {missed}"
    covered = {(method, path) for method, path in routes if method in _READS | _WRITES}
    assert any(method == "GET" for method, _path in covered)
    assert any(method in _WRITES for method, _path in covered)

    loop = TestClient(app, client=(_LOOPBACK, 5555))
    _key_id, headers = issue_key(loop)
    token = inject_admin_credential.set(False)
    try:
        leaked: list[str] = []
        for peer in (_LOOPBACK, _REMOTE):
            client = TestClient(app, client=(peer, 5555))
            for method, path in sorted(covered):
                response = client.request(method, _concrete(path), headers=headers)
                if not _guard_refused(response):
                    leaked.append(f"{peer} {method} {path} -> {response.status_code}")
        assert not leaked, "ov_ key was not refused by the guard:\n" + "\n".join(leaked)

        for path in _ADMIN_GETS:
            opened = loop.get(path, headers=admin_headers())
            assert opened.status_code == 200, f"admin GET {path} -> {opened.status_code}"

        assert loop.get("/api/usage", headers=headers).status_code == 200
        asks = loop.get("/api/usage/asks", headers=headers)
        assert asks.status_code == 200, asks.text
        remote = TestClient(app, client=(_REMOTE, 5555))
        assert remote.get("/api/usage", headers=headers).status_code == 200
        catalog = remote.get("/api/providers/catalog", headers=headers)
        assert catalog.status_code == 200, catalog.text
        assert "providers" in catalog.json()
    finally:
        inject_admin_credential.reset(token)
