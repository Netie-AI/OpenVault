"""Rotating file log for the custody API.

Default path is ``<OPENVAULT_HOME>/ov-api.log``. Size and backup count are
capped so one file cannot grow without bound. The handler never writes the
admin token, an ``ov_`` key, or a provider secret: callers still must not pass
those fields to structlog.
"""

from __future__ import annotations

import contextlib
import logging
import os
import sys
from logging.handlers import RotatingFileHandler
from pathlib import Path
from typing import Any

import structlog

from openmw.openvault.paths import ensure_home

LOG_FILENAME = "ov-api.log"
LOG_PATH_ENV = "OPENVAULT_LOG_PATH"
LOG_MAX_BYTES_ENV = "OPENVAULT_LOG_MAX_BYTES"
LOG_BACKUP_COUNT_ENV = "OPENVAULT_LOG_BACKUP_COUNT"
DEFAULT_MAX_BYTES = 10 * 1024 * 1024
DEFAULT_BACKUP_COUNT = 5
_MIN_BYTES = 4096
_MAX_BYTES = 64 * 1024 * 1024
_MAX_BACKUPS = 20


class ModeRotatingFileHandler(RotatingFileHandler):
    """RotatingFileHandler that keeps the live file mode 0600 after each open."""

    def _open(self) -> Any:
        stream = super()._open()
        with contextlib.suppress(OSError):
            Path(self.baseFilename).chmod(0o600)
        return stream


def default_log_path() -> Path:
    override = (os.environ.get(LOG_PATH_ENV) or "").strip()
    if override:
        return Path(override).expanduser()
    return ensure_home() / LOG_FILENAME


def log_max_bytes() -> int:
    raw = (os.environ.get(LOG_MAX_BYTES_ENV) or "").strip()
    if not raw:
        return DEFAULT_MAX_BYTES
    try:
        value = int(raw, 10)
    except ValueError:
        return DEFAULT_MAX_BYTES
    return max(_MIN_BYTES, min(value, _MAX_BYTES))


def log_backup_count() -> int:
    raw = (os.environ.get(LOG_BACKUP_COUNT_ENV) or "").strip()
    if not raw:
        return DEFAULT_BACKUP_COUNT
    try:
        value = int(raw, 10)
    except ValueError:
        return DEFAULT_BACKUP_COUNT
    return max(1, min(value, _MAX_BACKUPS))


def make_rotating_handler(
    path: Path | None = None,
    *,
    max_bytes: int | None = None,
    backup_count: int | None = None,
) -> ModeRotatingFileHandler:
    """Build the rotating handler. The parent directory is created mode 0700."""
    target = path if path is not None else default_log_path()
    target.parent.mkdir(parents=True, exist_ok=True)
    with contextlib.suppress(OSError):
        target.parent.chmod(0o700)
    handler = ModeRotatingFileHandler(
        filename=str(target),
        maxBytes=max_bytes if max_bytes is not None else log_max_bytes(),
        backupCount=backup_count if backup_count is not None else log_backup_count(),
        encoding="utf-8",
        delay=True,
    )
    handler.setLevel(logging.INFO)
    handler.setFormatter(logging.Formatter("%(message)s"))
    return handler


def _already_attached(root: logging.Logger, path: Path) -> bool:
    wanted = str(path.resolve()) if path.exists() else str(path)
    for handler in root.handlers:
        base = getattr(handler, "baseFilename", None)
        if not isinstance(base, str):
            continue
        if Path(base).as_posix() == Path(wanted).as_posix():
            return True
    return False


def configure_api_logging(*, log_path: Path | None = None) -> ModeRotatingFileHandler | None:
    """Send structlog through stdlib into a rotating file plus stderr.

    Safe to call more than once for the same path: a second call does not
    stack another file handler. Secrets are still the caller's problem.
    """
    target = log_path if log_path is not None else default_log_path()
    try:
        handler = make_rotating_handler(target)
    except OSError:
        logging.getLogger("openvault.ops").warning("openvault_log_file_unavailable")
        return None
    root = logging.getLogger()
    if root.level == logging.NOTSET or root.level > logging.INFO:
        root.setLevel(logging.INFO)
    if not _already_attached(root, Path(handler.baseFilename)):
        root.addHandler(handler)
    has_stderr = any(
        isinstance(item, logging.StreamHandler) and item.stream is sys.stderr
        for item in root.handlers
    )
    if not has_stderr:
        stderr = logging.StreamHandler(sys.stderr)
        stderr.setLevel(logging.INFO)
        stderr.setFormatter(logging.Formatter("%(message)s"))
        root.addHandler(stderr)
    structlog.configure(
        processors=[
            structlog.contextvars.merge_contextvars,
            structlog.processors.TimeStamper(fmt="%Y-%m-%d %H:%M:%S"),
            structlog.processors.add_log_level,
            structlog.processors.StackInfoRenderer(),
            structlog.processors.format_exc_info,
            structlog.processors.JSONRenderer(),
        ],
        wrapper_class=structlog.make_filtering_bound_logger(logging.INFO),
        logger_factory=structlog.stdlib.LoggerFactory(),
        cache_logger_on_first_use=False,
    )
    return handler


__all__ = [
    "DEFAULT_BACKUP_COUNT",
    "DEFAULT_MAX_BYTES",
    "LOG_BACKUP_COUNT_ENV",
    "LOG_FILENAME",
    "LOG_MAX_BYTES_ENV",
    "LOG_PATH_ENV",
    "ModeRotatingFileHandler",
    "configure_api_logging",
    "default_log_path",
    "log_backup_count",
    "log_max_bytes",
    "make_rotating_handler",
]
