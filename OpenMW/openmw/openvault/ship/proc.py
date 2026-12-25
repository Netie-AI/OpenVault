"""One way for the ship code to run a local command with a timeout (ov#191).

``subprocess.run(..., timeout=)`` kills only the direct child. On Windows that
child is often ``cmd.exe`` (``shell=True``, ``wrangler.cmd``, ``npx.cmd``), and
CPython then calls ``communicate()`` with no timeout while the grandchild
(node) still holds the pipes: the call never returns, the project deploy lock
is never released and the grandchild keeps running. On POSIX the grandchild
survives the kill. ``text=True`` also decodes with the ANSI code page on
Windows, which loses UTF-8 build output.

:func:`run_tree` runs the command in its own process group with stdin closed,
decodes UTF-8 with replacement, and on timeout kills the whole tree
(``taskkill /T /F`` or ``killpg``) before it reads the pipes, with a bounded
grace wait, so it always returns.
"""

from __future__ import annotations

import os
import subprocess
import threading
from collections import deque
from collections.abc import Callable, Mapping, Sequence
from contextlib import suppress
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import structlog

log = structlog.get_logger()

#: After a tree kill, how long to wait for the pipes to close before giving up
#: on the output. Bounded so a process that escaped the kill cannot hold the
#: request, and with it the project deploy lock, forever.
KILL_GRACE_S = 10.0
#: Output kept in memory: whole lines from the end, up to this many characters.
OUTPUT_TAIL_CHARS = 32_000


@dataclass
class TreeResult:
    #: Exit code, or ``None`` when the command timed out and its tree was killed.
    code: int | None
    #: stdout and stderr interleaved, the last ``tail_chars`` in whole lines.
    output: str

    @property
    def timed_out(self) -> bool:
        return self.code is None


def kill_tree(proc: subprocess.Popen[str]) -> None:
    """Kill ``proc`` and everything it started. Never raises."""
    if os.name == "nt":
        # cmd.exe dies on proc.kill(), but its children keep the pipes open.
        try:
            subprocess.run(
                ["taskkill", "/T", "/F", "/PID", str(proc.pid)],
                check=False,
                capture_output=True,
                timeout=30.0,
            )
        except (OSError, subprocess.TimeoutExpired) as exc:
            log.warning("ship_taskkill_failed", error=str(exc))
    else:
        import signal

        # start_new_session made the child a group leader: pgid == pid.
        with suppress(ProcessLookupError, PermissionError):
            os.killpg(proc.pid, signal.SIGKILL)
    with suppress(OSError):
        proc.kill()


def run_tree(
    command: str | Sequence[str],
    *,
    timeout_s: float,
    cwd: str | Path | None = None,
    env: Mapping[str, str] | None = None,
    on_line: Callable[[str], None] | None = None,
    tail_chars: int = OUTPUT_TAIL_CHARS,
) -> TreeResult:
    """Run ``command`` (a shell string, or an argv list) as its own process tree.

    Output lines go to ``on_line`` as they arrive. Raises ``OSError`` when the
    program cannot be started. If the command exits but something it started
    still holds the pipe after ``KILL_GRACE_S``, that tree is killed too.
    """
    group: dict[str, Any] = (
        {"creationflags": getattr(subprocess, "CREATE_NEW_PROCESS_GROUP", 0)}
        if os.name == "nt"
        else {"start_new_session": True}
    )
    proc = subprocess.Popen(
        command if isinstance(command, str) else list(command),
        shell=isinstance(command, str),
        cwd=str(cwd) if cwd is not None else None,
        env=dict(env) if env is not None else None,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        encoding="utf-8",
        errors="replace",
        bufsize=1,
        **group,
    )
    tail: deque[str] = deque()
    size = 0

    def pump() -> None:
        nonlocal size
        stream = proc.stdout
        if stream is None:  # pragma: no cover - stdout=PIPE always sets it
            return
        for line in stream:
            tail.append(line)
            size += len(line)
            while size > tail_chars and len(tail) > 1:
                size -= len(tail.popleft())
            if on_line is not None:
                try:
                    on_line(line)
                except Exception as exc:  # a log sink must never stop the command
                    log.warning("ship_line_sink_failed", error=type(exc).__name__)

    reader = threading.Thread(target=pump, name="ship-proc-output", daemon=True)
    reader.start()
    code: int | None
    try:
        code = proc.wait(timeout=timeout_s)
    except subprocess.TimeoutExpired:
        kill_tree(proc)
        with suppress(subprocess.TimeoutExpired):
            proc.wait(timeout=KILL_GRACE_S)
        code = None
    reader.join(timeout=KILL_GRACE_S)
    if reader.is_alive():
        # The child is gone but a grandchild still holds the pipe.
        kill_tree(proc)
        reader.join(timeout=KILL_GRACE_S)
    return TreeResult(code=code, output="".join(list(tail)))
