"""In-process ship engine + GitHub library (stolen FreeBuild concepts)."""

from __future__ import annotations

from pathlib import Path

import pytest
from cryptography.fernet import Fernet
from fastapi.testclient import TestClient

from openmw.openvault.app import create_app
from openmw.openvault.ship.engine import (
    DeployInProgressError,
    active_deploys,
    deploy_key,
    project_deploy_lock,
    run_ship_engine,
)
from openmw.openvault.ship.github_auth import parse_github_url
from openmw.openvault.ship.library import inspect_github_url
from openmw.openvault.vault.crypto import Seal
from openmw.openvault.vault.store import KeyVault


def test_parse_github_url() -> None:
    assert parse_github_url("https://github.com/oblien/openship") == ("oblien", "openship")
    assert parse_github_url("git@github.com:oblien/openship.git") is None  # ssh form not in regex
    assert inspect_github_url("https://github.com/foo/bar").get("ok") is True


def test_engine_local_folder(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("OPENVAULT_HOME", str(tmp_path / "ov"))
    monkeypatch.setenv("OPENSHIP_MODE", "simulate")
    app_dir = tmp_path / "demo"
    app_dir.mkdir()
    (app_dir / "package.json").write_text('{"name":"demo"}', encoding="utf-8")
    out = run_ship_engine(
        target="local_demo",
        project_path=str(app_dir),
        hostname="app.example.com",
    )
    assert out["ok"] is True
    assert out["deployment"]["stack"]["primary"] == "node"
    assert out["deployment"]["steps"]
    assert out["deployment"]["public_url"] == ""
    assert out["deployment"]["mode"] == "simulated"
    host = next(s for s in out["deployment"]["steps"] if s["id"] == "host")
    assert host["status"] == "simulated"
    assert "non-production" in host["detail"]


def test_engine_prefer_remote_openship_is_ignored(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Old clients may still send prefer_remote_openship; vendor is not a path."""
    monkeypatch.setenv("OPENVAULT_HOME", str(tmp_path / "ov"))
    monkeypatch.setenv("OPENSHIP_MODE", "simulate")
    app_dir = tmp_path / "demo"
    app_dir.mkdir()
    (app_dir / "package.json").write_text('{"name":"demo"}', encoding="utf-8")
    out = run_ship_engine(
        target="local_demo",
        project_path=str(app_dir),
        hostname="app.example.com",
        prefer_remote_openship=True,
    )
    assert out["ok"] is True
    assert "remote" not in out
    assert out["deployment"]["public_url"] == ""
    assert out["deployment"]["mode"] == "simulated"


def test_engine_aws_guide_no_fake_live_url(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("OPENVAULT_HOME", str(tmp_path / "ov"))
    app_dir = tmp_path / "demo"
    app_dir.mkdir()
    (app_dir / "pyproject.toml").write_text("[project]\nname='x'\n", encoding="utf-8")
    out = run_ship_engine(
        target="aws_guide",
        project_path=str(app_dir),
        hostname="api.example.com",
    )
    assert out["ok"] is True
    assert out["deployment"]["public_url"] == ""
    assert out["deployment"]["mode"] == "guide"


def test_ship_github_and_library_routes(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("OPENVAULT_HOME", str(tmp_path / "ov"))
    monkeypatch.setenv("OPENSHIP_MODE", "simulate")
    project = tmp_path / "app"
    project.mkdir()
    (project / "pyproject.toml").write_text("[project]\nname='x'\n", encoding="utf-8")

    seal = Seal(Fernet.generate_key())
    vault = KeyVault(db_path=tmp_path / "keys.db", seal=seal)
    rec = vault.create(
        label="k",
        provider="openai",
        secret="sk-test-aaaaaaaaaaaa",
        role="primary",
        base_url="https://api.openai.com/v1",
    )
    vault.set_precheck(rec.id, status="ok", latency_ms=1.0, error=None)

    app = create_app(
        vault=vault,
        mock_health=True,
        enable_precheck_loop=False,
        cortex_url="http://127.0.0.1:9",
    )
    client = TestClient(app, client=("127.0.0.1", 5555))

    lib = client.get("/api/ship/library")
    assert lib.status_code == 200
    assert "connection" in lib.json()

    insp = client.post(
        "/api/ship/library/inspect",
        json={"path": str(project)},
    )
    assert insp.status_code == 200
    assert insp.json()["stack"]["primary"] == "python"

    connect = client.post("/api/ship/github/connect")
    assert connect.status_code == 200
    # gh may or may not be present in CI — either ok with command or error
    body = connect.json()
    assert "ok" in body or "error" in body or "command" in body

    eng = client.post(
        "/api/ship/engine",
        json={
            "target": "aws_guide",
            "project_path": str(project),
            "hostname": "api.example.com",
        },
    )
    assert eng.status_code == 200
    assert eng.json()["deployment"]["target"] == "aws_guide"

    press = client.post(
        "/api/deploy/one-press",
        json={
            "project_path": str(project),
            "subdomain": "app.example.com",
            "target": "local_demo",
            "simulate": True,
            "auto_execute": True,
        },
    )
    assert press.status_code == 200
    assert "engine" in press.json()


def test_engine_vps_without_a_server_is_pending_not_a_fake_url(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """No box connected yet is a to-do for the user, not a deploy that "passed"."""
    monkeypatch.setenv("OPENVAULT_HOME", str(tmp_path / "ov"))
    app_dir = tmp_path / "demo"
    app_dir.mkdir()
    (app_dir / "package.json").write_text('{"name":"demo"}', encoding="utf-8")
    out = run_ship_engine(
        target="vps_ssh",
        project_path=str(app_dir),
        hostname="app.example.com",
    )
    host = next(s for s in out["deployment"]["steps"] if s["id"] == "host")
    assert host["status"] == "pending"
    assert out["deployment"]["public_url"] == ""
    assert out["deployment"]["mode"] != "live"


def test_engine_vps_reports_the_adapter_failure_verbatim(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """An unreachable box fails the host step with the reason — never a live URL."""
    monkeypatch.setenv("OPENVAULT_HOME", str(tmp_path / "ov"))
    app_dir = tmp_path / "demo"
    app_dir.mkdir()
    (app_dir / "package.json").write_text('{"name":"demo"}', encoding="utf-8")

    from openmw.openvault.ship.hosts import vps_ssh as mod

    class DeadRunner:
        def run(self, script: str, *, timeout_s: float | None = None) -> mod.RunResult:
            return mod.RunResult(255, stderr="ssh: connect to host port 22: Timed out")

        def put_bytes(self, path: str, data: bytes, *, mode: str = "600") -> mod.RunResult:
            return mod.RunResult(255)

    monkeypatch.setattr(
        mod.VpsSshAdapter, "runner", property(lambda self: DeadRunner()), raising=False
    )
    out = run_ship_engine(
        target="vps_ssh",
        project_path=str(app_dir),
        hostname="app.example.com",
        vps_host="203.0.113.10",
    )
    host = next(s for s in out["deployment"]["steps"] if s["id"] == "host")
    assert host["status"] == "fail"
    assert "Timed out" in host["detail"]
    assert out["deployment"]["public_url"] == ""


def test_engine_vps_without_a_server_is_blocked_not_ok(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A pending host step used to satisfy `ready`, so the route answered ok=true.

    Asserted on the HTTP JSON, because that is the layer the customer receives.
    """
    monkeypatch.setenv("OPENVAULT_HOME", str(tmp_path / "ov"))
    monkeypatch.setenv("OPENVAULT_KEY", Fernet.generate_key().decode())
    app_dir = tmp_path / "demo"
    app_dir.mkdir()
    (app_dir / "package.json").write_text('{"name":"demo"}', encoding="utf-8")

    # vps_ssh is a target that really leaves the machine, so the route is now
    # behind the leave gate. Satisfy the gate, or this asserts 403 and proves
    # nothing about how a pending host step is classified.
    gate_vault = KeyVault(db_path=tmp_path / "keys.db", seal=Seal())
    rec = gate_vault.create(
        label="gate-key",
        provider="openai",
        secret="sk-test-gate-aaaaaaaa",
        role="primary",
        base_url="https://example.invalid/v1",
    )
    gate_vault.set_precheck(rec.id, status="ok", latency_ms=1.0, error=None)

    client = TestClient(
        create_app(vault=gate_vault, mock_health=True, enable_precheck_loop=False),
        client=("127.0.0.1", 5555),
    )
    resp = client.post(
        "/api/ship/engine",
        json={
            "target": "vps_ssh",
            "project_path": str(app_dir),
            "hostname": "app.example.com",
        },
    )
    assert resp.status_code == 200, resp.text
    body = resp.json()
    assert body["ok"] is False, "no server address means the deploy did not happen"
    assert body["deployment"]["status"] == "blocked"
    assert body["deployment"]["ready"] is False
    assert body["deployment"]["public_url"] == ""


def test_build_requirement_comes_from_the_adapter_not_the_caller(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Detect -> build -> ship must complete without the caller guessing.

    one-press hardcoded run_build=False and the web UI sent it only for
    Cloudflare Pages, so a Netlify deploy reached the host step with nothing
    built and refused - a dead end the user could not fix from the UI.
    """
    from openmw.openvault.ship.hosts import needs_local_build

    # The adapters that upload a directory say so; the ones that build elsewhere
    # do not, so we never burn minutes building for them.
    assert needs_local_build("cloudflare_pages") is True
    assert needs_local_build("netlify") is True
    assert needs_local_build("coolify") is False
    assert needs_local_build("vps_ssh") is False
    assert needs_local_build("local_demo") is False

    monkeypatch.setenv("OPENVAULT_HOME", str(tmp_path / "ov"))
    app_dir = tmp_path / "site"
    app_dir.mkdir()
    (app_dir / "package.json").write_text(
        '{"name":"site","scripts":{"build":"echo built"}}', encoding="utf-8"
    )

    # run_build not passed at all, exactly as one-press calls it.
    out = run_ship_engine(
        target="netlify",
        project_path=str(app_dir),
        hostname="site.example.com",
    )
    steps = {s["id"]: s for s in out["deployment"]["steps"]}
    assert "build" in steps
    assert steps["build"]["title"] == "Local build", (
        "a target that uploads an artifact must reach the real build step, "
        f"got {steps['build']['title']!r}"
    )
    # It fails without a Netlify token, but on the token - not on "nothing was built".
    assert "nothing was built" not in steps["host"]["detail"]


def test_ship_engine_route_is_gated_for_targets_that_leave_the_machine(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """/api/ship/engine had no leave gate at all.

    Harmless while every real target was a stub; once the VPS adapter landed it
    was an unauthenticated route that SSHes into a box and swaps live traffic.
    """
    monkeypatch.setenv("OPENVAULT_HOME", str(tmp_path / "ov"))
    app_dir = tmp_path / "demo"
    app_dir.mkdir()
    (app_dir / "package.json").write_text('{"name":"demo"}', encoding="utf-8")

    client = TestClient(
        create_app(mock_health=True, enable_precheck_loop=False), client=("127.0.0.1", 5555)
    )
    body = {
        "project_path": str(app_dir),
        "hostname": "app.example.com",
        "vps_host": "203.0.113.10",
    }
    blocked = client.post("/api/ship/engine", json={**body, "target": "vps_ssh"})
    assert blocked.status_code == 403, "an empty vault must not be able to deploy to a box"
    assert blocked.json()["detail"]["allowed"] is False

    # R-0005: the gate must not start refusing targets that never leave.
    local = client.post("/api/ship/engine", json={**body, "target": "local_demo"})
    assert local.status_code == 200


def test_engine_local_demo_still_succeeds(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """R-0005: the stricter rule must not start refusing work that really worked."""
    monkeypatch.setenv("OPENVAULT_HOME", str(tmp_path / "ov"))
    app_dir = tmp_path / "demo"
    app_dir.mkdir()
    (app_dir / "package.json").write_text('{"name":"demo"}', encoding="utf-8")
    out = run_ship_engine(target="local_demo", project_path=str(app_dir))
    assert out["ok"] is True
    assert out["deployment"]["status"] == "simulated"


def test_concurrent_deploy_for_one_project_is_refused(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Two runs on one VPS pick the same colour, the same ports, and race docker rm."""
    monkeypatch.setenv("OPENVAULT_HOME", str(tmp_path / "ov"))
    app_dir = tmp_path / "demo"
    app_dir.mkdir()
    (app_dir / "package.json").write_text('{"name":"demo"}', encoding="utf-8")

    key = deploy_key(
        target="vps_ssh", project_path=str(app_dir), hostname="", vps_host="203.0.113.10"
    )
    with project_deploy_lock(key), pytest.raises(DeployInProgressError):
        run_ship_engine(
            target="vps_ssh",
            project_path=str(app_dir),
            vps_host="203.0.113.10",
        )

    # The slot is released once the first deploy is done — on failure too.
    out = run_ship_engine(target="vps_ssh", project_path=str(app_dir), vps_host="")
    assert out["deployment"]["status"] == "blocked"
    assert not active_deploys(), "the lock must not leak after the run"


def test_a_different_project_is_not_blocked(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("OPENVAULT_HOME", str(tmp_path / "ov"))
    first = tmp_path / "a"
    second = tmp_path / "b"
    for d in (first, second):
        d.mkdir()
        (d / "package.json").write_text('{"name":"demo"}', encoding="utf-8")

    held = deploy_key(target="local_demo", project_path=str(first), hostname="", vps_host="")
    with project_deploy_lock(held):
        out = run_ship_engine(target="local_demo", project_path=str(second))
    assert out["ok"] is True


# --- ov#191: the local build step ------------------------------------------


def _pid_alive(pid: int) -> bool:
    """True while ``pid`` is a running process. A zombie counts as dead."""
    import os

    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    status = Path(f"/proc/{pid}/status")
    if status.is_file():
        for line in status.read_text(encoding="utf-8").splitlines():
            if line.startswith("State:"):
                return "Z" not in line.split(":", 1)[1]
    return True


def _fake_stack(
    monkeypatch: pytest.MonkeyPatch,
    app_dir: Path,
    *,
    install: str = "",
    build: str = "",
    start: str = "",
    output_directory: str = "dist",
) -> None:
    """Make detection return a stack with exactly these commands.

    The commands are small Python scripts in ``app_dir``: no npm, no network,
    no real build.
    """
    from openmw.openvault.ship import engine as engine_mod
    from openmw.openvault.ship.detect import DetectedStack

    def fake_detect(path: str | Path) -> DetectedStack:
        return DetectedStack(
            project_path=str(path),
            primary="vite",
            confidence=0.9,
            suggested_build=[c for c in (install, build, start) if c],
            install_command=install,
            build_command=build,
            start_command=start,
            output_directory=output_directory,
        )

    from openmw.openvault.ship import library as library_mod

    monkeypatch.setattr(engine_mod, "detect_project", fake_detect)
    monkeypatch.setattr(library_mod, "detect_project", fake_detect)


def _py(script: Path) -> str:
    import shlex
    import sys

    return f"{shlex.quote(sys.executable)} {shlex.quote(str(script))}"


def test_local_build_never_runs_the_start_command(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """ov#191 sprobe-02: the build chained install && build && start.

    A start command is a server that never exits, so the build step sat on the
    600 s timeout and left the server running on the operator's machine.
    """
    monkeypatch.setenv("OPENVAULT_HOME", str(tmp_path / "ov"))
    app_dir = tmp_path / "site"
    app_dir.mkdir()
    started = tmp_path / "start-ran"
    (app_dir / "install.py").write_text("print('installed')\n", encoding="utf-8")
    (app_dir / "build.py").write_text(
        "import pathlib\npathlib.Path('dist').mkdir(exist_ok=True)\n"
        "pathlib.Path('dist/index.html').write_text('ok')\nprint('built')\n",
        encoding="utf-8",
    )
    (app_dir / "start.py").write_text(
        f"import pathlib, time\npathlib.Path({str(started)!r}).write_text('x')\ntime.sleep(120)\n",
        encoding="utf-8",
    )
    _fake_stack(
        monkeypatch,
        app_dir,
        install=_py(app_dir / "install.py"),
        build=_py(app_dir / "build.py"),
        start=_py(app_dir / "start.py"),
    )
    # A hung build must still come back quickly in this test.
    from openmw.openvault.ship import engine as engine_mod

    monkeypatch.setattr(engine_mod, "_BUILD_TIMEOUT_S", 20.0, raising=False)

    import time

    began = time.monotonic()
    # local_demo + run_build is the probe's exact request; no host is contacted.
    out = run_ship_engine(target="local_demo", project_path=str(app_dir), run_build=True)
    elapsed = time.monotonic() - began

    build = next(s for s in out["deployment"]["steps"] if s["id"] == "build")
    assert not started.exists(), "the build step launched the start command"
    assert build["status"] == "pass", build
    assert "built" in build["detail"]
    assert elapsed < 15, f"build step took {elapsed:.1f}s"
    assert not active_deploys()


def test_build_timeout_kills_the_whole_process_tree(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """ov#191 sprobe-02: on timeout only the shell died, the grandchild lived on.

    The grandchild here stands in for ``uv run python app.py`` or ``node``: it
    keeps the output pipe open. The build step must come back soon after the
    timeout, kill it, and release the deploy lock.
    """
    import contextlib
    import os
    import signal
    import sys
    import time

    monkeypatch.setenv("OPENVAULT_HOME", str(tmp_path / "ov"))
    app_dir = tmp_path / "site"
    app_dir.mkdir()
    pid_file = tmp_path / "grandchild.pid"
    (app_dir / "build.py").write_text(
        "import pathlib, subprocess, sys, time\n"
        "child = subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(120)'])\n"
        f"pathlib.Path({str(pid_file)!r}).write_text(str(child.pid))\n"
        "time.sleep(120)\n",
        encoding="utf-8",
    )
    _fake_stack(monkeypatch, app_dir, build=_py(app_dir / "build.py"))
    from openmw.openvault.ship import engine as engine_mod

    monkeypatch.setattr(engine_mod, "_BUILD_TIMEOUT_S", 2.0, raising=False)

    began = time.monotonic()
    try:
        out = run_ship_engine(target="local_demo", project_path=str(app_dir), run_build=True)
        elapsed = time.monotonic() - began
        build = next(s for s in out["deployment"]["steps"] if s["id"] == "build")
        assert build["status"] == "fail"
        assert "timed out" in build["detail"]
        assert elapsed < 30, f"build step took {elapsed:.1f}s after a 2 s timeout"
        assert pid_file.is_file(), "the grandchild never started"
        grandchild = int(pid_file.read_text(encoding="utf-8"))
        deadline = time.monotonic() + 5
        while _pid_alive(grandchild) and time.monotonic() < deadline:
            time.sleep(0.1)
        assert not _pid_alive(grandchild), "the grandchild outlived the build timeout"
        assert not active_deploys(), "the deploy lock must be released"
    finally:
        if pid_file.is_file() and sys.platform != "win32":
            with contextlib.suppress(ProcessLookupError):
                os.kill(int(pid_file.read_text(encoding="utf-8")), signal.SIGKILL)


# --- ov#191: a failed build or detect publishes nothing ---------------------


def _record_deploys(monkeypatch: pytest.MonkeyPatch) -> list[str]:
    """Replace every artifact-uploading adapter's deploy() with a recorder."""
    from collections.abc import Callable

    from openmw.openvault.ship.hosts.base import DeployResult
    from openmw.openvault.ship.hosts.cloudflare_pages import CloudflarePagesAdapter
    from openmw.openvault.ship.hosts.netlify import NetlifyAdapter
    from openmw.openvault.ship.hosts.spaceship_ftp import SpaceshipFtpAdapter

    calls: list[str] = []

    def recorder(name: str) -> Callable[..., DeployResult]:
        def deploy(self: object, artifact_dir: Path, **_: object) -> DeployResult:
            calls.append(f"{name}:{artifact_dir}")
            return DeployResult(ok=True, url=f"https://{name}.example", detail="uploaded")

        return deploy

    monkeypatch.setattr(CloudflarePagesAdapter, "deploy", recorder("cloudflare_pages"))
    monkeypatch.setattr(NetlifyAdapter, "deploy", recorder("netlify"))
    monkeypatch.setattr(SpaceshipFtpAdapter, "deploy", recorder("spaceship_ftp"))
    return calls


@pytest.mark.parametrize("target", ["cloudflare_pages", "netlify", "spaceship_ftp"])
def test_failed_build_publishes_nothing(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, target: str
) -> None:
    """ov#191: a TypeScript error failed the build, and the stale dist/ went live anyway."""
    monkeypatch.setenv("OPENVAULT_HOME", str(tmp_path / "ov"))
    app_dir = tmp_path / "site"
    (app_dir / "dist").mkdir(parents=True)
    (app_dir / "dist" / "index.html").write_text("stale release", encoding="utf-8")
    (app_dir / "build.py").write_text(
        "import sys\nprint('error TS2322: bad type')\nsys.exit(2)\n", encoding="utf-8"
    )
    _fake_stack(monkeypatch, app_dir, build=_py(app_dir / "build.py"))
    calls = _record_deploys(monkeypatch)

    out = run_ship_engine(target=target, project_path=str(app_dir), hostname="site.example.com")

    steps = {s["id"]: s for s in out["deployment"]["steps"]}
    assert steps["build"]["status"] == "fail"
    assert "TS2322" in steps["build"]["detail"]
    assert calls == [], f"{target} published after a failed build: {calls}"
    assert steps["host"]["status"] == "skipped"
    assert "nothing was published" in steps["host"]["detail"]
    assert out["ok"] is False
    assert out["deployment"]["status"] == "failed"
    assert out["deployment"]["public_url"] == ""


def test_failed_detect_publishes_nothing(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """A GitHub source with no detectable stack fell through to the host step."""
    monkeypatch.setenv("OPENVAULT_HOME", str(tmp_path / "ov"))
    clone = tmp_path / "clone"
    (clone / "dist").mkdir(parents=True)
    (clone / "dist" / "notes.txt").write_text("not an app", encoding="utf-8")
    from openmw.openvault.ship import engine as engine_mod

    monkeypatch.setattr(engine_mod, "inspect_github_url", lambda url: {"ok": True})
    monkeypatch.setattr(
        engine_mod,
        "ensure_local_clone",
        lambda url: {"ok": True, "path": str(clone), "action": "clone"},
    )
    calls = _record_deploys(monkeypatch)

    out = run_ship_engine(
        target="spaceship_ftp",
        github_url="https://github.com/example/notes",
        hostname="notes.example.com",
    )

    steps = {s["id"]: s for s in out["deployment"]["steps"]}
    assert steps["detect"]["status"] == "fail"
    assert calls == [], f"published with no detected stack: {calls}"
    assert steps["host"]["status"] == "skipped"
    assert out["ok"] is False
