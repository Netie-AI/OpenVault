"""ov#191 part 2: a deploy has a record, a log and a stream while it runs.

Every subprocess here is a small Python script; every host adapter is faked.
No real build, wrangler, Netlify, Coolify, FTP or SSH is contacted.
"""

from __future__ import annotations

import asyncio
import base64
import json
import shlex
import sys
import threading
import time
from pathlib import Path
from typing import Any

import pytest

from openmw.openvault.ship import engine as engine_mod
from openmw.openvault.ship import library as library_mod
from openmw.openvault.ship.detect import DetectedStack
from openmw.openvault.ship.engine import active_deploys, load_deployment, run_ship_engine


def _py(script: Path) -> str:
    return f"{shlex.quote(sys.executable)} {shlex.quote(str(script))}"


def _fake_stack(
    monkeypatch: pytest.MonkeyPatch, *, build: str, output_directory: str = "dist"
) -> None:
    def fake_detect(path: str | Path) -> DetectedStack:
        return DetectedStack(
            project_path=str(path),
            primary="vite",
            confidence=0.9,
            suggested_build=[build],
            install_command="",
            build_command=build,
            start_command="",
            output_directory=output_directory,
        )

    monkeypatch.setattr(engine_mod, "detect_project", fake_detect)
    monkeypatch.setattr(library_mod, "detect_project", fake_detect)


def _wait_for(path: Path, seconds: float = 20.0) -> None:
    deadline = time.monotonic() + seconds
    while not path.exists():
        if time.monotonic() > deadline:
            raise AssertionError(f"{path.name} never appeared")
        time.sleep(0.05)


def _records_dir(tmp_path: Path) -> Path:
    return tmp_path / "ov" / "ship_engine"


def _only_record_id(tmp_path: Path) -> str:
    files = list(_records_dir(tmp_path).glob("*.json"))
    assert len(files) == 1, files
    return files[0].stem


# --- item 1: the record exists, with its id, before the first step finishes --


def test_deployment_record_is_running_while_the_build_runs(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """sprobe-04: the record was written only after every step, so a 10-minute
    build had no id, no log and nothing to stream."""
    monkeypatch.setenv("OPENVAULT_HOME", str(tmp_path / "ov"))
    app_dir = tmp_path / "site"
    app_dir.mkdir()
    seen = tmp_path / "seen.json"
    (app_dir / "build.py").write_text(
        "import json, pathlib\n"
        f"d = pathlib.Path({str(_records_dir(tmp_path))!r})\n"
        "recs = [json.loads(p.read_text()) for p in d.glob('*.json')] if d.is_dir() else []\n"
        f"pathlib.Path({str(seen)!r}).write_text(json.dumps(recs))\n"
        "pathlib.Path('dist').mkdir(exist_ok=True)\n"
        "print('built')\n",
        encoding="utf-8",
    )
    _fake_stack(monkeypatch, build=_py(app_dir / "build.py"))

    out = run_ship_engine(target="local_demo", project_path=str(app_dir), run_build=True)

    during = json.loads(seen.read_text(encoding="utf-8"))
    assert len(during) == 1, "no deployment record existed while the build ran"
    rec = during[0]
    assert rec["deployment_id"] == out["deployment"]["deployment_id"]
    assert rec["status"] == "running"
    by_id = {s["id"]: s for s in rec["steps"]}
    assert by_id["source"]["status"] == "pass"
    assert by_id["build"]["status"] == "running"
    assert "host" not in by_id
    # The deploy log already holds the finished steps and the running build.
    kinds = [(e["kind"], e.get("id"), e.get("status")) for e in rec["events"]]
    assert ("step", "source", "pass") in kinds
    assert ("step", "build", "running") in kinds

    final = load_deployment(out["deployment"]["deployment_id"])
    assert final is not None
    assert final.status == "simulated"
    assert [s.status for s in final.steps if s.id == "build"] == ["pass"]
    assert not active_deploys()


def test_a_record_left_running_by_a_dead_process_reads_as_interrupted(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A restart mid-deploy must not leave a record that claims to be running forever."""
    monkeypatch.setenv("OPENVAULT_HOME", str(tmp_path / "ov"))
    from openmw.openvault.ship.engine import EngineStep, ShipDeployment, save_deployment

    save_deployment(
        ShipDeployment(
            deployment_id="orphan000001",
            target="netlify",
            project_path=str(tmp_path),
            hostname="",
            steps=[EngineStep("build", "Local build", "running", "npm run build")],
            status="running",
        )
    )
    dep = load_deployment("orphan000001")
    assert dep is not None
    assert dep.status == "interrupted"


def _decode_frames(chunks: list[bytes]) -> list[dict[str, Any]]:
    frames: list[dict[str, Any]] = []
    for block in b"".join(chunks).decode("utf-8").split("\n\n"):
        for line in block.splitlines():
            if line.startswith("data: "):
                frames.append(json.loads(line[len("data: ") :]))
    return frames


def _log_text(frame: dict[str, Any]) -> str:
    return base64.b64decode(frame["data"]).decode("utf-8") if frame.get("data") else ""


def test_stream_follows_a_running_deploy_until_it_ends(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The stream loaded a finished record once. Now it follows a running one."""
    from openmw.openvault.ship.stream import stream_deployment

    monkeypatch.setenv("OPENVAULT_HOME", str(tmp_path / "ov"))
    app_dir = tmp_path / "site"
    app_dir.mkdir()
    started = tmp_path / "started"
    go = tmp_path / "go"
    (app_dir / "build.py").write_text(
        "import pathlib, time\n"
        f"pathlib.Path({str(started)!r}).write_text('x')\n"
        "deadline = time.time() + 20\n"
        f"while not pathlib.Path({str(go)!r}).exists() and time.time() < deadline:\n"
        "    time.sleep(0.05)\n"
        "print('built after go')\n",
        encoding="utf-8",
    )
    _fake_stack(monkeypatch, build=_py(app_dir / "build.py"))

    result: dict[str, Any] = {}

    def deploy() -> None:
        result["out"] = run_ship_engine(
            target="local_demo", project_path=str(app_dir), run_build=True
        )

    worker = threading.Thread(target=deploy, daemon=True)
    worker.start()
    try:
        _wait_for(started)
        dep_id = _only_record_id(tmp_path)

        async def consume() -> tuple[list[bytes], list[bytes]]:
            before_go: list[bytes] = []
            after_go: list[bytes] = []
            sink = before_go
            async for chunk in stream_deployment(dep_id, pace_s=0, poll_s=0.05, heartbeat_s=60.0):
                sink.append(chunk)
                if sink is before_go and b"Local build" in chunk:
                    go.write_text("x", encoding="utf-8")
                    sink = after_go
            return before_go, after_go

        before, after = asyncio.run(asyncio.wait_for(consume(), timeout=30))
    finally:
        go.write_text("x", encoding="utf-8")
        worker.join(timeout=30)

    early = _decode_frames(before)
    late = _decode_frames(after)
    assert not any(f["type"] in ("complete", "end") for f in early), "ended before the deploy did"
    assert any(f["type"] == "phase" and f.get("stepStatus") == "running" for f in early)
    assert any(f["type"] == "complete" for f in late), "the stream stopped following"
    assert "built after go" in "".join(_log_text(f) for f in late if f["type"] == "log")
    ids = [f["eventId"] for f in early + late]
    assert ids == sorted(ids) and len(ids) == len(set(ids)), "event ids must be monotonic"
    assert result["out"]["deployment"]["deployment_id"] == dep_id


def test_stream_resume_skips_frames_already_sent(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Event ids are stable across replays, so Last-Event-ID resumes cleanly."""
    from openmw.openvault.ship.stream import stream_deployment

    monkeypatch.setenv("OPENVAULT_HOME", str(tmp_path / "ov"))
    app_dir = tmp_path / "demo"
    app_dir.mkdir()
    (app_dir / "package.json").write_text('{"name":"demo"}', encoding="utf-8")
    out = run_ship_engine(target="local_demo", project_path=str(app_dir))
    dep_id = out["deployment"]["deployment_id"]

    async def collect(last: int) -> list[dict[str, Any]]:
        return _decode_frames(
            [c async for c in stream_deployment(dep_id, last_event_id=last, pace_s=0)]
        )

    full = asyncio.run(collect(0))
    tail = asyncio.run(collect(4))
    assert [f["eventId"] for f in tail] == [f["eventId"] for f in full if f["eventId"] > 4]
    assert tail == [f for f in full if f["eventId"] > 4]


# --- item 2: provider and build logs reach the record, tail kept, scrubbed ---


def _built_site(tmp_path: Path, monkeypatch: pytest.MonkeyPatch, script: str) -> Path:
    monkeypatch.setenv("OPENVAULT_HOME", str(tmp_path / "ov"))
    app_dir = tmp_path / "site"
    app_dir.mkdir()
    (app_dir / "build.py").write_text(
        "import pathlib\npathlib.Path('dist').mkdir(exist_ok=True)\n"
        "pathlib.Path('dist/index.html').write_text('ok')\n" + script,
        encoding="utf-8",
    )
    _fake_stack(monkeypatch, build=_py(app_dir / "build.py"))
    return app_dir


def _fake_cloudflare(monkeypatch: pytest.MonkeyPatch, result: Any) -> None:
    from openmw.openvault.ship.hosts.cloudflare_pages import CloudflarePagesAdapter

    def deploy(self: object, artifact_dir: Path, **_: object) -> Any:
        return result

    monkeypatch.setattr(CloudflarePagesAdapter, "deploy", deploy)


def _record_text(tmp_path: Path, dep_id: str) -> str:
    return (_records_dir(tmp_path) / f"{dep_id}.json").read_text(encoding="utf-8")


def test_wrangler_failure_log_reaches_the_record_and_the_stream(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """ship-provider-logs-dropped: the record said only 'wrangler exited 1'."""
    from openmw.openvault.ship.hosts.base import DeployResult
    from openmw.openvault.ship.stream import deployment_frames

    app_dir = _built_site(tmp_path, monkeypatch, "print('built')\n")
    _fake_cloudflare(
        monkeypatch,
        DeployResult(
            ok=False,
            detail="wrangler exited 1",
            log="Uploading... (3/3)\n✘ [ERROR] A request to the Cloudflare API failed.\n"
            "Authentication error [code: 10000]\n",
        ),
    )

    out = run_ship_engine(target="cloudflare_pages", project_path=str(app_dir))

    host = next(s for s in out["deployment"]["steps"] if s["id"] == "host")
    assert host["status"] == "fail"
    assert host["detail"] == "wrangler exited 1"
    assert "Authentication error [code: 10000]" in host["log"]
    dep = load_deployment(out["deployment"]["deployment_id"])
    assert dep is not None
    saved_host = next(s for s in dep.steps if s.id == "host")
    assert "Authentication error [code: 10000]" in saved_host.log
    logs = "".join(_log_text(json.loads(f.split("data: ", 1)[1])) for f in deployment_frames(dep))
    assert "Authentication error [code: 10000]" in logs


def test_build_output_keeps_the_tail_not_the_head(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The npm or vite error is at the end of a long log; detail[:4000] cut it off."""
    app_dir = _built_site(
        tmp_path,
        monkeypatch,
        "import sys\n"
        "for i in range(3000):\n"
        "    print('transforming module %05d ' % i + 'x' * 40)\n"
        "print('error TS2322: the real cause is here')\n"
        "sys.exit(1)\n",
    )

    out = run_ship_engine(target="local_demo", project_path=str(app_dir), run_build=True)

    build = next(s for s in out["deployment"]["steps"] if s["id"] == "build")
    assert build["status"] == "fail"
    assert "the real cause is here" in build["detail"]
    assert "the real cause is here" in build["log"]
    assert "module 00000" not in build["detail"], "the head was kept"
    assert len(build["detail"]) <= 4200
    assert len(build["log"]) <= 8200
    # The live log is bounded too, and still ends with the error line.
    dep = load_deployment(out["deployment"]["deployment_id"])
    assert dep is not None
    lines = [e["text"] for e in dep.events if e["kind"] == "line"]
    assert 0 < len(lines) <= 450
    assert lines[-1].endswith("the real cause is here")
    assert any("lines not shown" in line for line in lines)


def test_build_lines_reach_the_record_while_the_build_runs(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Build output used to be captured whole and shown only at the end."""
    seen = tmp_path / "seen.json"
    app_dir = _built_site(
        tmp_path,
        monkeypatch,
        "import json, sys, time\n"
        "print('step one of the build', flush=True)\n"
        "time.sleep(1.2)\n"
        f"d = pathlib.Path({str(_records_dir(tmp_path))!r})\n"
        "recs = [json.loads(p.read_text()) for p in d.glob('*.json')]\n"
        f"pathlib.Path({str(seen)!r}).write_text(json.dumps(recs))\n",
    )

    run_ship_engine(target="local_demo", project_path=str(app_dir), run_build=True)

    during = json.loads(seen.read_text(encoding="utf-8"))
    texts = [e.get("text", "") for e in during[0]["events"] if e["kind"] == "line"]
    assert "step one of the build" in texts


def test_a_planted_secret_never_reaches_the_record(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Host token and app env values are scrubbed from build output, provider
    log, step detail and the returned payload, even where a tail cut would
    split the value."""
    from openmw.openvault.ship.hosts.base import DeployResult

    token = "cf-planted-TOKEN-9f8e7d6c5b4a"
    app_dir = _built_site(
        tmp_path,
        monkeypatch,
        # The long run of Z puts the tail cut in the middle of the token.
        f"print('using token {token}' + 'Z' * 1990)\nprint('built')\n",
    )
    _fake_cloudflare(
        monkeypatch,
        DeployResult(
            ok=False,
            detail=f"wrangler exited 1 (token {token})",
            log=f"Authorization: Bearer {token}\nAuthentication error [code: 10000]\n",
        ),
    )

    out = run_ship_engine(
        target="cloudflare_pages",
        project_path=str(app_dir),
        ship_env={"CLOUDFLARE_API_TOKEN": token, "CLOUDFLARE_ACCOUNT_ID": "acct-planted-77"},
    )

    dep_id = out["deployment"]["deployment_id"]
    on_disk = _record_text(tmp_path, dep_id)
    returned = json.dumps(out)
    for blob in (on_disk, returned):
        assert token not in blob
        assert token[-10:] not in blob, "a tail cut left part of the token"
        assert token[:10] not in blob, "a line cut left part of the token"
        assert "acct-planted-77" not in blob
    assert "Authentication error [code: 10000]" in on_disk
    assert "[redacted]" in on_disk
