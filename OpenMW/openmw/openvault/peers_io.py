"""The local mesh file's lock, its writes, and the operator's URLs (OpenVault#189).

Shared by ``mesh.local_mesh`` and ``route.access`` so neither imports the
other. Standard library only.

- ``mesh_lock``: every read and every read-modify-write of local_mesh.json
  holds it. Windows cannot replace a file another handle has open, so a reader
  outside the lock can make an operator's save fail.
- ``atomic_write``: tmp file plus ``os.replace``, retried on the Windows
  sharing error, and the tmp file is always removed.
- ``operator_url``: the URLs the running app was given (``create_app`` /
  ``--cortex-url``). They are the operator's defaults while the app runs and
  win over the environment.
"""

from __future__ import annotations

import contextlib
import os
import threading
import time
from collections.abc import Iterator, Mapping
from contextlib import contextmanager
from pathlib import Path

_MESH_LOCK = threading.RLock()

#: Attempts and base back-off for a replace the OS refuses. Windows refuses
#: while another process holds the target open (an editor, a scanner).
REPLACE_ATTEMPTS = 8
REPLACE_BACKOFF_S = 0.01

_OPERATOR_URLS: dict[str, str] = {}


@contextmanager
def mesh_lock() -> Iterator[None]:
    with _MESH_LOCK:
        yield


def atomic_write(path: Path, text: str) -> None:
    """A reader never sees half a file, and a busy target is retried."""
    tmp = path.with_name(f"{path.name}.{os.getpid()}.{threading.get_ident()}.tmp")
    try:
        tmp.write_text(text, encoding="utf-8")
        for attempt in range(REPLACE_ATTEMPTS):
            try:
                os.replace(tmp, path)
                return
            except PermissionError:
                if attempt == REPLACE_ATTEMPTS - 1:
                    raise
                time.sleep(REPLACE_BACKOFF_S * (attempt + 1))
    finally:
        with contextlib.suppress(OSError):
            tmp.unlink(missing_ok=True)


def read_text(path: Path) -> str:
    """Read, retrying the Windows sharing error a concurrent replace can raise."""
    for attempt in range(REPLACE_ATTEMPTS):
        try:
            return path.read_text(encoding="utf-8")
        except PermissionError:
            if attempt == REPLACE_ATTEMPTS - 1:
                raise
            time.sleep(REPLACE_BACKOFF_S * (attempt + 1))
    raise AssertionError("unreachable")


def operator_url(kind: str) -> str | None:
    """The URL the running app was given for ``kind``, or None."""
    return _OPERATOR_URLS.get(kind)


@contextmanager
def operator_urls(urls: Mapping[str, str | None]) -> Iterator[None]:
    """Make ``urls`` the operator's defaults for the life of the app."""
    previous = dict(_OPERATOR_URLS)
    _OPERATOR_URLS.update({k: v.rstrip("/") for k, v in urls.items() if v})
    try:
        yield
    finally:
        _OPERATOR_URLS.clear()
        _OPERATOR_URLS.update(previous)
