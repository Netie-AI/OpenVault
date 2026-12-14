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
