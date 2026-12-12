"""Request ids, in-flight drain, and the outer HTTP middleware.

``X-Request-Id`` is echoed when it is a short token. Anything else is replaced
with a new id so a caller cannot stuff a secret into logs. Drain refuses new
work with 503 while ``/api/healthz`` and ``/api/readyz`` still answer.
"""

from __future__ import annotations

import asyncio
import os
import re
import threading
import time
import uuid
from typing import Any

from starlette.requests import Request
from starlette.responses import JSONResponse
from structlog.contextvars import bind_contextvars, unbind_contextvars

from openmw.openvault.vault.http_guard import route_path
from openmw.openvault.vault.ops_metrics import record_http

REQUEST_ID_HEADER = "X-Request-Id"
DRAIN_TIMEOUT_ENV = "OPENVAULT_DRAIN_TIMEOUT_S"
DEFAULT_DRAIN_TIMEOUT_S = 30.0
_PROBE_PATHS = frozenset({"/api/healthz", "/api/readyz"})
_REQUEST_ID_RE = re.compile(r"^[A-Za-z0-9._\-:]{1,128}$")
_SECRET_PREFIXES = ("ov_", "ovlease_", "sk-", "ghp_", "xox")


class DrainGate:
    """Count in-flight HTTP requests and stop admitting new ones on shutdown."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._draining = False
        self._in_flight = 0
        self._idle = threading.Event()
        self._idle.set()

    @property
    def draining(self) -> bool:
        return self._draining

    @property
    def in_flight(self) -> int:
        with self._lock:
            return self._in_flight

    def reset(self) -> None:
        """A new serving period. TestClient close plus a later ASGI call."""
        with self._lock:
            self._draining = False
            if self._in_flight == 0:
                self._idle.set()

    def begin(self) -> None:
        with self._lock:
            self._draining = True

    def enter(self) -> None:
        with self._lock:
            self._in_flight += 1
            self._idle.clear()

    def leave(self) -> None:
        with self._lock:
            self._in_flight = max(0, self._in_flight - 1)
            if self._in_flight == 0:
                self._idle.set()

    async def wait_idle(self, timeout: float) -> bool:
        """True when in-flight reached 0 before ``timeout`` seconds."""
        return await asyncio.to_thread(self._idle.wait, timeout)


def drain_timeout_s() -> float:
    raw = (os.environ.get(DRAIN_TIMEOUT_ENV) or "").strip()
    if not raw:
        return DEFAULT_DRAIN_TIMEOUT_S
    try:
        value = float(raw)
    except ValueError:
        return DEFAULT_DRAIN_TIMEOUT_S
    return max(0.1, min(value, 120.0))


def new_request_id() -> str:
    return uuid.uuid4().hex


def parse_request_id(raw: str | None) -> str:
    """Accept a caller id or mint one. Never keep whitespace, CR, or long blobs.

    Values that look like issued keys or common secret prefixes are dropped
    so they cannot ride into logs on ``X-Request-Id``.
    """
    value = (raw or "").strip()
    if _REQUEST_ID_RE.fullmatch(value) is None:
        return new_request_id()
    lower = value.lower()
    if any(lower.startswith(prefix) for prefix in _SECRET_PREFIXES):
        return new_request_id()
    return value


def header_request_id(headers: Any) -> str | None:
    if headers is None:
        return None
    getter = getattr(headers, "get", None)
    if getter is None:
        return None
    value = getter(REQUEST_ID_HEADER)
    if value:
        return str(value)
    value = getter(REQUEST_ID_HEADER.lower())
    if value:
        return str(value)
    return None


def current_request_id() -> str:
    """Id bound for this task, or a fresh one if middleware has not run."""
    from structlog.contextvars import get_contextvars

    bound = get_contextvars().get("request_id")
    if isinstance(bound, str) and bound:
        return bound
    return new_request_id()


def _draining_response() -> JSONResponse:
    return JSONResponse(
        status_code=503,
        content={
            "error": {
                "message": "shutting down",
                "type": "openvault_draining",
            }
        },
    )


def _matched_path(scope: dict[str, Any]) -> str:
    route = scope.get("route")
    path = getattr(route, "path", None)
    if isinstance(path, str) and path.startswith("/"):
        return path
    return "other"


class OpsHttpMiddleware:
    """Outer ASGI wrapper: request id, drain, HTTP metrics. Not a secret surface."""

    def __init__(self, app: Any, drain: DrainGate) -> None:
        self.app = app
        self.drain = drain

    async def __call__(self, scope: Any, receive: Any, send: Any) -> None:
        if scope.get("type") != "http":
            await self.app(scope, receive, send)
            return
        request = Request(scope, receive)
        routed = route_path(request) or ""
        request_id = parse_request_id(header_request_id(request.headers))
        bind_contextvars(request_id=request_id)
        probe = routed in _PROBE_PATHS
        if self.drain.draining and not probe:
            refused = _draining_response()
            refused.headers[REQUEST_ID_HEADER] = request_id
            try:
                await refused(scope, receive, send)
            finally:
                unbind_contextvars("request_id")
            return

        started = time.perf_counter()
        status_holder = {"code": 500}

        async def send_with_id(message: Any) -> None:
            if message.get("type") == "http.response.start":
                status_holder["code"] = int(message.get("status") or 500)
                headers = list(message.get("headers") or [])
                key = REQUEST_ID_HEADER.lower().encode("latin-1")
                headers = [pair for pair in headers if pair[0].lower() != key]
                headers.append((key, request_id.encode("latin-1")))
                message = {**message, "headers": headers}
            await send(message)

        self.drain.enter()
        try:
            await self.app(scope, receive, send_with_id)
        finally:
            self.drain.leave()
            elapsed = time.perf_counter() - started
            method = str(scope.get("method") or "GET")
            record_http(method, _matched_path(scope), status_holder["code"], elapsed)
            unbind_contextvars("request_id")


__all__ = [
    "DEFAULT_DRAIN_TIMEOUT_S",
    "DRAIN_TIMEOUT_ENV",
    "REQUEST_ID_HEADER",
    "DrainGate",
    "OpsHttpMiddleware",
    "current_request_id",
    "drain_timeout_s",
    "new_request_id",
    "parse_request_id",
]
