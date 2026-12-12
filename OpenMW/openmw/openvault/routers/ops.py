"""Ops probes: readiness and Prometheus metrics.

``GET /api/readyz`` is a public probe (same class as ``/api/healthz``): it
reports sealed vs ready without secrets. ``GET /api/metrics`` is loopback plus
the admin header. An issued ``ov_`` key is not enough.
"""

from __future__ import annotations

from pathlib import Path

from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import JSONResponse, Response

from openmw.openvault.vault.admin_token import ADMIN_HEADER, admin_token_matches
from openmw.openvault.vault.crypto import Seal
from openmw.openvault.vault.ops_http import DrainGate
from openmw.openvault.vault.ops_metrics import render_metrics
from openmw.openvault.vault.ops_ready import ready_payload


def build_ops_router() -> APIRouter:
    router = APIRouter(tags=["ops"])

    @router.get("/api/readyz")
    def readyz(request: Request) -> JSONResponse:
        seal = getattr(request.app.state, "seal", None)
        if not isinstance(seal, Seal):
            seal = Seal()
        db_path = getattr(request.app.state, "vault_db_path", None)
        path = db_path if isinstance(db_path, Path) else Path("keys.db")
        drain = getattr(request.app.state, "drain", None)
        gate = drain if isinstance(drain, DrainGate) else None
        status, body = ready_payload(seal=seal, vault_db_path=path, drain=gate)
        return JSONResponse(status_code=status, content=body)

    @router.get("/api/metrics")
    def metrics(request: Request) -> Response:
        from openmw.openvault.app import _require_loopback

        _require_loopback(request, "metrics")
        presented = (request.headers.get(ADMIN_HEADER) or "").strip()
        if not admin_token_matches(presented):
            raise HTTPException(status_code=401, detail="unauthorized")
        body = render_metrics()
        return Response(content=body, media_type="text/plain; version=0.0.4; charset=utf-8")

    return router


__all__ = ["build_ops_router"]
