#!/usr/bin/env python3
"""Fail the build on high or critical OSV findings in uv.lock files.

Runs osv-scanner on the three lockfiles. Moderate and low findings are
printed and do not fail. A finding whose severity cannot be read fails closed.
"""

from __future__ import annotations

import argparse
import json
import shutil
import subprocess
import sys
from collections.abc import Callable
from pathlib import Path

REPO = Path(__file__).resolve().parents[1]
_SCRIPTS = str(REPO / "scripts")
if _SCRIPTS not in sys.path:
    sys.path.insert(0, _SCRIPTS)

from ci_audit import (
    BLOCKING,
    Finding,
    fetch_osv,
    lookup_severity,
    partition,
    severity_from_osv,
)

LOCKFILES = (
    REPO / "uv.lock",
    REPO / "Profiler" / "uv.lock",
    REPO / "OpenMW" / "uv.lock",
)


def _run_osv_scanner(lockfiles: tuple[Path, ...]) -> dict[str, object]:
    binary = shutil.which("osv-scanner")
    if binary is None:
        raise RuntimeError("osv-scanner is not on PATH")
    cmd = [binary, "scan"]
    for path in lockfiles:
        cmd.extend(["--lockfile", str(path)])
    cmd.extend(["--format", "json"])
    proc = subprocess.run(
        cmd,
        cwd=REPO,
        check=False,
        timeout=180,
        text=True,
        capture_output=True,
    )
    # 0 = clean, 1 = vulnerabilities found. Anything else is a scanner error.
    if proc.returncode not in {0, 1}:
        raise RuntimeError(f"osv-scanner failed ({proc.returncode}): {proc.stderr.strip()[:400]}")
    stdout = proc.stdout.strip()
    if not stdout:
        if proc.returncode == 0:
            return {"results": []}
        raise RuntimeError(f"osv-scanner produced no JSON: {proc.stderr.strip()[:400]}")
    start = stdout.find("{")
    if start < 0:
        raise RuntimeError("osv-scanner did not return JSON")
    data = json.loads(stdout[start:])
    if not isinstance(data, dict):
        raise RuntimeError("osv-scanner JSON was not an object")
    return data


def _max_severity_label(raw: object) -> str | None:
    text = str(raw or "").strip()
    if not text:
        return None
    lowered = text.lower()
    if lowered in {"critical", "high", "moderate", "medium", "low"}:
        return "moderate" if lowered == "medium" else lowered
    try:
        number = float(text)
    except ValueError:
        return None
    if number >= 9.0:
        return "critical"
    if number >= 7.0:
        return "high"
    if number >= 4.0:
        return "moderate"
    return "low"


def findings_from_osv(
    payload: dict[str, object],
    fetch: Callable[[str], dict[str, object] | None] | None = None,
) -> list[Finding]:
    """Flatten osv-scanner JSON into Finding rows."""
    results = payload.get("results")
    if not isinstance(results, list):
        return []
    findings: list[Finding] = []
    for result in results:
        if not isinstance(result, dict):
            continue
        source_obj = result.get("source")
        source = "lockfile"
        if isinstance(source_obj, dict):
            source = str(source_obj.get("path") or source)
        packages = result.get("packages")
        if not isinstance(packages, list):
            continue
        for package in packages:
            if not isinstance(package, dict):
                continue
            meta = package.get("package")
            name = ""
            version = ""
            if isinstance(meta, dict):
                name = str(meta.get("name") or "")
                version = str(meta.get("version") or "")
            group_label: str | None = None
            for group in package.get("groups") or []:
                if not isinstance(group, dict):
                    continue
                group_label = _max_severity_label(group.get("max_severity")) or group_label
            vulns = package.get("vulnerabilities")
            if not isinstance(vulns, list) or not vulns:
                continue
            for vuln in vulns:
                if not isinstance(vuln, dict):
                    continue
                ident = str(vuln.get("id") or "")
                aliases = vuln.get("aliases") or []
                ids = [ident]
                if isinstance(aliases, list):
                    ids.extend(str(alias) for alias in aliases if alias)
                ids = [item for item in ids if item]
                summary = str(vuln.get("summary") or ident)
                label = severity_from_osv(vuln) or group_label
                if label is None and fetch is not None:
                    label = lookup_severity(tuple(ids), fetch)
                if label is None:
                    label = "unknown"
                findings.append(
                    Finding(
                        source=source,
                        package=name,
                        version=version,
                        severity=label,
                        ids=tuple(ids),
                        summary=" ".join(summary.split())[:160],
                    )
                )
    return findings


def self_test() -> None:
    high = {
        "results": [
            {
                "source": {"path": "uv.lock"},
                "packages": [
                    {
                        "package": {"name": "pillow", "version": "12.3.0"},
                        "groups": [{"max_severity": "9.8"}],
                        "vulnerabilities": [
                            {
                                "id": "GHSA-aaaa-bbbb-cccc",
                                "summary": "heap overflow",
                                "database_specific": {"severity": "CRITICAL"},
                            }
                        ],
                    }
                ],
            }
        ]
    }
    parsed = findings_from_osv(high)
    assert parsed[0].package == "pillow"
    assert parsed[0].severity == "critical"
    blocked, skipped = partition(parsed, {})
    assert [item.package for item in blocked] == ["pillow"]
    assert skipped == []

    moderate = findings_from_osv(
        {
            "results": [
                {
                    "source": {"path": "uv.lock"},
                    "packages": [
                        {
                            "package": {"name": "pillow", "version": "13.0.0"},
                            "groups": [{"max_severity": "5.3"}],
                            "vulnerabilities": [
                                {
                                    "id": "GHSA-rr9w-vmjp-9cg9",
                                    "summary": "ImageMath",
                                    "database_specific": {"severity": "MODERATE"},
                                }
                            ],
                        }
                    ],
                }
            ]
        }
    )
    blocked_mod, _skipped = partition(moderate, {})
    assert blocked_mod == []
    assert moderate[0].severity == "moderate"

    unknown = findings_from_osv(
        {
            "results": [
                {
                    "packages": [
                        {
                            "package": {"name": "virtualenv", "version": "21.2.4"},
                            "vulnerabilities": [{"id": "GHSA-xxxx-yyyy-zzzz", "summary": "x"}],
                        }
                    ]
                }
            ]
        }
    )
    blocked_unknown, _ = partition(unknown, {})
    assert blocked_unknown[0].severity == "unknown"
    assert unknown[0].severity in BLOCKING


def _format_finding(finding: Finding) -> str:
    ident = finding.ids[0] if finding.ids else "no-id"
    return (
        f"{finding.source} {finding.severity} {finding.package} {finding.version} "
        f"{ident} {finding.summary}"
    )


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Fail on high or critical OSV lockfile findings")
    parser.add_argument("--self-test", action="store_true")
    args = parser.parse_args(argv)
    self_test()
    if args.self_test:
        print("ci_osv_lockfiles self-test passed")
        return 0

    missing = [path for path in LOCKFILES if not path.is_file()]
    if missing:
        names = ", ".join(path.relative_to(REPO).as_posix() for path in missing)
        raise RuntimeError(f"lockfile missing: {names}")

    payload = _run_osv_scanner(LOCKFILES)
    findings = findings_from_osv(payload, fetch=fetch_osv)
    blocked, _skipped = partition(findings, {})
    moderate = [item for item in findings if item.severity not in BLOCKING]
    print(f"osv-scanner findings={len(findings)} blocking={len(blocked)} other={len(moderate)}")
    for finding in moderate:
        print(f"noted {_format_finding(finding)}")
    if blocked:
        print(f"{len(blocked)} high or critical advisory(s) in lockfiles:")
        for finding in blocked:
            print(_format_finding(finding))
        return 1
    print("osv lockfile gate passed")
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception as exc:
        print(f"osv lockfile gate failed: {exc}", file=sys.stderr)
        sys.exit(1)
