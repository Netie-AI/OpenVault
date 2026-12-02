"""Probe subprocess timeout must kill the started sleeper (no zombies)."""

from __future__ import annotations

import os
import sys
import tempfile
import time
from contextlib import suppress

import pytest

from nvme_profiler.probe import _run_cmd


@pytest.mark.skipif(sys.platform == "win32", reason="POSIX process-group kill test")
def test_run_cmd_timeout_kills_sleeper() -> None:
    """Sleeper past the probe budget must not survive _run_cmd returning."""
    with tempfile.NamedTemporaryFile(mode="w", delete=False) as marker:
        marker_path = marker.name

    script = (
        "import os, time; "
        f"open({marker_path!r}, 'w').write(str(os.getpid())); "
        "time.sleep(60)"
    )
    try:
        code, _ = _run_cmd([sys.executable, "-u", "-c", script], timeout=0.2)
        assert code == -1
        time.sleep(0.15)
        with open(marker_path, encoding="utf-8") as fh:
            pid = int(fh.read().strip())
        with pytest.raises(ProcessLookupError):
            os.kill(pid, 0)
    finally:
        with suppress(OSError):
            os.remove(marker_path)