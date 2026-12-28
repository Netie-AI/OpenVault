"""Spaceship FTP adapter - existing host only; never invent a URL."""

from __future__ import annotations

import ftplib
import ssl
from io import BytesIO
from pathlib import Path

import pytest

from openmw.openvault.ship.hosts import ADAPTERS, adapter_ids, needs_local_build
from openmw.openvault.ship.hosts import spaceship_ftp as spaceship_ftp_mod
from openmw.openvault.ship.hosts.spaceship_ftp import (
    SpaceshipFtpAdapter,
    _ftp_upload,
    _ftp_write_env,
    _open_ftps,
    _require_protected_ftps,
    host_configured,
    iter_upload_relpaths,
    normalize_public_url,
    public_ftp_env_refused,
    publish_allowed,
)
from openmw.openvault.ship.recommend import recommend_target


class TestHelpers:
    def test_normalize_public_url_never_invents_host(self) -> None:
        assert normalize_public_url("https://netie.ai") == "https://netie.ai"
        assert normalize_public_url("http://example.com/") == "http://example.com"
        assert normalize_public_url("netie.ai") == ""
        assert normalize_public_url("") == ""

    def test_host_configured_needs_host_and_user(self) -> None:
        assert host_configured(host="", user="ship@x") is False
        assert host_configured(host="ftp.example", user="") is False
        assert host_configured(host="ftp.example", user="ship@x") is True

    def test_publish_allowed_is_opt_in(self) -> None:
        assert publish_allowed("") is False
        assert publish_allowed("1") is True
        assert publish_allowed("yes") is True

    def test_dotenv_excluded_from_upload(self, tmp_path: Path) -> None:
        artifact = tmp_path / "out"
        artifact.mkdir()
        (artifact / "index.html").write_text("ok", encoding="utf-8")
        (artifact / ".env").write_text("SECRET=1", encoding="utf-8")
        (artifact / ".env.local").write_text("SECRET=2", encoding="utf-8")
        (artifact / ".env.example").write_text("SECRET=", encoding="utf-8")
        rels = iter_upload_relpaths(artifact)
        assert "index.html" in rels
        assert ".env" not in rels
        assert ".env.local" not in rels
        assert ".env.example" in rels


class TestRegistry:
    def test_spaceship_registered(self) -> None:
        assert "spaceship_ftp" in ADAPTERS
        assert ADAPTERS["spaceship_ftp"] is SpaceshipFtpAdapter
        assert "spaceship_ftp" in adapter_ids()
        assert needs_local_build("spaceship_ftp") is True


class TestPreflightAndDeploy:
    def test_missing_host_is_actionable(self) -> None:
        pre = SpaceshipFtpAdapter(host=None, user="ship@x", password="secret").preflight()
        assert pre.ready is False
        assert "SPACESHIP_FTP_HOST" in pre.blocker

    def test_refuse_overwrite_without_allow_and_no_url(self, tmp_path: Path) -> None:
        artifact = tmp_path / "out"
        artifact.mkdir()
        (artifact / "index.html").write_text("ok", encoding="utf-8")
        adapter = SpaceshipFtpAdapter(
            host="ftp.example",
            user="ship@example",
            password="secret",
            public_url="https://example.com",
            allow_publish=False,
        )
        result = adapter.deploy(artifact, project="site")
        assert result.ok is False
        assert result.url == ""
        assert "ALLOW_PUBLISH" in result.detail

    def test_upload_without_configured_url_does_not_invent(self, tmp_path: Path) -> None:
        artifact = tmp_path / "out"
        artifact.mkdir()
        (artifact / "index.html").write_text("ok", encoding="utf-8")

        def _upload(*_args: object) -> int:
            return 1

        adapter = SpaceshipFtpAdapter(
            host="ftp.example",
            user="ship@example",
            password="secret",
            public_url="",
            allow_publish=True,
            probe=lambda _url: True,
            uploader=_upload,
        )
        result = adapter.deploy(artifact, project="site")
        assert result.ok is False
        assert result.url == ""
        assert "invent" in result.detail.lower()

    def test_observed_url_only_after_probe(self, tmp_path: Path) -> None:
        artifact = tmp_path / "out"
        artifact.mkdir()
        (artifact / "index.html").write_text("ok", encoding="utf-8")

        adapter = SpaceshipFtpAdapter(
            host="ftp.example",
            user="ship@example",
            password="secret",
            public_url="https://example.com",
            allow_publish=True,
            probe=lambda url: url == "https://example.com",
            uploader=lambda *_a: 1,
        )
        result = adapter.deploy(artifact, project="site")
        assert result.ok is True
        assert result.url == "https://example.com"

        adapter_miss = SpaceshipFtpAdapter(
            host="ftp.example",
            user="ship@example",
            password="secret",
            public_url="https://example.com",
            allow_publish=True,
            probe=lambda _url: False,
            uploader=lambda *_a: 1,
        )
        miss = adapter_miss.deploy(artifact, project="site")
        assert miss.ok is False
        assert miss.url == ""


class TestEnvInject:
    def test_public_dir_refuses_to_write_secrets(self) -> None:
        note = public_ftp_env_refused({"GROQ_API_KEY": "sk-secret"}, "", "public_html")
        assert "SPACESHIP_FTP_ENV_DIR" in note
        assert "sk-secret" not in note
        same = public_ftp_env_refused({"GROQ_API_KEY": "sk-secret"}, "public_html", "public_html")
        assert "must differ" in same
        assert public_ftp_env_refused({"GROQ_API_KEY": "sk-secret"}, "private", "public_html") == ""

    def test_deploy_does_not_write_env_to_public_dir(self, tmp_path: Path) -> None:
        artifact = tmp_path / "out"
        artifact.mkdir()
        (artifact / "index.html").write_text("ok", encoding="utf-8")
        written: list[object] = []
        adapter = SpaceshipFtpAdapter(
            host="ftp.example",
            user="ship@example",
            password="secret",
            remote_dir="public_html",
            public_url="https://example.com",
            allow_publish=True,
            probe=lambda _url: True,
            uploader=lambda *_a: 1,
            env_writer=lambda *_a: written.append(_a),
        )
        result = adapter.deploy(
            artifact, project="site", env={"GROQ_API_KEY": "sk-secret-never-echo"}
        )
        assert result.ok is True
        assert written == []
        assert "sk-secret" not in result.detail
        assert "not written" in result.detail
        # ov#191: the route reports secrets_injected from this, so it must be empty.
        assert result.env_delivered == []

    def test_distinct_env_dir_writes_names_not_values(self, tmp_path: Path) -> None:
        artifact = tmp_path / "out"
        artifact.mkdir()
        (artifact / "index.html").write_text("ok", encoding="utf-8")
        captured: dict[str, object] = {}

        def _write(host: str, user: str, password: str, env_dir: str, env: dict[str, str]) -> None:
            captured["dir"] = env_dir
            captured["env"] = dict(env)

        adapter = SpaceshipFtpAdapter(
            host="ftp.example",
            user="ship@example",
            password="secret",
            remote_dir="public_html",
            env_dir="private",
            public_url="https://example.com",
            allow_publish=True,
            probe=lambda _url: True,
            uploader=lambda *_a: 1,
            env_writer=_write,
        )
        result = adapter.deploy(
            artifact, project="site", env={"GROQ_API_KEY": "sk-secret-never-echo"}
        )
        assert result.ok is True
        assert captured["dir"] == "private"
        assert captured["env"] == {"GROQ_API_KEY": "sk-secret-never-echo"}
        assert "sk-secret" not in result.detail
        assert "1 vault env" in result.detail
        assert result.env_delivered == ["GROQ_API_KEY"]


def test_recommend_prefers_existing_spaceship_for_static() -> None:
    out = recommend_target(
        {"primary": "nextjs", "category": "frontend", "output_directory": "out"},
        spaceship_configured=True,
    )
    assert out["target"] == "spaceship_ftp"
    assert out["real_publish"] is True
    assert "Spaceship" in out["reason"]


class _FakeFTPS:
    """In-memory explicit FTPS: PROT P required before STOR."""

    def __init__(self, context: ssl.SSLContext | None = None) -> None:
        self.context = context
        self._prot_p = False
        self.host = ""
        self.user = ""
        self.password = ""
        self.cwd_path = "/"
        self.dirs: set[str] = {"/"}
        self.stored: list[tuple[str, bytes]] = []
        self.closed = False
        _FAKE_FTPS_SESSIONS.append(self)

    def connect(self, host: str, timeout: float | None = None) -> None:
        del timeout
        self.host = host

    def login(self, user: str = "", password: str = "", acct: str = "") -> None:
        del acct
        self.user = user
        self.password = password

    def prot_p(self) -> None:
        self._prot_p = True

    def pwd(self) -> str:
        return self.cwd_path

    def cwd(self, path: str) -> None:
        if path in {".", "./"}:
            return
        if path.startswith("/"):
            target = path
        elif self.cwd_path.endswith("/"):
            target = self.cwd_path + path
        else:
            target = self.cwd_path + "/" + path
        self.cwd_path = target.rstrip("/") or "/"
        self.dirs.add(self.cwd_path)

    def mkd(self, path: str) -> None:
        self.dirs.add(path)

    def storbinary(self, cmd: str, fp: BytesIO) -> None:
        if not self._prot_p:
            raise OSError("STOR without PROT P")
        self.stored.append((cmd, fp.read()))

    def quit(self) -> None:
        self.closed = True

    def close(self) -> None:
        self.closed = True


_FAKE_FTPS_SESSIONS: list[_FakeFTPS] = []


def _patch_ftps(monkeypatch: pytest.MonkeyPatch) -> None:
    _FAKE_FTPS_SESSIONS.clear()
    monkeypatch.setattr(spaceship_ftp_mod.ftplib, "FTP_TLS", _FakeFTPS)

    def _plain(*_args: object, **_kwargs: object) -> None:
        raise AssertionError("plain FTP constructor must not run")

    monkeypatch.setattr(spaceship_ftp_mod.ftplib, "FTP", _plain)


class TestFtpsTransport:
    def test_source_does_not_construct_plain_ftp(self) -> None:
        source = Path(spaceship_ftp_mod.__file__).read_text(encoding="utf-8")
        assert "ftplib.FTP(" not in source
        assert "FTP_TLS" in source
        assert "prot_p" in source

    def test_require_protected_refuses_plain_ftp(self) -> None:
        with pytest.raises(OSError, match="plain FTP"):
            _require_protected_ftps(ftplib.FTP())

    def test_require_protected_refuses_tls_without_prot_p(self) -> None:
        session = ftplib.FTP_TLS()
        with pytest.raises(OSError, match="PROT P"):
            _require_protected_ftps(session)

    def test_tls_handshake_failure_does_not_fall_back(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        def _tls(*_args: object, **_kwargs: object) -> None:
            raise ssl.SSLError("handshake failed")

        def _plain(*_args: object, **_kwargs: object) -> None:
            raise AssertionError("plain FTP fallback")

        monkeypatch.setattr(spaceship_ftp_mod.ftplib, "FTP_TLS", _tls)
        monkeypatch.setattr(spaceship_ftp_mod.ftplib, "FTP", _plain)
        with pytest.raises(ssl.SSLError, match="handshake failed"):
            _open_ftps("ftp.example", "ship@example", "secret")

    def test_upload_uses_ftps_and_prot_p(
        self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        _patch_ftps(monkeypatch)
        artifact = tmp_path / "out"
        artifact.mkdir()
        (artifact / "index.html").write_text("ok", encoding="utf-8")
        count = _ftp_upload("ftp.example", "ship@example", "secret", "public_html", artifact)
        assert count == 1
        assert len(_FAKE_FTPS_SESSIONS) == 1
        session = _FAKE_FTPS_SESSIONS[0]
        assert isinstance(session.context, ssl.SSLContext)
        assert session._prot_p is True
        assert session.stored[0][0] == "STOR index.html"
        assert session.closed is True

    def test_dotenv_is_written_only_after_prot_p(self, monkeypatch: pytest.MonkeyPatch) -> None:
        _patch_ftps(monkeypatch)
        _ftp_write_env(
            "ftp.example",
            "ship@example",
            "secret",
            "private",
            {"GROQ_API_KEY": "sk-secret-never-echo"},
        )
        session = _FAKE_FTPS_SESSIONS[0]
        assert session._prot_p is True
        assert session.stored[0][0] == "STOR .env"
        payload = session.stored[0][1].decode("utf-8")
        assert "GROQ_API_KEY=" in payload
        assert session.closed is True

    def test_preflight_names_ftps_transport(self) -> None:
        pre = SpaceshipFtpAdapter(
            host="ftp.example",
            user="ship@example",
            password="secret",
        ).preflight()
        assert pre.ready is True
        assert pre.facts["transport"] == "ftps"
