"""SSE producer for Ship engine deployments — matches apps/web/src/lib/sse/frames.ts.

Frames come from the record's append-only deploy log (``ShipDeployment.events``),
so a frame's ``eventId`` never changes once sent: the stream can follow a
running deploy, and a client that reconnects with ``Last-Event-ID`` gets exactly
the frames it missed. The terminal ``complete``/``end`` frames are added only
once the record has stopped running.
"""

from __future__ import annotations

import asyncio
import base64
import json
import time
from collections.abc import AsyncIterator
from typing import Any

from openmw.openvault.ship.engine import ShipDeployment, load_deployment

# Canonical rail steps (apps/web/src/lib/sse/steps.ts)
STEP_INDEX: dict[str, int] = {
    "prepare": 0,
    "clone": 1,
    "install": 2,
    "build": 3,
    "deploy": 4,
}
STEP_PROGRESS: dict[str, int] = {
    "prepare": 3,
    "clone": 10,
    "install": 30,
    "build": 55,
    "deploy": 80,
}

_ENGINE_TO_RAIL: dict[str, str] = {
    "source": "prepare",
    "detect": "prepare",
    "cicd": "install",
    "domain": "prepare",
    "preflight": "prepare",
    "build": "build",
    "install": "install",
    "host": "deploy",
    "openship": "deploy",
    "vps": "deploy",
    "aws": "deploy",
    "local": "deploy",
    "engine": "deploy",
}

#: How long one stream follows a running deploy before it gives up. Longer
#: than every engine budget (build 600 s, wrangler 900 s) with room to spare;
#: the client reconnects with Last-Event-ID if the deploy is still running.
FOLLOW_MAX_S = 3600.0


def _b64(text: str) -> str:
    return base64.b64encode(text.encode("utf-8")).decode("ascii")


def _rail_step(engine_step_id: str, *, github: bool) -> str:
    if engine_step_id == "source" and github:
        return "clone"
    return _ENGINE_TO_RAIL.get(engine_step_id, "prepare")


def _ui_status(status: str) -> str:
    if status == "pass":
        return "completed"
    if status == "fail":
        return "failed"
    if status in ("skipped", "simulated"):
        return "skipped"
    return "running"


def _frame(event_id: int, payload: dict[str, Any]) -> str:
    body = dict(payload)
    body.setdefault("eventId", event_id)
    data = json.dumps(body, separators=(",", ":"))
    return f"id: {event_id}\ndata: {data}\n\n"


def _events(dep: ShipDeployment) -> list[dict[str, Any]]:
    """The deploy log, or one step entry per step for records saved before it existed."""
    if dep.events:
        return dep.events
    return [
        {"kind": "step", "id": s.id, "title": s.title, "status": s.status, "detail": s.detail}
        for s in dep.steps
    ]


def _numbered_frames(dep: ShipDeployment) -> list[tuple[int, str]]:
    """Every frame for the record as it stands, with its stable event id."""
    frames: list[tuple[int, str]] = []
    eid = 0

    def emit(payload: dict[str, Any]) -> None:
        nonlocal eid
        eid += 1
        frames.append((eid, _frame(eid, payload)))

    emit({"type": "connected", "message": f"deployment {dep.deployment_id}"})
    emit({"type": "started", "message": f"target={dep.target}"})

    github = bool(dep.github_url.strip())
    for event in _events(dep):
        if event.get("kind") == "line":
            rail = _rail_step(str(event.get("step", "")), github=github)
            emit(
                {
                    "type": "log",
                    "step": rail,
                    "stepStatus": "running",
                    "data": _b64(f"{event.get('text', '')}\n"),
                    "level": "error" if event.get("level") == "error" else "info",
                }
            )
            continue
        step_id = str(event.get("id", ""))
        status = str(event.get("status", ""))
        title = str(event.get("title") or step_id)
        rail = _rail_step(step_id, github=github)
        ui_status = _ui_status(status)
        progress = STEP_PROGRESS.get(rail, 0)
        if ui_status == "completed":
            progress += 10
        emit(
            {
                "type": "phase",
                "phase": title,
                "step": rail,
                "stepStatus": ui_status,
                "currentStep": STEP_INDEX.get(rail, 0),
                "progress": progress,
            }
        )
        emit(
            {
                "type": "progress",
                "step": rail,
                "stepStatus": ui_status,
                "currentStep": STEP_INDEX.get(rail, 0),
                "progress": progress,
            }
        )
        line = f"[{status}] {title}: {event.get('detail') or step_id}\n"
        emit(
            {
                "type": "log",
                "step": rail,
                "stepStatus": ui_status,
                "data": _b64(line),
                "level": "error" if status == "fail" else "info",
            }
        )

    if dep.status == "running":
        return frames

    failed = any(s.status == "fail" for s in dep.steps)
    success = bool(dep.ready) and not failed
    if dep.status == "interrupted":
        emit(
            {
                "type": "log",
                "data": _b64("interrupted: OpenVault stopped while this deploy was running\n"),
                "level": "error",
            }
        )
    if dep.public_url:
        emit({"type": "log", "data": _b64(f"public_url={dep.public_url}\n"), "level": "info"})
    elif dep.mode == "simulated" or any(s.status == "simulated" for s in dep.steps):
        emit(
            {
                "type": "log",
                "data": _b64("non-production simulate — no live host URL\n"),
                "level": "info",
            }
        )
    emit(
        {
            "type": "complete",
            "success": success,
            "message": "ready" if success else "finished with issues",
            "exitCode": 0 if success else 1,
        }
    )
    emit({"type": "end", "exitCode": 0 if success else 1, "success": success})
    return frames


def deployment_frames(
    dep: ShipDeployment,
    *,
    last_event_id: int = 0,
) -> list[str]:
    """SSE frames for a deployment after ``last_event_id``.

    For a running record this is the prefix so far (no ``complete``/``end``).
    """
    return [frame for eid, frame in _numbered_frames(dep) if eid > last_event_id]


def _not_found() -> bytes:
    payload = {
        "type": "error",
        "error": "deployment not found",
        "errorCode": "not_found",
        "eventId": 1,
        "success": False,
    }
    return f"id: 1\ndata: {json.dumps(payload)}\n\n".encode()


async def stream_deployment(
    deployment_id: str,
    *,
    last_event_id: int = 0,
    pace_s: float = 0.02,
    poll_s: float = 0.5,
    heartbeat_s: float = 10.0,
    follow_max_s: float = FOLLOW_MAX_S,
) -> AsyncIterator[bytes]:
    """Async SSE byte stream for ``GET /api/ship/engine/{id}/stream``.

    Replays the record, then, while it is running, re-reads it every ``poll_s``
    and sends only new frames. A ``:`` comment goes out every ``heartbeat_s``
    of silence, so a quiet build does not look like a dead connection to the
    browser or to the console's rewrite proxy.
    """
    dep = await asyncio.to_thread(load_deployment, deployment_id)
    if dep is None:
        yield _not_found()
        return

    sent = last_event_id
    deadline = time.monotonic() + follow_max_s
    last_write = time.monotonic()
    while True:
        for eid, frame in _numbered_frames(dep):
            if eid <= sent:
                continue
            yield frame.encode("utf-8")
            sent = eid
            last_write = time.monotonic()
            if pace_s > 0:
                await asyncio.sleep(pace_s)
        if dep.status != "running" or time.monotonic() > deadline:
            return
        await asyncio.sleep(poll_s)
        if time.monotonic() - last_write >= heartbeat_s:
            yield b": keepalive\n\n"
            last_write = time.monotonic()
        reloaded = await asyncio.to_thread(load_deployment, deployment_id)
        if reloaded is None:
            return
        dep = reloaded
