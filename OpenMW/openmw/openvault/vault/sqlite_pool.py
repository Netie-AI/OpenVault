"""Thread-local SQLite connections for keys.db.

WAL plus one live connection per thread per path. Callers may still wrap the
handle in ``contextlib.closing``; ``close()`` resets connection settings and
returns the handle to the pool instead of dropping it. ``close_all()`` really
closes every thread's handles so tests can delete temp files and so shutdown
does not leave worker-thread fds.

Do not share a raw ``sqlite3.Connection`` across threads. Each worker that
runs ``asyncio.to_thread`` gets its own handle.
"""

from __future__ import annotations

import contextlib
import sqlite3
import threading
from pathlib import Path
from typing import Any, cast

_BUSY_MS = 5000
_tls = threading.local()
_global_lock = threading.Lock()
_all_caches: dict[int, dict[str, _PooledConnection]] = {}


class _PooledConnection:
    """Proxy that no-ops ``close()`` so existing ``closing()`` call sites reuse."""

    def __init__(self, conn: sqlite3.Connection) -> None:
        object.__setattr__(self, "_conn", conn)
        object.__setattr__(self, "_real_close", conn.close)

    def close(self) -> None:
        conn: sqlite3.Connection = object.__getattribute__(self, "_conn")
        with contextlib.suppress(sqlite3.Error):
            # SeatStore sets isolation_level=None (autocommit). Restore default
            # so the next borrower still gets DEFERRED transactions.
            conn.isolation_level = ""

    def really_close(self) -> None:
        conn: sqlite3.Connection = object.__getattribute__(self, "_conn")
        with contextlib.suppress(sqlite3.Error):
            conn.rollback()
        real_close = object.__getattribute__(self, "_real_close")
        with contextlib.suppress(Exception):
            real_close()

    def __enter__(self) -> _PooledConnection:
        object.__getattribute__(self, "_conn").__enter__()
        return self

    def __exit__(self, exc_type: object, exc: object, tb: object) -> bool | None:
        result = object.__getattribute__(self, "_conn").__exit__(exc_type, exc, tb)
        return bool(result) if result is not None else None

    def __getattr__(self, name: str) -> Any:
        return getattr(object.__getattribute__(self, "_conn"), name)

    def __setattr__(self, name: str, value: Any) -> None:
        if name in {"_conn", "_real_close"}:
            object.__setattr__(self, name, value)
            return
        setattr(object.__getattribute__(self, "_conn"), name, value)


def _cache() -> dict[str, _PooledConnection]:
    held: dict[str, _PooledConnection] | None = getattr(_tls, "conns", None)
    if held is None:
        held = {}
        _tls.conns = held
    with _global_lock:
        _all_caches[id(held)] = held
    return held


def _apply_pragmas(conn: sqlite3.Connection) -> None:
    # WAL lets readers proceed while a writer is in a transaction. NORMAL is
    # the usual pairing: still durable on process exit, cheaper than FULL.
    conn.execute("PRAGMA journal_mode=WAL").fetchone()
    conn.execute("PRAGMA synchronous=NORMAL")
    conn.execute(f"PRAGMA busy_timeout={_BUSY_MS}")
    conn.execute("PRAGMA foreign_keys=ON")


def connect_keys_db(path: Path | str) -> sqlite3.Connection:
    """Return a pooled connection to ``path`` with WAL enabled.

    The returned object is a connection stand-in. Treat it like
    ``sqlite3.Connection``. Do not keep it beyond the calling function; the
    pool owns the real handle.
    """
    db_path = Path(path)
    db_path.parent.mkdir(parents=True, exist_ok=True)
    key = str(db_path.resolve())
    held = _cache()
    pooled = held.get(key)
    if pooled is not None:
        conn: sqlite3.Connection = object.__getattribute__(pooled, "_conn")
        try:
            conn.execute("SELECT 1").fetchone()
            return cast(sqlite3.Connection, pooled)
        except sqlite3.Error:
            pooled.really_close()
            held.pop(key, None)
    # check_same_thread=False so shutdown/tests can close worker-thread
    # handles. Each thread still keeps its own connection; do not share it.
    raw = sqlite3.connect(str(db_path), timeout=5.0, check_same_thread=False)
    raw.row_factory = sqlite3.Row
    _apply_pragmas(raw)
    pooled = _PooledConnection(raw)
    held[key] = pooled
    return cast(sqlite3.Connection, pooled)


def journal_mode(path: Path | str) -> str:
    """Current ``journal_mode`` for ``path``, lowercased. Empty when unreadable."""
    conn = connect_keys_db(path)
    try:
        row = conn.execute("PRAGMA journal_mode").fetchone()
    except sqlite3.Error:
        return ""
    if row is None:
        return ""
    return str(row[0]).lower()


def close_all() -> None:
    """Close every thread's pooled connections.

    Shutdown and tests call this. Do not call it while a request is using a
    handle: the next ``connect_keys_db`` on that thread opens a new one.
    """
    with _global_lock:
        caches = list(_all_caches.values())
        _all_caches.clear()
    for held in caches:
        for pooled in list(held.values()):
            pooled.really_close()
        held.clear()


close_pooled_connections = close_all
