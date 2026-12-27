"""Self-tests for the lockfile OSV, gitleaks-adjacent, and Dockerfile gates."""

from __future__ import annotations

import subprocess
import sys
from pathlib import Path

REPO = Path(__file__).resolve().parents[2]


def _self_test(script: str) -> None:
    proc = subprocess.run(
        [sys.executable, str(REPO / "scripts" / script), "--self-test"],
        cwd=REPO,
        check=False,
        timeout=30,
        text=True,
        capture_output=True,
    )
    assert proc.returncode == 0, proc.stdout + proc.stderr
    assert "self-test passed" in proc.stdout


def test_ci_audit_self_test() -> None:
    _self_test("ci_audit.py")


def test_osv_lockfiles_self_test() -> None:
    _self_test("ci_osv_lockfiles.py")


def test_dockerfile_nonroot_self_test() -> None:
    _self_test("ci_dockerfile_nonroot.py")


def test_dockerfiles_final_user_is_non_root() -> None:
    proc = subprocess.run(
        [sys.executable, str(REPO / "scripts" / "ci_dockerfile_nonroot.py")],
        cwd=REPO,
        check=False,
        timeout=30,
        text=True,
        capture_output=True,
    )
    assert proc.returncode == 0, proc.stdout + proc.stderr
