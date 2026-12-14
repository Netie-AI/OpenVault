"""Loopback OpenAI-compat shim over a local model CLI (OV-DEV-TEST-MODE).

The dev model route. OpenVault reaches it through the existing LOCAL-1 hop
(``vault/local_hop.py``), so the walk, ledger, limiter and audit are the
production ones::

    openmw cli-shim --backend claude-code --port 8091
    OPENVAULT_LOCAL_BASE_URL=http://127.0.0.1:8091/v1
    OPENVAULT_LOCAL_MODEL=claude-code

Backends:

* ``claude-code``: ``claude -p --output-format json``, prompt on stdin.
* ``cursor``: ``cursor-agent -p --output-format json <prompt>``.
* ``grok``: ``grok -p <prompt>``, plain-text output.

``OPENVAULT_CLI_SHIM_ARGV`` (a JSON list of strings) replaces a backend's argv
without a code change, for a CLI whose flags differ on a given machine.

Never the Claude API: every ``ANTHROPIC_*`` variable and the Bedrock/Vertex
switches are removed from the child environment. Claude Code then runs on its
own signed-in plan, not on a pay-per-token API key. Dev mode separately refuses
any OpenVault hop to the Anthropic API (``dev_mode.dev_hop_refusal``).

The shim binds loopback only. It does not install, sign in or update a CLI.
"""

from __future__ import annotations

import json
import os
import subprocess
import time
import uuid
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass, replace
from typing import Any, Final, Literal

import structlog
from fastapi import FastAPI
from fastapi.responses import JSONResponse
from pydantic import BaseModel, ConfigDict

log = structlog.get_logger()

CLI_SHIM_ARGV_ENV: Final = "OPENVAULT_CLI_SHIM_ARGV"
CLI_SHIM_TIMEOUT_ENV: Final = "OPENVAULT_CLI_SHIM_TIMEOUT_S"
DEFAULT_TIMEOUT_S: Final = 300.0
#: Removed from the child env so no CLI can bill the Anthropic API.
_STRIPPED_PREFIXES: Final = ("ANTHROPIC_",)
_STRIPPED_NAMES: Final = frozenset({"CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX"})

PromptVia = Literal["stdin", "arg"]
OutputKind = Literal["json", "text"]


@dataclass(frozen=True)
class CliBackend:
    """One CLI. ``model`` is the id the shim serves and lists on ``/v1/models``."""

    model: str
    argv: tuple[str, ...]
    prompt_via: PromptVia
    output: OutputKind


BACKENDS: Final[dict[str, CliBackend]] = {
    "claude-code": CliBackend(
        "claude-code", ("claude", "-p", "--output-format", "json"), "stdin", "json"
    ),
    "cursor": CliBackend(
        "cursor", ("cursor-agent", "-p", "--output-format", "json"), "arg", "json"
    ),
    "grok": CliBackend("grok", ("grok", "-p"), "arg", "text"),
}


class ShimError(Exception):
    """A CLI run that produced no answer. ``status`` is the HTTP status to return."""

    def __init__(self, status: int, error_type: str, message: str) -> None:
        super().__init__(message)
        self.status = status
        self.error_type = error_type


def resolve_backend(name: str) -> CliBackend:
    """Backend by name, with ``OPENVAULT_CLI_SHIM_ARGV`` applied when set."""
    try:
        backend = BACKENDS[name]
    except KeyError as exc:
        raise ValueError(f"unknown backend {name!r}; choose one of {sorted(BACKENDS)}") from exc
    raw = (os.environ.get(CLI_SHIM_ARGV_ENV) or "").strip()
    if not raw:
        return backend
    try:
        argv = json.loads(raw)
    except ValueError as exc:
        raise ValueError(f"{CLI_SHIM_ARGV_ENV} must be a JSON list of strings") from exc
    if not (isinstance(argv, list) and argv and all(isinstance(a, str) and a for a in argv)):
        raise ValueError(f"{CLI_SHIM_ARGV_ENV} must be a JSON list of strings")
    return replace(backend, argv=tuple(argv))


def configured_timeout_s() -> float:
    raw = (os.environ.get(CLI_SHIM_TIMEOUT_ENV) or "").strip()
    try:
        value = float(raw) if raw else DEFAULT_TIMEOUT_S
    except ValueError:
        return DEFAULT_TIMEOUT_S
    return value if value > 0 else DEFAULT_TIMEOUT_S


def child_env(base: Mapping[str, str]) -> dict[str, str]:
    """The parent env minus every Anthropic API switch."""
    return {
        k: v
        for k, v in base.items()
        if not k.startswith(_STRIPPED_PREFIXES) and k not in _STRIPPED_NAMES
    }


def _content_text(content: Any) -> str:
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        parts = [
            str(p.get("text", ""))
            for p in content
            if isinstance(p, dict) and p.get("type") == "text"
        ]
        return "\n".join(parts)
    return ""


def flatten_messages(messages: Sequence[Mapping[str, Any]]) -> str:
    """One prompt from a chat transcript: ``role: text`` blocks in order."""
    blocks: list[str] = []
    for message in messages:
        text = _content_text(message.get("content")).strip()
        if text:
            blocks.append(f"{message.get('role', 'user')}: {text}")
    return "\n\n".join(blocks)


Runner = Callable[..., "subprocess.CompletedProcess[str]"]


def run_backend(
    backend: CliBackend,
    prompt: str,
    *,
    timeout_s: float,
    runner: Runner = subprocess.run,
) -> tuple[str, dict[str, int] | None]:
    """Run the CLI once. Returns (answer text, usage or None). Raises ShimError."""
    argv = list(backend.argv)
    # Prompt on stdin, or as the last argument with stdin closed: a CLI that
    # probes a non-TTY stdin must not block on the shim server's own stdin.
    feed: dict[str, Any] = {"input": prompt}
    if backend.prompt_via == "arg":
        argv.append(prompt)
        feed = {"stdin": subprocess.DEVNULL}
    started = time.perf_counter()
    try:
        done = runner(
            argv,
            **feed,
            capture_output=True,
            text=True,
            check=True,
            timeout=timeout_s,
            env=child_env(os.environ),
        )
    except FileNotFoundError as exc:
        raise ShimError(503, "cli_shim_cli_missing", f"{argv[0]} is not installed") from exc
    except subprocess.TimeoutExpired as exc:
        raise ShimError(504, "cli_shim_timeout", f"{argv[0]} ran past {timeout_s:g}s") from exc
    except subprocess.CalledProcessError as exc:
        # stderr can echo the prompt; only its size is logged.
        log.warning(
            "cli_shim_exit_nonzero",
            cli=argv[0],
            code=exc.returncode,
            stderr_chars=len(exc.stderr or ""),
        )
        raise ShimError(502, "cli_shim_failed", f"{argv[0]} exited {exc.returncode}") from exc
    log.info(
        "cli_shim_ran",
        cli=argv[0],
        model=backend.model,
        ms=round((time.perf_counter() - started) * 1000.0, 1),
    )
    out = done.stdout or ""
    if backend.output == "text":
        return out.strip(), None
    return _parse_json_output(out, argv[0])


def _parse_json_output(out: str, cli: str) -> tuple[str, dict[str, int] | None]:
    try:
        body = json.loads(out)
    except ValueError as exc:
        raise ShimError(502, "cli_shim_bad_output", f"{cli} did not print JSON") from exc
    if not isinstance(body, dict):
        raise ShimError(502, "cli_shim_bad_output", f"{cli} printed a non-object")
    if body.get("is_error") is True:
        raise ShimError(502, "cli_shim_failed", f"{cli} reported an error result")
    result = body.get("result")
    if not isinstance(result, str):
        raise ShimError(502, "cli_shim_bad_output", f"{cli} JSON has no result text")
    usage = body.get("usage")
    tokens: dict[str, int] | None = None
    if isinstance(usage, dict):
        prompt = usage.get("input_tokens")
        completion = usage.get("output_tokens")
        if isinstance(prompt, int) and isinstance(completion, int):
            tokens = {
                "prompt_tokens": prompt,
                "completion_tokens": completion,
                "total_tokens": prompt + completion,
            }
    return result, tokens


class _ChatBody(BaseModel):
    model_config = ConfigDict(extra="allow")

    model: str | None = None
    messages: list[dict[str, Any]]
    stream: bool | None = None


def _error(status: int, error_type: str, message: str) -> JSONResponse:
    return JSONResponse(
        status_code=status, content={"error": {"message": message, "type": error_type}}
    )


def build_shim_app(
    backend: CliBackend,
    *,
    timeout_s: float | None = None,
    runner: Runner = subprocess.run,
) -> FastAPI:
    """The shim's HTTP surface: ``GET /v1/models`` and ``POST /v1/chat/completions``."""
    limit_s = timeout_s if timeout_s is not None else configured_timeout_s()
    app = FastAPI(title="OpenVault CLI shim", docs_url=None, redoc_url=None, openapi_url=None)

    @app.get("/v1/models")
    def models() -> dict[str, Any]:
        return {"object": "list", "data": [{"id": backend.model, "object": "model"}]}

    @app.post("/v1/chat/completions", response_model=None)
    def chat(body: _ChatBody) -> JSONResponse | dict[str, Any]:
        if body.stream:
            return _error(400, "cli_shim_stream_unsupported", "the CLI shim does not stream")
        requested = (body.model or backend.model).strip()
        if requested != backend.model:
            return _error(404, "model_not_found", f"model {requested!r} not found")
        prompt = flatten_messages(body.messages)
        if not prompt:
            return _error(400, "cli_shim_empty_prompt", "no text in messages")
        try:
            answer, usage = run_backend(backend, prompt, timeout_s=limit_s, runner=runner)
        except ShimError as exc:
            return _error(exc.status, exc.error_type, str(exc))
        payload: dict[str, Any] = {
            "id": f"chatcmpl-shim-{uuid.uuid4().hex[:16]}",
            "object": "chat.completion",
            "created": int(time.time()),
            "model": backend.model,
            "choices": [
                {
                    "index": 0,
                    "message": {"role": "assistant", "content": answer},
                    "finish_reason": "stop",
                }
            ],
        }
        # No usage from the CLI means none here. OpenVault then records the
        # call as estimated instead of trusting a number nobody measured.
        if usage is not None:
            payload["usage"] = usage
        return payload

    return app


__all__ = [
    "BACKENDS",
    "CLI_SHIM_ARGV_ENV",
    "CLI_SHIM_TIMEOUT_ENV",
    "CliBackend",
    "ShimError",
    "build_shim_app",
    "child_env",
    "configured_timeout_s",
    "flatten_messages",
    "resolve_backend",
    "run_backend",
]
