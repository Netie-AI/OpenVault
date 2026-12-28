#!/usr/bin/env python3
"""Fail if a Dockerfile's final stage runs as root.

The last USER after the last FROM must exist and must not expand to root/0.
Build stages may still be root. Unknown USER expansion fails closed.
"""

from __future__ import annotations

import argparse
import re
import sys
from pathlib import Path

REPO = Path(__file__).resolve().parents[1]
DOCKERFILES = (REPO / "Dockerfile", REPO / "deploy" / "Dockerfile")
ROOT_USERS = frozenset({"root", "0", "0:0", "root:root", "0:root", "root:0"})
ARG_RE = re.compile(r"^ARG\s+([A-Za-z_][A-Za-z0-9_]*)(?:=(.*))?$")
USER_RE = re.compile(r"^USER\s+(.+)$")
FROM_RE = re.compile(r"^FROM\s+")
VAR_RE = re.compile(r"\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)")


def logical_lines(text: str) -> list[str]:
    """Join backslash continuations and drop comments / blank lines."""
    joined: list[str] = []
    buf = ""
    for raw in text.splitlines():
        line = raw.rstrip()
        if buf:
            line = buf + line.lstrip()
            buf = ""
        if line.endswith("\\"):
            buf = line[:-1]
            continue
        stripped = line.strip()
        if not stripped or stripped.startswith("#"):
            continue
        joined.append(stripped)
    if buf.strip() and not buf.strip().startswith("#"):
        joined.append(buf.strip())
    return joined


def expand_user(value: str, args: dict[str, str]) -> str | None:
    """Replace ${ARG}/$ARG. None when a referenced ARG has no default."""

    def repl(match: re.Match[str]) -> str:
        name = match.group(1) or match.group(2)
        if name not in args:
            raise KeyError(name)
        return args[name]

    try:
        return VAR_RE.sub(repl, value).strip().strip("'\"")
    except KeyError:
        return None


def final_stage_user(text: str) -> tuple[str | None, str | None]:
    """Return (raw USER, expanded USER) for the last stage. Missing USER is (None, None)."""
    args: dict[str, str] = {}
    last_from = -1
    lines = logical_lines(text)
    for index, line in enumerate(lines):
        if FROM_RE.match(line):
            last_from = index
            args = {}
    raw_user: str | None = None
    for line in lines[last_from + 1 :]:
        arg_match = ARG_RE.match(line)
        if arg_match is not None:
            name = arg_match.group(1)
            default = arg_match.group(2)
            if default is not None:
                args[name] = default.strip().strip("'\"")
            continue
        user_match = USER_RE.match(line)
        if user_match is not None:
            raw_user = user_match.group(1).strip()
    if raw_user is None:
        return None, None
    return raw_user, expand_user(raw_user, args)


def check_dockerfile(path: Path) -> str | None:
    """Return a failure reason, or None when the final stage is non-root."""
    raw, expanded = final_stage_user(path.read_text(encoding="utf-8"))
    rel = path.relative_to(REPO).as_posix()
    if raw is None:
        return f"{rel}: final stage has no USER (runs as root)"
    if expanded is None:
        return f"{rel}: USER {raw} does not expand to a known non-root identity"
    if expanded.lower() in ROOT_USERS or expanded in ROOT_USERS:
        return f"{rel}: final USER expands to {expanded}"
    return None


def self_test() -> None:
    raw, expanded = final_stage_user(
        "FROM python:3.12\nARG APP_UID=1200\nARG APP_GID=1200\nUSER ${APP_UID}:${APP_GID}\n"
    )
    assert raw == "${APP_UID}:${APP_GID}"
    assert expanded == "1200:1200"
    assert final_stage_user("FROM python:3.12\nRUN echo hi\n") == (None, None)
    assert final_stage_user("FROM python:3.12 AS build\nUSER 0\nFROM python:3.12\nUSER 1000\n") == (
        "1000",
        "1000",
    )
    raw_root, expanded_root = final_stage_user("FROM python:3.12\nUSER root\n")
    assert raw_root == "root"
    assert expanded_root == "root"


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Require a non-root USER in Dockerfiles")
    parser.add_argument("--self-test", action="store_true")
    args = parser.parse_args(argv)
    self_test()
    if args.self_test:
        print("ci_dockerfile_nonroot self-test passed")
        return 0

    failures = [reason for path in DOCKERFILES if (reason := check_dockerfile(path))]
    if failures:
        print("non-root Dockerfile check failed:")
        for reason in failures:
            print(reason)
        return 1
    for path in DOCKERFILES:
        print(f"{path.relative_to(REPO).as_posix()}: final USER is non-root")
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception as exc:
        print(f"non-root Dockerfile check failed: {exc}", file=sys.stderr)
        sys.exit(1)
