"""ov#191 part 2, item 3: the console starts a deploy and gets its id at once.

POST /api/ship/engine held the request for the whole deploy, and the console's
:3010 rewrite proxy cut it at 30 s while the deploy kept running unseen.
POST /api/ship/engine/start answers 202 with the deployment id and runs the
engine on a background thread; the console then follows the stream.

Builds are small Python scripts; the VPS adapter is faked. Nothing leaves the
machine.
"""

from __future__ import annotations

import json
import shlex
import sys
import time
from pathlib import Path
from typing import Any

import pytest
from cryptography.fernet import Fernet
from fastapi.testclient import TestClient

from openmw.openvault.app import create_app
from openmw.openvault.ship import engine as engine_mod
from openmw.openvault.ship import library as library_mod
from openmw.openvault.ship.detect import DetectedStack
from openmw.openvault.ship.engine import active_deploys
from openmw.openvault.ship.hosts.base import DeployResult
from openmw.openvault.vault.crypto import Seal
from openmw.openvault.vault.secrets import SecretStore
from openmw.openvault.vault.store import KeyVault

APP_SECRET = "app-token-not-a-real-secret-4471"


class _Route:
    def __init__(self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
        self.home = tmp_path / "ovhome"
        monkeypatch.setenv("OPENVAULT_HOME", str(self.home))
        self.vault = KeyVault(db_path=self.home / "keys.db", seal=Seal(Fernet.generate_key()))
        self.secrets = SecretStore(db_path=self.vault.db_path, seal=self.vault.seal)
        # The leave gate has its own tests; this file is about the request shape.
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

    def wait_done(self, dep_id: str, seconds: float = 30.0) -> dict[str, Any]:
        deadline = time.monotonic() + seconds
        while time.monotonic() < deadline:
            dep = self.client.get(f"/api/ship/engine/{dep_id}").json()
            if dep["status"] != "running" and not active_deploys():
                return dep  # type: ignore[no-any-return]
            time.sleep(0.05)
        raise AssertionError(f"deploy {dep_id} never finished")

    def audit(self) -> list[dict[str, Any]]:
        path = self.home / "secret_audit.jsonl"
        text = path.read_text(encoding="utf-8") if path.is_file() else ""
        return [json.loads(line) for line in text.splitlines() if line.strip()]


def _slow_build_project(tmp_path: Path, monkeypatch: pytest.MonkeyPatch, go: Path) -> Path:
    app_dir = tmp_path / "site"
    app_dir.mkdir()
    (app_dir / "build.py").write_text(
        "import pathlib, time\n"
        "deadline = time.time() + 20\n"
        f"while not pathlib.Path({str(go)!r}).exists() and time.time() < deadline:\n"
        "    time.sleep(0.05)\n"
        "print('built')\n",
        encoding="utf-8",
    )
    build = f"{shlex.quote(sys.executable)} {shlex.quote(str(app_dir / 'build.py'))}"

    def fake_detect(path: str | Path) -> DetectedStack:
        return DetectedStack(
            project_path=str(path),
            primary="vite",
            confidence=0.9,
            suggested_build=[build],
            build_command=build,
            output_directory="dist",
        )

    monkeypatch.setattr(engine_mod, "detect_project", fake_detect)
    monkeypatch.setattr(library_mod, "detect_project", fake_detect)
    return app_dir


def test_start_answers_with_the_id_while_the_deploy_runs(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    route = _Route(tmp_path, monkeypatch)
    go = tmp_path / "go"
    app_dir = _slow_build_project(tmp_path, monkeypatch, go)
    body = {"target": "local_demo", "project_path": str(app_dir), "run_build": True}
    try:
        began = time.monotonic()
        resp = route.client.post("/api/ship/engine/start", json=body)
        elapsed = time.monotonic() - began

        assert resp.status_code == 202, resp.text
        assert elapsed < 5, f"start held the request for {elapsed:.1f}s"
        dep_id = resp.json()["deployment_id"]
        assert resp.json()["status"] == "running"
        assert resp.json()["stream"] == f"/api/ship/engine/{dep_id}/stream"

        running = route.client.get(f"/api/ship/engine/{dep_id}").json()
        assert running["status"] == "running"
        listed = route.client.get("/api/ship/engine").json()["deployments"]
        assert any(d["deployment_id"] == dep_id and d["status"] == "running" for d in listed)

        again = route.client.post("/api/ship/engine/start", json=body)
        assert again.status_code == 409, again.text
        assert again.json()["detail"]["type"] == "deploy_in_progress"
    finally:
        go.write_text("x", encoding="utf-8")

    done = route.wait_done(dep_id)
    assert done["status"] == "simulated"
    assert [s["status"] for s in done["steps"] if s["id"] == "build"] == ["pass"]


def test_start_refuses_an_undeliverable_binding_before_decrypt(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    route = _Route(tmp_path, monkeypatch)
    key = route.vault.create(label="tok", provider="custom", secret=APP_SECRET, role="primary")
    app_dir = tmp_path / "demo"
    app_dir.mkdir()
    (app_dir / "index.html").write_text("<h1>x</h1>", encoding="utf-8")

    resp = route.client.post(
        "/api/ship/engine/start",
        json={
            "target": "netlify",
            "project_path": str(app_dir),
            "secrets": [{"env_name": "APP_TOKEN", "key_id": key.id}],
        },
    )

    assert resp.status_code == 400, resp.text
    records = route.home / "ship_engine"
    assert not records.is_dir() or not list(records.glob("*.json")), "a refused deploy started"
    assert "ship_inject_refused" in [e.get("event") for e in route.audit()]


def test_background_deploy_writes_the_delivered_custody_line(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The ship_inject audit and secrets_injected come from the host step, after it ran."""
    route = _Route(tmp_path, monkeypatch)
    key = route.vault.create(label="tok", provider="custom", secret=APP_SECRET, role="primary")
    go = tmp_path / "go"
    go.write_text("x", encoding="utf-8")
    app_dir = _slow_build_project(tmp_path, monkeypatch, go)

    def fake_deploy(self: object, artifact_dir: Path, **kwargs: Any) -> DeployResult:
        env = dict(kwargs.get("env") or {})
        return DeployResult(
            ok=True,
            url="https://app.example.test",
            detail="live",
            log=f"docker run -e APP_TOKEN={env.get('APP_TOKEN', '')}\nstarted",
            env_delivered=sorted(env),
        )

    monkeypatch.setattr("openmw.openvault.ship.hosts.vps_ssh.VpsSshAdapter.deploy", fake_deploy)

    resp = route.client.post(
        "/api/ship/engine/start",
        json={
            "target": "vps_ssh",
            "project_path": str(app_dir),
            "vps_host": "203.0.113.10",
            "secrets": [{"env_name": "APP_TOKEN", "key_id": key.id}],
        },
    )
    assert resp.status_code == 202, resp.text
    dep_id = resp.json()["deployment_id"]
    done = route.wait_done(dep_id)

    assert done["status"] == "live"
    host = next(s for s in done["steps"] if s["id"] == "host")
    assert host["env_delivered"] == ["APP_TOKEN"]
    record = (route.home / "ship_engine" / f"{dep_id}.json").read_text(encoding="utf-8")
    assert APP_SECRET not in record
    lines = [e for e in route.audit() if e.get("event") == "ship_inject"]
    assert len(lines) == 1
    assert lines[0]["names"] == ["APP_TOKEN"]
    assert lines[0]["deployment_id"] == dep_id
    assert APP_SECRET not in json.dumps(route.audit())


# --- item 5: the console learns which targets carry app env from the adapters ---


def test_targets_say_which_hosts_carry_app_env(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The /ship env picker is offered only where #240's rules let a binding through."""
    from openmw.openvault.ship.hosts import delivers_app_env

    route = _Route(tmp_path, monkeypatch)
    cards = route.client.get("/api/ship/targets").json()["targets"]
    by_id = {c["id"]: c for c in cards}
    for target in (
        "spaceship_ftp",
        "cloudflare_pages",
        "coolify",
        "netlify",
        "vps_ssh",
        "aws_guide",
        "local_demo",
    ):
        if target in by_id:
            assert by_id[target]["carries_app_env"] is delivers_app_env(target), target
    assert by_id["vps_ssh"]["carries_app_env"] is True
    assert by_id["cloudflare_pages"]["carries_app_env"] is False


def test_console_binding_shape_reaches_the_host(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The exact body the /ship picker sends: a key and a password, by id."""
    route = _Route(tmp_path, monkeypatch)
    key = route.vault.create(label="db", provider="custom", secret=APP_SECRET, role="primary")
    pw = route.secrets.create_password(label="admin pw", password="pw-not-real-8812")
    go = tmp_path / "go"
    go.write_text("x", encoding="utf-8")
    app_dir = _slow_build_project(tmp_path, monkeypatch, go)
    seen: dict[str, str] = {}

    def fake_deploy(self: object, artifact_dir: Path, **kwargs: Any) -> DeployResult:
        env = dict(kwargs.get("env") or {})
        seen.update(env)
        return DeployResult(
            ok=True, url="https://app.example.test", detail="live", env_delivered=sorted(env)
        )

    monkeypatch.setattr("openmw.openvault.ship.hosts.vps_ssh.VpsSshAdapter.deploy", fake_deploy)
    resp = route.client.post(
        "/api/ship/engine/start",
        json={
            "target": "vps_ssh",
            "project_path": str(app_dir),
            "hostname": "",
            "vps_host": "203.0.113.10",
            "run_build": False,
            "secrets": [
                {"env_name": "DATABASE_URL", "key_id": key.id},
                {"env_name": "ADMIN_PASSWORD", "secret_id": pw.id},
            ],
        },
    )
    assert resp.status_code == 202, resp.text
    done = route.wait_done(resp.json()["deployment_id"])
    assert seen == {"DATABASE_URL": APP_SECRET, "ADMIN_PASSWORD": "pw-not-real-8812"}
    host = next(s for s in done["steps"] if s["id"] == "host")
    assert host["env_delivered"] == ["ADMIN_PASSWORD", "DATABASE_URL"]
