"""Subprocess runs with a kill boundary for timeouts (process group / tree)."""

from __future__ import annotations

import os
import signal
import subprocess
import sys
from collections.abc import Sequence
from contextlib import suppress

import structlog

log = structlog.get_logger()

_DEFAULT_TASKKILL_TIMEOUT_S = 10.0


def kill_process_tree(pid: int) -> None:
    """Terminate pid and its descendants (Windows taskkill /T; POSIX process group)."""
    if pid <= 0:
        return
    if sys.platform == "win32":
        subprocess.run(
            ["taskkill", "/PID", str(pid), "/T", "/F"],
            capture_output=True,
            timeout=_DEFAULT_TASKKILL_TIMEOUT_S,
            check=False,
        )
        return
    try:
        os.killpg(os.getpgid(pid), signal.SIGKILL)
    except (ProcessLookupError, PermissionError, OSError):
        with suppress(ProcessLookupError, PermissionError, OSError):
            os.kill(pid, signal.SIGKILL)


def run_captured(
    argv: Sequence[str],
    *,
    timeout: float,
    check: bool = False,
    text: bool = False,
) -> subprocess.CompletedProcess[str] | subprocess.CompletedProcess[bytes]:
    """Run argv with timeout; on expiry kill the started process group or tree."""
    if sys.platform == "win32":
        proc = subprocess.Popen(
            list(argv),
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            creationflags=subprocess.CREATE_NEW_PROCESS_GROUP,
        )
    else:
        proc = subprocess.Popen(
            list(argv),
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            start_new_session=True,
        )
    timed_out = False
    try:
        stdout_b, stderr_b = proc.communicate(timeout=timeout)
    except subprocess.TimeoutExpired:
        timed_out = True
        if proc.pid is not None:
            kill_process_tree(proc.pid)
        with suppress(OSError):
            proc.kill()
        stdout_b, stderr_b = b"", b""
        with suppress(subprocess.TimeoutExpired, OSError):
            reaped = proc.communicate(timeout=1.0)
            stdout_b, stderr_b = reaped

    returncode = proc.returncode if proc.returncode is not None else (-1 if timed_out else 0)
    if timed_out:
        log.debug("subprocess_timeout", argv=list(argv), timeout=timeout)
        raise subprocess.TimeoutExpired(
            cmd=list(argv),
            timeout=timeout,
            output=stdout_b,
            stderr=stderr_b,
        )

    if text:
        stdout_s = stdout_b.decode(errors="replace")
        stderr_s = stderr_b.decode(errors="replace")
        result: subprocess.CompletedProcess[str] | subprocess.CompletedProcess[bytes] = (
            subprocess.CompletedProcess(list(argv), returncode, stdout_s, stderr_s)
        )
    else:
        result = subprocess.CompletedProcess(list(argv), returncode, stdout_b, stderr_b)

    if check and returncode != 0:
        if text:
            assert isinstance(result.stdout, str)
            assert isinstance(result.stderr, str)
            raise subprocess.CalledProcessError(
                returncode,
                list(argv),
                result.stdout,
                result.stderr,
            )
        raise subprocess.CalledProcessError(returncode, list(argv), stdout_b, stderr_b)
    return result
