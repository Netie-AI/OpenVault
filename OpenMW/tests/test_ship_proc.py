"""ov#191 part 2, item 4: every ship subprocess timeout kills the whole tree.

The commands are small Python scripts standing in for wrangler, npx and the
shell. Nothing is uploaded and no real CLI runs.
"""

from __future__ import annotations

import contextlib
import os
import re
import signal
import sys
import time
from pathlib import Path

import pytest

from openmw.openvault.ship import proc as proc_mod
from openmw.openvault.ship.proc import run_tree

SHIP_DIR = Path(__file__).resolve().parents[1] / "openmw" / "openvault" / "ship"


def _pid_alive(pid: int) -> bool:
    """True while ``pid`` is a running process. A zombie counts as dead."""
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    status = Path(f"/proc/{pid}/status")
    if status.is_file():
        for line in status.read_text(encoding="utf-8").splitlines():
            if line.startswith("State:"):
                return "Z" not in line.split(":", 1)[1]
    return True


def _wait_dead(pid: int, seconds: float = 5.0) -> bool:
    deadline = time.monotonic() + seconds
    while _pid_alive(pid) and time.monotonic() < deadline:
        time.sleep(0.1)
    return not _pid_alive(pid)


def _hanging_cli(tmp_path: Path, pid_file: Path) -> Path:
    """An executable that starts a long-lived grandchild holding its stdout, then hangs."""
    script = tmp_path / "bin" / "wrangler"
    script.parent.mkdir()
    script.write_text(
        f"#!{sys.executable}\n"
        "import pathlib, subprocess, sys, time\n"
        "child = subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(120)'])\n"
        f"pathlib.Path({str(pid_file)!r}).write_text(str(child.pid))\n"
        "print('Uploading...', flush=True)\n"
        "time.sleep(120)\n",
        encoding="utf-8",
    )
    script.chmod(0o755)
    return script


def _kill_leftover(pid_file: Path) -> None:
    if pid_file.is_file():
        with contextlib.suppress(ProcessLookupError, ValueError):
            os.kill(int(pid_file.read_text(encoding="utf-8")), signal.SIGKILL)


@pytest.mark.skipif(sys.platform == "win32", reason="POSIX fake CLI; Windows uses taskkill")
def test_wrangler_timeout_kills_the_grandchild_and_returns(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """ship-windows-timeout-cannot-fire: wrangler's timeout killed only the wrapper."""
    from openmw.openvault.ship.hosts import cloudflare_pages as cf
    from openmw.openvault.ship.hosts.base import Preflight

    pid_file = tmp_path / "grandchild.pid"
    fake = _hanging_cli(tmp_path, pid_file)
    artifact = tmp_path / "dist"
    artifact.mkdir()
    (artifact / "index.html").write_text("hi", encoding="utf-8")
    monkeypatch.setattr(cf.shutil, "which", lambda name: str(fake) if "wrangler" in name else None)
    monkeypatch.setattr(cf, "_DEPLOY_TIMEOUT_S", 2.0)
    adapter = cf.CloudflarePagesAdapter(api_token="tok-not-real", account_id="acct")
    monkeypatch.setattr(adapter, "preflight", lambda: Preflight(ready=True))
    monkeypatch.setattr(adapter, "ensure_project", lambda p, **kw: (True, "app"))

    try:
        began = time.monotonic()
        result = adapter.deploy(artifact, project="app")
        elapsed = time.monotonic() - began

        assert result.ok is False
        assert "timed out" in result.detail
        assert "Uploading..." in result.log, "output before the timeout is kept"
        assert elapsed < 20, f"deploy took {elapsed:.1f}s after a 2 s timeout"
        assert pid_file.is_file(), "the grandchild never started"
        grandchild = int(pid_file.read_text(encoding="utf-8"))
        assert _wait_dead(grandchild), "wrangler's grandchild outlived the timeout"
    finally:
        _kill_leftover(pid_file)


def test_no_ship_module_calls_subprocess_run_with_a_timeout_directly() -> None:
    """Every ship subprocess with a timeout goes through proc.run_tree.

    Allowed: proc.py itself (taskkill) and the SSH transport, which feeds
    stdin bytes to ssh directly (no shell or .cmd wrapper, so no grandchild).
    """
    allowed = {"proc.py", "vps_ssh.py"}
    offenders: list[str] = []
    for path in sorted(SHIP_DIR.rglob("*.py")):
        if path.name in allowed:
            continue
        text = path.read_text(encoding="utf-8")
        for match in re.finditer(r"subprocess\.(run|check_output|call)\(", text):
            window = text[match.start() : match.start() + 400]
            if "timeout" in window:
                line = text.count("\n", 0, match.start()) + 1
                offenders.append(f"{path.relative_to(SHIP_DIR)}:{line}")
    assert offenders == [], offenders


def test_run_tree_decodes_utf8_whatever_the_locale(tmp_path: Path) -> None:
    """text=True used the ANSI code page on Windows; Next.js prints '●' (E2 97 8F)."""
    out = run_tree(
        [sys.executable, "-c", "import sys; sys.stdout.buffer.write('● built ✓\\n'.encode())"],
        timeout_s=20,
    )
    assert out.code == 0
    assert "● built ✓" in out.output
    bad = run_tree(
        [sys.executable, "-c", "import sys; sys.stdout.buffer.write(b'\\xff\\xfe ok\\n')"],
        timeout_s=20,
    )
    assert bad.code == 0 and "ok" in bad.output, "undecodable bytes are replaced, not fatal"


def test_run_tree_passes_utf8_and_closed_stdin(monkeypatch: pytest.MonkeyPatch) -> None:
    seen: dict[str, object] = {}
    real = proc_mod.subprocess.Popen

    def spy(*args: object, **kwargs: object) -> object:
        seen.update(kwargs)
        return real(*args, **kwargs)  # type: ignore[call-overload]

    monkeypatch.setattr(proc_mod.subprocess, "Popen", spy)
    run_tree([sys.executable, "-c", "print('x')"], timeout_s=20)
    assert seen["encoding"] == "utf-8"
    assert seen["errors"] == "replace"
    assert seen["stdin"] == proc_mod.subprocess.DEVNULL
    assert seen["shell"] is False
    if os.name == "nt":  # pragma: no cover - CI is Linux
        assert seen["creationflags"]
    else:
        assert seen["start_new_session"] is True


def test_run_tree_shell_string_and_exit_code(tmp_path: Path) -> None:
    out = run_tree("echo one && exit 3", timeout_s=20, cwd=tmp_path)
    assert out.code == 3
    assert "one" in out.output
    assert not out.timed_out


@pytest.mark.skipif(sys.platform == "win32", reason="POSIX pid probe")
def test_run_tree_timeout_is_none_and_the_tree_is_dead(tmp_path: Path) -> None:
    pid_file = tmp_path / "grandchild.pid"
    fake = _hanging_cli(tmp_path, pid_file)
    try:
        began = time.monotonic()
        out = run_tree([str(fake)], timeout_s=1.5)
        assert out.timed_out
        assert time.monotonic() - began < 20
        assert _wait_dead(int(pid_file.read_text(encoding="utf-8")))
    finally:
        _kill_leftover(pid_file)
