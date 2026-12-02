"""Ship ids and upload names stay inside their directory on Windows too.

``{session_id}`` and the other id segments only exclude ``/``. On Windows a
backslash or a drive letter is a separator, so ``C:\\x`` or ``..\\x`` used to
join out of the uploads or records directory. ``WIN_ABS`` is a Windows absolute
path under this test's tmp dir, so a regression on Windows writes there and not
somewhere real. On Linux it is a plain string that the fix refuses for its ``:``.
"""

from __future__ import annotations

import io
import json
import os
import zipfile
from pathlib import Path
from urllib.parse import quote

import pytest
from cryptography.fernet import Fernet
from fastapi.testclient import TestClient

from openmw.openvault.app import create_app
from openmw.openvault.ship.deploy import load_plan
from openmw.openvault.ship.engine import load_deployment
from openmw.openvault.ship.library import (
    create_upload_session,
    receive_upload_bytes,
    scan_upload_session,
)
from openmw.openvault.ship.openship import load_ship_plan

_BACKSLASH = "\\"


@pytest.fixture()
def home(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    root = tmp_path / "home"
    monkeypatch.setenv("OPENVAULT_HOME", str(root))
    monkeypatch.setenv("OPENVAULT_KEY", Fernet.generate_key().decode())
    return root


@pytest.fixture()
def outside(tmp_path: Path) -> Path:
    path = tmp_path / "outside"
    path.mkdir()
    return path


def _win_abs(outside: Path) -> str:
    """A drive-letter path with backslashes. Real on Windows, inert elsewhere."""
    if os.name == "nt":
        return str(outside)
    return "C:" + _BACKSLASH + "Users" + _BACKSLASH + "u" + _BACKSLASH + "outside"


def _client(home: Path) -> TestClient:
    return TestClient(create_app(mock_health=True), client=("127.0.0.1", 5555))


def _zip(name: str, body: bytes = b"x") -> bytes:
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as zf:
        zf.writestr(zipfile.ZipInfo(name), body)
    return buf.getvalue()


def _staged(home: Path, session_id: str) -> list[str]:
    staging = home / "uploads" / session_id
    return sorted(
        p.relative_to(staging).as_posix()
        for p in staging.rglob("*")
        if p.is_file() and p.name != ".session.json"
    )


def test_absolute_session_id_does_not_write_outside(home: Path, outside: Path) -> None:
    result = receive_upload_bytes(_win_abs(outside), filename="evil.cmd", data=b"x")
    assert result["ok"] is False
    assert list(outside.iterdir()) == []
    assert scan_upload_session(_win_abs(outside))["ok"] is False


@pytest.mark.parametrize(
    "session_id",
    [
        "..",
        ".." + _BACKSLASH + "..",
        "C:x",
        _BACKSLASH * 2 + "unc-host.invalid" + _BACKSLASH + "share",
        "abc.def",
        "a b",
    ],
)
def test_session_id_must_be_a_plain_id(home: Path, session_id: str) -> None:
    result = receive_upload_bytes(session_id, filename="a.txt", data=b"x")
    assert result == {"ok": False, "error": "session not found"}
    assert scan_upload_session(session_id) == {"ok": False, "error": "session not found"}


def test_backslash_session_id_in_the_url_does_not_write_outside(
    home: Path, outside: Path
) -> None:
    client = _client(home)
    encoded = quote(_win_abs(outside), safe="")
    response = client.post(
        f"/api/ship/library/upload-session/{encoded}/files",
        files={"file": ("evil.cmd", b"@echo off", "application/octet-stream")},
    )
    assert response.status_code in (200, 404)
    if response.status_code == 200:
        assert response.json()["ok"] is False
    assert list(outside.iterdir()) == []


@pytest.mark.parametrize(
    "suffix",
    [
        _BACKSLASH + "x.bat",
        "/x.bat",
    ],
)
def test_drive_relative_path_is_refused(home: Path, outside: Path, suffix: str) -> None:
    session = create_upload_session()
    result = receive_upload_bytes(
        session.session_id,
        filename="x.bat",
        data=b"x",
        relative_path=_win_abs(outside) + suffix,
    )
    assert result == {"ok": False, "error": "path traversal rejected"}
    assert list(outside.iterdir()) == []
    assert _staged(home, session.session_id) == []


@pytest.mark.parametrize(
    "relative_path",
    [
        "D:x.bat",
        "a/b.txt:stream",
        ".. /x.bat",
        "a" + _BACKSLASH + ".." + _BACKSLASH + ".." + _BACKSLASH + "x.bat",
        "..",
    ],
)
def test_unsafe_relative_names_are_refused(home: Path, relative_path: str) -> None:
    session = create_upload_session()
    result = receive_upload_bytes(
        session.session_id, filename="x.bat", data=b"x", relative_path=relative_path
    )
    assert result == {"ok": False, "error": "path traversal rejected"}
    assert _staged(home, session.session_id) == []


def test_unc_relative_path_stays_inside_staging(home: Path) -> None:
    session = create_upload_session()
    unc = _BACKSLASH * 2 + "unc-host.invalid" + _BACKSLASH + "share" + _BACKSLASH + "x.txt"
    result = receive_upload_bytes(
        session.session_id, filename="x.txt", data=b"x", relative_path=unc
    )
    assert result["ok"] is True
    assert _staged(home, session.session_id) == ["unc-host.invalid/share/x.txt"]


def test_nested_relative_path_still_lands_in_staging(home: Path) -> None:
    session = create_upload_session()
    result = receive_upload_bytes(
        session.session_id,
        filename="index.js",
        data=b"x",
        relative_path="src" + _BACKSLASH + "lib/index.js",
    )
    assert result["ok"] is True
    assert _staged(home, session.session_id) == ["src/lib/index.js"]


def test_zip_member_with_a_drive_is_skipped(home: Path, outside: Path) -> None:
    session = create_upload_session()
    member = _win_abs(outside).replace(_BACKSLASH, "/") + "/y.txt"
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as zf:
        zf.writestr(zipfile.ZipInfo(member), b"escaped")
        zf.writestr(zipfile.ZipInfo("D:x.txt"), b"drive-relative")
        zf.writestr(zipfile.ZipInfo("ok/index.html"), b"<html></html>")
    result = receive_upload_bytes(session.session_id, filename="site.zip", data=buf.getvalue())
    assert result["ok"] is True
    assert result["files_written"] == 1
    assert list(outside.iterdir()) == []
    assert _staged(home, session.session_id) == ["ok/index.html"]


def test_cross_site_browser_upload_is_refused(home: Path) -> None:
    client = _client(home)
    sid = client.post("/api/ship/library/upload-session").json()["session_id"]
    for site in ("cross-site", "same-site"):
        refused = client.post(
            f"/api/ship/library/upload-session/{sid}/files",
            files={"file": ("site.zip", _zip("index.html"), "application/zip")},
            headers={"Sec-Fetch-Site": site},
        )
        assert refused.status_code == 403, site
    assert _staged(home, sid) == []
    for site in ("same-origin", "none"):
        allowed = client.post(
            f"/api/ship/library/upload-session/{sid}/files",
            files={"file": ("site.zip", _zip("index.html"), "application/zip")},
            headers={"Sec-Fetch-Site": site},
        )
        assert allowed.status_code == 200, site
        assert allowed.json()["ok"] is True
    assert _staged(home, sid) == ["index.html"]


def _leak(outside: Path, key: str) -> str:
    """Write a record outside the store and return its id without ``.json``."""
    (outside / "leak.json").write_text(
        json.dumps(
            {
                key: "leak",
                "project_path": "x",
                "stack": {"primary": "unknown", "project_path": "x"},
            }
        ),
        encoding="utf-8",
    )
    if os.name == "nt":
        return str(outside / "leak")
    return (outside / "leak").as_posix()


def test_record_loaders_refuse_ids_that_are_paths(home: Path, outside: Path) -> None:
    assert load_deployment(_leak(outside, "deployment_id")) is None
    assert load_plan(_leak(outside, "deploy_id")) is None
    assert load_ship_plan(_leak(outside, "ship_id")) is None
    for bad in ("..", ".." + _BACKSLASH + "x", "C:x", "a.b"):
        assert load_deployment(bad) is None
        assert load_plan(bad) is None
        assert load_ship_plan(bad) is None


def test_record_routes_do_not_read_outside(home: Path, outside: Path) -> None:
    client = _client(home)
    for route, key in (
        ("/api/ship/engine/", "deployment_id"),
        ("/api/deploy/", "deploy_id"),
        ("/api/freebuild/", "ship_id"),
    ):
        encoded = quote(_leak(outside, key), safe="")
        response = client.get(route + encoded)
        assert response.status_code == 404, route
