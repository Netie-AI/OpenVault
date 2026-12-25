"""OpenVault#209: ``/api/accounts`` and ``/api/cloud`` are admin roots.

An issued ``ov_`` key used to open every route under both roots, from any peer,
because the guard only asked ``api_keys.verify(token) is not None``. Both roots
are now in ``_ADMIN_ROOTS``, so every method needs ``X-OpenVault-Admin``.

The sweep walks the router table, so a route added under either root later is
covered without editing this file. Writes carry valid bodies and real ids, so
a guard that let the key through would get a 200 and a changed store, not a
422 or 404 that looks like a refusal.

Run: uv run pytest tests/test_admin_roots_accounts_cloud.py -q
"""

from __future__ import annotations

from pathlib import Path
from typing import Any

import pytest
from conftest import inject_admin_credential, issue_key
from cryptography.fernet import Fernet
from fastapi import FastAPI
from fastapi.testclient import TestClient
from starlette.routing import Mount, Route

from openmw.openvault.app import create_app
from openmw.openvault.vault.admin_token import admin_headers, path_needs_admin
from openmw.openvault.vault.crypto import Seal
from openmw.openvault.vault.store import KeyVault

_ROOTS = ("/api/accounts", "/api/cloud")
_PEERS = ("127.0.0.1", "::1", "10.128.0.3", "8.8.8.8")
#: Every route the issue lists, plus the two key mints under the account root.
#: The router walk must find all of them, so a rename cannot shrink the sweep.
_EXPECTED_ROUTES: frozenset[tuple[str, str]] = frozenset(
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
#: Bodies the handlers accept, so a pass-through would really write.
_BODIES: dict[str, dict[str, Any]] = {
    "/api/accounts": {"display_name": "Intruder"},
    "/api/accounts/{account_id}/keys": {
        "label": "intruder",
        "provider": "custom",
        "secret": "sk-test-209-not-a-real-secret",
    },
    "/api/accounts/{account_id}/incident": {"reason": "intruder"},
    "/api/cloud/firewall/check": {"action": "share_lan"},
    "/api/cloud/shares": {"title": "Intruder share"},
    "/api/cloud/sessions": {"title": "Intruder session"},
    "/api/cloud/sessions/{session_id}/join": {"user": "intruder"},
    "/api/cloud/sessions/{session_id}/events": {"user": "intruder", "detail": "x"},
}


def _under_roots(path: str) -> bool:
    return any(path == root or path.startswith(root + "/") for root in _ROOTS)


def _table_routes(routes: list[object], prefix: str = "") -> set[tuple[str, str]]:
    found: set[tuple[str, str]] = set()
    for route in routes:
        path = prefix + str(getattr(route, "path", ""))
        if isinstance(route, Mount):
            found |= _table_routes(list(route.routes), path)
        elif isinstance(route, Route) and _under_roots(path):
            found |= {(m, path) for m in (route.methods or set()) if m != "HEAD"}
    return found


def _routes_under_roots(app: FastAPI) -> set[tuple[str, str]]:
    """Schema plus route table, same as the READY-02 walk.

    FastAPI keeps an included router behind its own wrapper, so the table alone
    misses ``POST /api/accounts/{account_id}/cortex-key``; the schema has it. The
    table still catches a route hidden from the schema.
    """
    found = _table_routes(list(app.routes))
    for path, ops in app.openapi()["paths"].items():
        if _under_roots(path):
            found |= {(m.upper(), path) for m in ops if m.upper() not in ("HEAD", "PARAMETERS")}
    return found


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


def _seed(client: TestClient) -> dict[str, str]:
    """Real ids under both roots, made with the admin header."""
    admin = admin_headers()
    account = client.post("/api/accounts", json={"display_name": "Tenant"}, headers=admin)
    assert account.status_code == 200, account.text
    share = client.post("/api/cloud/shares", json={"title": "Seed share"}, headers=admin)
    assert share.status_code == 200, share.text
    session = client.post("/api/cloud/sessions", json={"title": "Seed session"}, headers=admin)
    assert session.status_code == 200, session.text
    return {
        "account_id": str(account.json()["id"]),
        "share_id": str(share.json()["share"]["id"]),
        "session_id": str(session.json()["session"]["id"]),
    }


def _concrete(path: str, ids: dict[str, str]) -> str:
    return path.format(**ids)


def _snapshot(client: TestClient, ids: dict[str, str]) -> dict[str, Any]:
    """Everything an ov_ write could change, read with the admin header."""
    admin = admin_headers()
    out: dict[str, Any] = {}
    for path in (
        "/api/accounts",
        "/api/accounts/{account_id}",
        "/api/cloud/shares",
        "/api/cloud/sessions",
        "/api/cloud/sessions/{session_id}",
    ):
        res = client.get(_concrete(path, ids), headers=admin)
        assert res.status_code == 200, f"{path} -> {res.status_code}"
        out[path] = res.json()
    return out


def test_both_roots_need_admin_on_every_path() -> None:
    for root in _ROOTS:
        assert path_needs_admin(root)
        assert path_needs_admin(root + "/")
        assert path_needs_admin(root + "/anything/deeper")
    # The account key rule still matches on its own.
    assert path_needs_admin("/api/accounts/acct/keys")
    assert path_needs_admin("/api/accounts/acct/cortex-key")
    # Prefix only on a segment boundary.
    assert not path_needs_admin("/api/accountsx")
    assert not path_needs_admin("/api/cloudy")


def test_route_walk_sees_every_listed_route(app: FastAPI) -> None:
    walked = _routes_under_roots(app)
    missing = _EXPECTED_ROUTES - walked
    assert not missing, f"route walk missed {sorted(missing)}"


@pytest.mark.parametrize("peer", _PEERS)
@pytest.mark.parametrize("header", ["authorization", "x-api-key"])
def test_issued_key_is_refused_on_every_route(app: FastAPI, peer: str, header: str) -> None:
    loop = TestClient(app, client=("127.0.0.1", 5555))
    _key_id, bearer = issue_key(loop)
    token = bearer["Authorization"].removeprefix("Bearer ")
    assert token.startswith("ov_")
    presented = (
        {"Authorization": f"Bearer {token}"} if header == "authorization" else {"X-API-Key": token}
    )
    ids = _seed(loop)
    before = _snapshot(loop, ids)
    # The key is live: it still opens its own scoped read.
    assert loop.get("/api/usage", headers=presented).status_code == 200

    caller = TestClient(app, client=(peer, 5555))
    routes = sorted(_routes_under_roots(app))
    assert len(routes) >= len(_EXPECTED_ROUTES)
    flag = inject_admin_credential.set(False)
    try:
        for method, path in routes:
            url = _concrete(path, ids)
            kwargs: dict[str, Any] = {"headers": presented}
            if method != "GET":
                kwargs["json"] = _BODIES.get(path, {})
            res = caller.request(method, url, **kwargs)
            assert res.status_code in (401, 403), f"{method} {url} from {peer} -> {res.status_code}"
            if method == "GET":
                head = caller.request("HEAD", url, headers=presented)
                assert head.status_code in (401, 403), f"HEAD {url} from {peer}"
    finally:
        inject_admin_credential.reset(flag)

    assert _snapshot(loop, ids) == before


def test_admin_header_still_opens_every_read(app: FastAPI) -> None:
    client = TestClient(app, client=("127.0.0.1", 5555))
    ids = _seed(client)
    reads = sorted(p for m, p in _routes_under_roots(app) if m == "GET")
    assert reads
    flag = inject_admin_credential.set(False)
    try:
        for path in reads:
            url = _concrete(path, ids)
            res = client.get(url, headers=admin_headers())
            assert res.status_code == 200, f"GET {url} -> {res.status_code} {res.text}"
            assert client.get(url).status_code == 401, f"GET {url} without admin"
    finally:
        inject_admin_credential.reset(flag)


def test_admin_header_still_opens_the_writes(app: FastAPI) -> None:
    client = TestClient(app, client=("127.0.0.1", 5555))
    ids = _seed(client)
    flag = inject_admin_credential.set(False)
    try:
        # Incident runs last: it suspends the account the others write to.
        for path in (
            "/api/accounts",
            "/api/accounts/{account_id}/relay",
            "/api/accounts/{account_id}/keys",
            "/api/accounts/{account_id}/cortex-key",
            "/api/cloud/firewall/check",
            "/api/cloud/shares",
            "/api/cloud/sessions",
            "/api/cloud/sessions/{session_id}/join",
            "/api/cloud/sessions/{session_id}/events",
            "/api/accounts/{account_id}/incident",
        ):
            url = _concrete(path, ids)
            body = _BODIES.get(path, {})
            res = client.post(url, json=body, headers=admin_headers())
            assert res.status_code == 200, f"POST {url} -> {res.status_code} {res.text}"
            assert client.post(url, json=body).status_code == 401, f"POST {url} without admin"
    finally:
        inject_admin_credential.reset(flag)
