"""CI image jobs: PR smoke has no packages: write. Publish is main-only."""

from __future__ import annotations

from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
WORKFLOW = ROOT / ".github" / "workflows" / "ci.yml"

_EXISTING_JOBS = (
    "lint",
    "test-nvme-sentinel",
    "test-profiler",
    "test-shell",
    "test-openmw",
    "test-web",
    "audit",
)


def _job(workflow: str, name: str) -> str:
    lines = workflow.splitlines()
    start = next(i for i, line in enumerate(lines) if line == f"  {name}:")
    end = len(lines)
    for j in range(start + 1, len(lines)):
        line = lines[j]
        if (
            line.startswith("  ")
            and not line.startswith("   ")
            and line.endswith(":")
            and not line.startswith("  #")
        ):
            end = j
            break
    return "\n".join(lines[start:end])


def _jobs(workflow: str) -> dict[str, str]:
    marker = "\njobs:\n"
    start = workflow.index(marker) + len(marker)
    names: list[str] = []
    for line in workflow[start:].splitlines():
        if (
            line.startswith("  ")
            and not line.startswith("   ")
            and line.endswith(":")
            and not line.startswith("  #")
        ):
            names.append(line.strip().rstrip(":"))
    return {name: _job(workflow, name) for name in names}


def test_image_smoke_is_contents_read_only() -> None:
    workflow = WORKFLOW.read_text(encoding="utf-8")
    smoke = _job(workflow, "image-smoke")
    for name in _EXISTING_JOBS:
        assert f"- {name}" in smoke, name
    assert "contents: read" in smoke
    assert "packages: write" not in smoke
    assert "docker push" not in smoke
    assert "docker login" not in smoke
    assert "ghcr.io/netie-ai/openvault" in smoke
    assert "deploy/ci-smoke.sh" in smoke
    assert "persist-credentials: false" in smoke


def test_publish_image_is_main_push_only() -> None:
    workflow = WORKFLOW.read_text(encoding="utf-8")
    publish = _job(workflow, "publish-image")
    for name in _EXISTING_JOBS:
        assert f"- {name}" in publish, name
    assert "- image-smoke" in publish
    assert "    if: github.event_name == 'push' && github.ref == 'refs/heads/main'" in publish
    assert "contents: read" in publish
    assert "packages: write" in publish
    assert "docker push" in publish
    assert "ghcr.io/netie-ai/openvault:main" in publish


def test_pr_jobs_do_not_hold_packages_write() -> None:
    workflow = WORKFLOW.read_text(encoding="utf-8")
    job_if = "    if: github.event_name == 'push' && github.ref == 'refs/heads/main'"
    for name, body in _jobs(workflow).items():
        if "packages: write" not in body:
            continue
        assert name == "publish-image", name
        assert job_if in body
