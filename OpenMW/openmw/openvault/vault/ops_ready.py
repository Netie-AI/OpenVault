"""Readiness payload distinct from liveness ``/api/healthz``.

healthz answers 200 as soon as the process can speak HTTP. readyz answers 200
only when the vault is unsealed, the process is not draining, ``keys.db``
opens, and Redis (when configured) responds. Callers poll this instead of
treating connection-refused then ``openvault_vault_sealed`` as a startup
protocol. The body never includes URLs, tokens, or key material.
"""

from __future__ import annotations

import os
import sqlite3
from pathlib import Path
from typing import Any

from openmw.openvault.vault.crypto import Seal
from openmw.openvault.vault.ops_http import DrainGate


def _keys_db_state(path: Path) -> str:
    try:
        uri = path.resolve().as_posix()
        conn = sqlite3.connect(f"file:{uri}?mode=ro", uri=True, timeout=1.0)
        try:
            conn.execute("SELECT 1")
        finally:
            conn.close()
    except Exception:
        return "error"
    return "ok"


def _redis_state() -> str:
    url = (os.environ.get("OPENVAULT_REDIS_URL") or "").strip()
    if not url:
        return "disabled"
    try:
        import redis
    except ImportError:
        return "error"
    try:
        client = redis.Redis.from_url(
            url,
            socket_connect_timeout=1,
            socket_timeout=1,
        )
        try:
            client.ping()
        finally:
            close = getattr(client, "close", None)
            if callable(close):
                close()
    except Exception:
        return "error"
    return "ok"


def ready_payload(
    *,
    seal: Seal,
    vault_db_path: Path,
    drain: DrainGate | None,
) -> tuple[int, dict[str, Any]]:
    """Return ``(status_code, body)``. 200 only when ready to serve hops."""
    sealed = bool(seal.is_sealed)
    draining = bool(drain.draining) if drain is not None else False
    keys_db = _keys_db_state(vault_db_path)
    redis_state = _redis_state()
    vault_state = "sealed" if sealed else "unsealed"
    ready = (not sealed) and (not draining) and keys_db == "ok" and redis_state != "error"
    body: dict[str, Any] = {
        "status": "ready" if ready else "not_ready",
        "service": "openvault",
        "sealed": sealed,
        "draining": draining,
        "dependencies": {
            "vault": vault_state,
            "keys_db": keys_db,
            "redis": redis_state,
        },
    }
    return (200 if ready else 503, body)


__all__ = ["ready_payload"]
