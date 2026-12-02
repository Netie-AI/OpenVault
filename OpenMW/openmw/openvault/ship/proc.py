"""Run a ship subprocess with a timeout that can actually fire.

``subprocess.run(..., timeout=)`` kills only the direct child. With
``shell=True`` or a ``.cmd`` shim that child is ``cmd.exe`` or ``sh``, and the
real work (``node``, ``uv``, a dev server) is a grandchild. On Windows ``run``
then calls ``communicate()`` with no timeout, and the grandchild still holds
the pipes, so the call never returns and the project deploy lock is never
released. On POSIX the grandchild keeps running after the timeout.

``run_bounded`` starts the child in its own process group, kills the whole
tree on timeout, and never waits on the pipes without a bound.
"""

from __future__ import annotations

import os
import signal
import subprocess
import sys
import threading
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass
from pathlib import Path

import structlog

log = structlog.get_logger()

_IS_WINDOWS = sys.platform == "win32"
#: Output kept per run. A long npm log is megabytes; the useful part is the end.
_TAIL_BYTES = 256 * 1024
#: How long to wait for the pipes to drain after the process tree is gone.
_DRAIN_S = 10.0
_TASKKILL_TIMEOUT_S = 30.0


@dataclass
class BoundedResult:
    """What a bounded run produced. ``output`` is stdout and stderr, interleaved."""

    returncode: int | None
    output: str
    timed_out: bool = False

    @property
    def ok(self) -> bool:
        return not self.timed_out and self.returncode == 0


def _kill_tree(proc: subprocess.Popen[bytes]) -> None:
    if _IS_WINDOWS:
        try:
            subprocess.run(
                ["taskkill", "/T", "/F", "/PID", str(proc.pid)],
                check=False,
                timeout=_TASKKILL_TIMEOUT_S,
                capture_output=True,
            )
        except (OSError, subprocess.TimeoutExpired) as exc:
            log.warning("ship_proc_taskkill_failed", pid=proc.pid, error=str(exc))
        try:
            proc.kill()
        except OSError:
            pass
        return
    killpg = getattr(os, "killpg", None)
    sigkill = getattr(signal, "SIGKILL", signal.SIGTERM)
    try:
        if killpg is not None:
            killpg(proc.pid, sigkill)
        else:
            proc.kill()
    except OSError:
        pass


def run_bounded(
    cmd: str | Sequence[str],
    *,
    cwd: str | Path,
    timeout_s: float,
    env: Mapping[str, str] | None = None,
    shell: bool = False,
    on_output: Callable[[str], None] | None = None,
) -> BoundedResult:
    """Run ``cmd`` to completion or kill its whole process tree at ``timeout_s``.

    stdin is closed, so a prompt fails instead of blocking on the server's
    console. Output is decoded as UTF-8 with replacement, so a byte the
    console code page lacks cannot drop the log. ``on_output`` receives decoded
    chunks as they arrive. Raises ``OSError`` when the command cannot start.
    """
    proc = subprocess.Popen(
        cmd,
        shell=shell,
        cwd=str(cwd),
        env=dict(env) if env is not None else None,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        # Own process group, so the timeout can kill the tree and not only the shell.
        creationflags=getattr(subprocess, "CREATE_NEW_PROCESS_GROUP", 0) if _IS_WINDOWS else 0,
        start_new_session=not _IS_WINDOWS,
    )
    buf = bytearray()
    lock = threading.Lock()

    def _drain() -> None:
        stream = proc.stdout
        if stream is None:
            return
        fd = stream.fileno()
        while True:
            try:
                chunk = os.read(fd, 65536)
            except OSError:
                return
            if not chunk:
                return
            with lock:
                buf.extend(chunk)
                if len(buf) > _TAIL_BYTES:
                    del buf[: len(buf) - _TAIL_BYTES]
            if on_output is not None:
                try:
                    on_output(chunk.decode("utf-8", errors="replace"))
                except Exception as exc:  # a progress sink must never break the run
                    log.warning("ship_proc_output_sink_failed", error=str(exc))

    reader = threading.Thread(target=_drain, name="ship-proc-drain", daemon=True)
    reader.start()
    timed_out = False
    try:
        proc.wait(timeout=timeout_s)
    except subprocess.TimeoutExpired:
        timed_out = True
        _kill_tree(proc)
        try:
            proc.wait(timeout=_DRAIN_S)
        except subprocess.TimeoutExpired:
            log.warning("ship_proc_still_running_after_kill", pid=proc.pid)
    reader.join(timeout=_DRAIN_S)
    if reader.is_alive():
        # A process outside the tree still holds the pipe. Stop reading rather
        # than wait on it; the daemon reader ends when the pipe closes.
        log.warning("ship_proc_pipe_held_open", pid=proc.pid)
    with lock:
        text = bytes(buf).decode("utf-8", errors="replace")
    returncode = None if timed_out else proc.returncode
    return BoundedResult(returncode=returncode, output=text, timed_out=timed_out)


__all__ = ["BoundedResult", "run_bounded"]
