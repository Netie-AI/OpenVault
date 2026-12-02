"""Subprocess kill boundary tests."""

from __future__ import annotations

import os
import sys
import tempfile
import time
from contextlib import suppress

import pytest

from nvme_sentinel.subprocess_boundary import run_captured


@pytest.mark.skipif(sys.platform == "win32", reason="POSIX process-group kill test")
def test_run_captured_timeout_kills_grandchild() -> None:
    """Parent python that spawns a sleeper must not leave the grandchild alive."""
    with tempfile.NamedTemporaryFile(mode="w", delete=False) as marker:
        marker_path = marker.name

    child_script = (
        "import os, time; "
        f"open({marker_path!r}, 'w').write(str(os.getpid())); "
        "time.sleep(60)"
    )
    script = (
        "import subprocess, sys, time; "
        f"subprocess.Popen([sys.executable, '-u', '-c', {child_script!r}]); "
        "time.sleep(60)"
    )
    try:
        with pytest.raises(__import__("subprocess").TimeoutExpired):
            run_captured([sys.executable, "-u", "-c", script], timeout=0.3, check=False)
        time.sleep(0.15)
        with open(marker_path, encoding="utf-8") as fh:
            pid = int(fh.read().strip())
        with pytest.raises(ProcessLookupError):
            os.kill(pid, 0)
    finally:
        with suppress(OSError):
            os.remove(marker_path)