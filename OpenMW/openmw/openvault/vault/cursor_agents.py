"""Cursor Agents adapter for the OpenAI-shaped chat proxy.

Pure translate plus one async ``call``. The proxy imports this only for an
explicit ``route_policy.json`` hop, and only when ``OV_CURSOR_PROVIDER`` is
the digit ``1`` and a vault key whose provider is ``cursor`` exists. Off, a
policy that names the hop is skipped and the walk is the previous one. This
module translates; it does not decide whether to run.

Cursor is not a chat-completions API. Every call is an agent run. The primary
path is the local Python SDK (agent loop on this box, inference on Cursor)
with ``tools=[]`` so the model can only reply with text. Cloud Agents REST is
a fallback behind ``OV_CURSOR_REST=1``.

Secrets: ``call`` takes a ``KeyHandle``, reveals the key only while building
the request, and never logs, returns or formats it. Error text from upstream
goes through ``provider_error_text``.
"""

from __future__ import annotations

import asyncio
import base64
import json
import os
import re
import shutil
import tempfile
import time
from collections.abc import Awaitable, Callable, Mapping, Sequence
from dataclasses import dataclass, field
from typing import Any, Protocol

import httpx
import structlog

from openmw.openvault.vault.parks import provider_error_text

log = structlog.get_logger()

CURSOR_API = "https://api.cursor.com"
CURSOR_MODELS_URL = f"{CURSOR_API}/v1/models"
CURSOR_AGENTS_URL = f"{CURSOR_API}/v1/agents"

PROVIDER_FLAG = "OV_CURSOR_PROVIDER"
REST_FLAG = "OV_CURSOR_REST"

CHAT_MODELS: tuple[str, ...] = (
    "composer-2.5",
    "claude-sonnet-5-5",
    "claude-opus-5-5",
    "grok-4.6",
    "grok-4.7",
)

DISALLOWED_TOOLS: tuple[str, ...] = ("task", "mcp", "shell")
MODELS_TTL_S = 3600.0
DEFAULT_MAX_TOKENS = 4096

KeyHandle = Callable[[], str]
"""Returns the key on demand. Pass a closure over the vault decrypt, not the key."""

_JSON_OBJECT_INSTRUCTION = (
    "Respond with a single valid JSON object and nothing else. "
    "No prose before or after it and no markdown code fences."
)
_JSON_SCHEMA_INSTRUCTION = (
    "Respond with a single valid JSON value that conforms to this JSON Schema, "
    "and nothing else. No prose before or after it and no markdown code fences.\n"
    "JSON Schema:\n{schema}"
)
_FENCE = re.compile(r"^\s*```[A-Za-z0-9_-]*\s*\n(?P<body>.*?)\n?```\s*$", re.DOTALL)

#: Documented 2026-12-02 from GET /v1/models. Used until a live fetch lands,
#: and as the seed a test can overwrite. Never a silent default for a value
#: the listed model does not accept.
PINNED_MODELS: dict[str, dict[str, tuple[str, ...]]] = {
    "composer-2.5": {"fast": ("false", "true")},
    "claude-sonnet-5-5": {
        "reasoning_effort": ("low", "medium", "high", "xhigh", "max"),
    },
    "claude-opus-5-5": {
        "effort": ("low", "medium", "high", "xhigh", "max"),
        "fast": ("false", "true"),
    },
    "grok-4.6": {
        "effort": ("low", "medium", "high", "xhigh"),
        "fast": ("false", "true"),
    },
    "grok-4.7": {"reasoning_effort": ("low", "medium", "high", "xhigh")},
}

_EFFORT_PARAM_IDS: tuple[str, ...] = ("effort", "reasoning_effort")


class UnsupportedRequestError(ValueError):
    """The OpenAI body uses something this adapter will not translate."""


class CursorParamError(ValueError):
    """A route step named a model or param the catalog does not list."""

    def __init__(self, param: str, message: str) -> None:
        super().__init__(message)
        self.param = param


class CursorHttpError(Exception):
    """Upstream HTTP failure. ``call`` maps this; it is not raised to the proxy."""

    def __init__(self, status: int, text: str, headers: Mapping[str, str] | None = None) -> None:
        super().__init__(text)
        self.status = status
        self.text = text
        self.headers = dict(headers or {})


@dataclass(frozen=True)
class ModelParam:
    id: str
    value: str


@dataclass(frozen=True)
class SelectedModel:
    id: str
    params: tuple[ModelParam, ...] = ()


@dataclass(frozen=True)
class SdkUsage:
    input_tokens: int = 0
    output_tokens: int = 0
    cache_read_tokens: int = 0
    cache_write_tokens: int = 0
    total_tokens: int = 0
    reasoning_tokens: int = 0


@dataclass
class SdkRunResult:
    text: str
    usage: SdkUsage | None = None
    run_id: str = ""
    billed_usd: float | None = None
    model: str = ""


class SdkRunner(Protocol):
    def __call__(
        self,
        *,
        prompt: str,
        model: SelectedModel,
        tools: Sequence[str],
        disallowed_tools: Sequence[str],
        cwd: str,
        timeout: float,
        key: KeyHandle,
    ) -> Awaitable[SdkRunResult]: ...


def provider_enabled() -> bool:
    """True only when ``OV_CURSOR_PROVIDER`` is exactly ``1``."""
    return os.environ.get(PROVIDER_FLAG, "") == "1"


def rest_enabled() -> bool:
    """True only when ``OV_CURSOR_REST`` is exactly ``1``."""
    return os.environ.get(REST_FLAG, "") == "1"


# --------------------------------------------------------------------------
# request


def _text_of(content: Any, *, role: str) -> str:
    if content is None:
        return ""
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        parts: list[str] = []
        for part in content:
            if isinstance(part, str):
                parts.append(part)
            elif isinstance(part, dict) and part.get("type") in ("text", "input_text"):
                parts.append(str(part.get("text") or ""))
            else:
                kind = part.get("type") if isinstance(part, dict) else type(part).__name__
                raise UnsupportedRequestError(f"{role} message part type {kind!r} is not supported")
        return "".join(parts)
    raise UnsupportedRequestError(
        f"{role} message content must be a string or a list of text parts"
    )


def _json_instruction(response_format: Any) -> str | None:
    if not isinstance(response_format, dict):
        return None
    kind = response_format.get("type")
    if kind == "json_object":
        return _JSON_OBJECT_INSTRUCTION
    if kind == "json_schema":
        holder = response_format.get("json_schema")
        schema = holder.get("schema") if isinstance(holder, dict) else None
        if isinstance(schema, dict):
            return _JSON_SCHEMA_INSTRUCTION.format(
                schema=json.dumps(schema, sort_keys=True, separators=(",", ":"))
            )
        return _JSON_OBJECT_INSTRUCTION
    return None


def wants_json(body: dict[str, Any]) -> bool:
    """True when the caller asked for json_object or json_schema output."""
    return _json_instruction(body.get("response_format")) is not None


def to_cursor_prompt(body: dict[str, Any]) -> str:
    """OpenAI messages -> one prompt text. Raises ``UnsupportedRequestError``.

    System (and developer) blocks come first, joined with blank lines, so the
    prefix is byte-identical across calls with the same system text and Cursor's
    own prompt cache can hit. User/assistant turns follow. Tools, images,
    ``n > 1`` and ``stream`` are refused rather than dropped.
    """
    if body.get("stream"):
        raise UnsupportedRequestError("stream is not supported by the Cursor adapter yet")
    n = body.get("n")
    if isinstance(n, int) and n > 1:
        raise UnsupportedRequestError("n > 1 is not supported by the Cursor adapter")
    if body.get("tools") or body.get("functions") or body.get("tool_choice"):
        raise UnsupportedRequestError("tools are not supported by the Cursor adapter yet")

    system_parts: list[str] = []
    turns: list[str] = []
    for msg in body.get("messages") or ():
        if not isinstance(msg, dict):
            raise UnsupportedRequestError("messages must be objects")
        role = msg.get("role")
        if role in ("tool", "function") or msg.get("tool_calls"):
            raise UnsupportedRequestError(
                "tool messages are not supported by the Cursor adapter yet"
            )
        text = _text_of(msg.get("content"), role=str(role))
        if role in ("system", "developer"):
            if text.strip():
                system_parts.append(text)
        elif role in ("user", "assistant"):
            if not text.strip():
                continue
            label = "User" if role == "user" else "Assistant"
            turns.append(f"{label}: {text}")
        else:
            raise UnsupportedRequestError(f"message role {role!r} is not supported")

    if not turns or not turns[-1].startswith("User:"):
        raise UnsupportedRequestError("the conversation must end with a non-empty user message")

    instruction = _json_instruction(body.get("response_format"))
    if instruction:
        system_parts.append(instruction)

    blocks: list[str] = []
    if system_parts:
        blocks.append("\n\n".join(system_parts))
    if turns:
        blocks.append("\n\n".join(turns))
    return "\n\n".join(blocks)


# --------------------------------------------------------------------------
# model params


def _param_values(entry: Any) -> tuple[str, ...]:
    if not isinstance(entry, dict):
        return ()
    for key in ("values", "enum", "allowed_values"):
        raw = entry.get(key)
        if isinstance(raw, list) and raw:
            return tuple(str(v) for v in raw)
    return ()


def parse_models_payload(payload: Any) -> dict[str, dict[str, tuple[str, ...]]]:
    """Normalize GET /v1/models into ``{model_id: {param_id: values}}``."""
    rows: Any
    if isinstance(payload, dict):
        rows = payload.get("models") or payload.get("data") or ()
    elif isinstance(payload, list):
        rows = payload
    else:
        rows = ()
    out: dict[str, dict[str, tuple[str, ...]]] = {}
    for row in rows:
        if not isinstance(row, dict):
            continue
        model_id = str(row.get("id") or row.get("model") or "").strip()
        if not model_id:
            continue
        params: dict[str, tuple[str, ...]] = {}
        raw_params = row.get("parameters") or row.get("params") or ()
        if isinstance(raw_params, dict):
            raw_params = [
                {"id": pid, **(val if isinstance(val, dict) else {"values": val})}
                for pid, val in raw_params.items()
            ]
        for param in raw_params if isinstance(raw_params, list) else ():
            if not isinstance(param, dict):
                continue
            pid = str(param.get("id") or param.get("name") or "").strip()
            values = _param_values(param)
            if pid and values:
                params[pid] = values
        out[model_id] = params
    return out


@dataclass
class ModelsCache:
    """GET /v1/models with a 1 h TTL. ``invalidate`` forces the next read."""

    ttl_s: float = MODELS_TTL_S
    models: dict[str, dict[str, tuple[str, ...]]] = field(default_factory=dict)
    fetched_at: float = 0.0
    fetch_count: int = 0

    def snapshot(self) -> dict[str, dict[str, tuple[str, ...]]] | None:
        if not self.models:
            return None
        if self.fetched_at and (time.time() - self.fetched_at) > self.ttl_s:
            return None
        return dict(self.models)

    def store(self, models: dict[str, dict[str, tuple[str, ...]]]) -> None:
        self.models = dict(models)
        self.fetched_at = time.time()

    def invalidate(self) -> None:
        self.fetched_at = 0.0


_models_cache = ModelsCache()
_sdk_runner: SdkRunner | None = None


def set_sdk_runner(runner: SdkRunner | None) -> None:
    """Test seam. ``None`` restores the real SDK (imported lazily)."""
    global _sdk_runner
    _sdk_runner = runner


def set_models_catalog(
    models: dict[str, dict[str, tuple[str, ...]]] | None,
    *,
    fetched_at: float | None = None,
) -> None:
    """Test seam. ``None`` clears the cache."""
    if models is None:
        _models_cache.models = {}
        _models_cache.fetched_at = 0.0
        _models_cache.fetch_count = 0
        return
    _models_cache.store(models)
    if fetched_at is not None:
        _models_cache.fetched_at = fetched_at


def models_cache() -> ModelsCache:
    return _models_cache


def _effort_param_id(params: Mapping[str, tuple[str, ...]]) -> str | None:
    for pid in _EFFORT_PARAM_IDS:
        if pid in params:
            return pid
    return None


def select_model(
    step: Mapping[str, Any],
    catalog: Mapping[str, Mapping[str, tuple[str, ...]]],
) -> SelectedModel:
    """Route step -> ``SelectedModel``. Unknown model or value is a typed 400.

    Neutral ``effort`` maps onto the model's own param id. Absent ``effort``
    or ``fast`` means that param is not sent (model default; keeps cache
    stable). A value the model does not list is never rewritten to a default.
    """
    model_id = str(step.get("model") or "").strip()
    if not model_id or model_id not in catalog:
        raise CursorParamError("model", f"cursor model {model_id!r} is not in the catalog")
    params = dict(catalog[model_id])
    chosen: list[ModelParam] = []

    effort = step.get("effort")
    if effort is not None and str(effort).strip() != "":
        value = str(effort).strip()
        pid = _effort_param_id(params)
        if pid is None:
            raise CursorParamError(
                "effort",
                f"cursor model {model_id!r} has no effort param; cannot send {value!r}",
            )
        allowed = params[pid]
        if value not in allowed:
            raise CursorParamError(
                pid,
                f"cursor model {model_id!r} param {pid} does not list {value!r}",
            )
        chosen.append(ModelParam(id=pid, value=value))

    fast = step.get("fast")
    if fast is not None and str(fast).strip() != "":
        value = str(fast).strip()
        if "fast" not in params:
            raise CursorParamError(
                "fast",
                f"cursor model {model_id!r} has no fast param; cannot send {value!r}",
            )
        allowed = params["fast"]
        if value not in allowed:
            raise CursorParamError(
                "fast",
                f"cursor model {model_id!r} param fast does not list {value!r}",
            )
        chosen.append(ModelParam(id="fast", value=value))

    return SelectedModel(id=model_id, params=tuple(chosen))


def _basic_headers(secret: str) -> dict[str, str]:
    token = base64.b64encode(f"{secret}:".encode("ascii")).decode("ascii")
    return {
        "Authorization": f"Basic {token}",
        "Content-Type": "application/json",
    }


async def fetch_models(
    client: httpx.AsyncClient,
    key: KeyHandle,
    *,
    timeout: float,
    force: bool = False,
) -> dict[str, dict[str, tuple[str, ...]]]:
    """Cached GET /v1/models. ``force`` ignores TTL."""
    if not force:
        hit = _models_cache.snapshot()
        if hit is not None:
            return hit
    headers = _basic_headers(key())
    resp = await client.get(CURSOR_MODELS_URL, headers=headers, timeout=timeout)
    _models_cache.fetch_count += 1
    if resp.status_code >= 400:
        raise CursorHttpError(resp.status_code, resp.text, resp.headers)
    try:
        payload = resp.json()
    except ValueError as exc:
        raise CursorHttpError(502, "cursor returned a non-JSON models body", resp.headers) from exc
    parsed = parse_models_payload(payload)
    if not parsed:
        parsed = dict(PINNED_MODELS)
    _models_cache.store(parsed)
    return parsed


# --------------------------------------------------------------------------
# response


def _strip_json(text: str) -> str:
    candidate = text.strip()
    fenced = _FENCE.match(candidate)
    if fenced:
        candidate = fenced.group("body").strip()
    try:
        json.loads(candidate)
    except ValueError:
        return text
    return candidate


def usage_from_sdk(usage: SdkUsage | None) -> dict[str, Any]:
    """SDK / REST usage -> OpenAI-shaped block plus Cursor split fields."""
    raw = usage or SdkUsage()
    prompt = int(raw.input_tokens)
    completion = int(raw.output_tokens)
    cache_read = int(raw.cache_read_tokens)
    cache_write = int(raw.cache_write_tokens)
    uncached = max(0, prompt - cache_read - cache_write)
    reasoning = int(raw.reasoning_tokens or 0)
    return {
        "prompt_tokens": prompt,
        "completion_tokens": completion,
        "total_tokens": prompt + completion,
        "prompt_tokens_details": {"cached_tokens": cache_read},
        "cache_read_input_tokens": cache_read,
        "cache_creation_input_tokens": cache_write,
        "input_tokens_uncached": uncached,
        "reasoning_tokens": reasoning,
    }


def from_cursor_result(
    result: SdkRunResult,
    *,
    json_mode: bool = False,
    model: str | None = None,
) -> dict[str, Any]:
    text = result.text
    if json_mode:
        text = _strip_json(text)
    usage = usage_from_sdk(result.usage)
    if result.run_id:
        usage["provider_run_id"] = result.run_id
    if result.billed_usd is not None:
        usage["billed_usd"] = float(result.billed_usd)
        usage["cost_source"] = "provider_billed"
    else:
        usage["cost_source"] = "estimate"
    return {
        "id": f"chatcmpl-{result.run_id or 'cursor'}",
        "object": "chat.completion",
        "created": int(time.time()),
        "model": str(result.model or model or ""),
        "choices": [
            {
                "index": 0,
                "message": {"role": "assistant", "content": text},
                "finish_reason": "stop",
            }
        ],
        "usage": usage,
    }


# --------------------------------------------------------------------------
# errors


def map_error(status: int, text: str, headers: Any = None) -> tuple[int, dict[str, Any]]:
    """Upstream HTTP error -> (status, OpenAI-style error body) the proxy can classify."""
    if status >= 500:
        out_status = status if status in (500, 502, 503, 504) else 502
        kind = "api_error"
    elif status == 401:
        out_status, kind = 401, "authentication_error"
    elif status == 403:
        out_status, kind = 403, "permission_error"
    elif status == 429:
        out_status, kind = 429, "rate_limit_error"
    else:
        out_status, kind = status, "invalid_request_error"
    error: dict[str, Any] = {
        "message": provider_error_text(text, status=status),
        "type": kind,
        "provider": "cursor",
    }
    retry_after = _retry_after(headers)
    if retry_after is not None:
        error["retry_after_s"] = retry_after
    if headers is not None:
        try:
            limit = headers.get("x-ratelimit-limit") or headers.get("X-RateLimit-Limit")
        except AttributeError:
            limit = None
        if limit:
            error["rate_limit_limit"] = str(limit)
    return out_status, {"error": error}


def _retry_after(headers: Any) -> int | None:
    if headers is None:
        return None
    try:
        raw = headers.get("retry-after") or headers.get("Retry-After")
    except AttributeError:
        return None
    try:
        value = float(raw)
    except (TypeError, ValueError):
        return None
    return int(value) if 0 <= value < 86_400 else None


def _unsupported_body(message: str) -> dict[str, Any]:
    return {
        "error": {
            "message": message,
            "type": "openvault_cursor_unsupported",
            "provider": "cursor",
        }
    }


def _param_body(exc: CursorParamError) -> dict[str, Any]:
    return {
        "error": {
            "message": str(exc),
            "type": "cursor_model_param_unknown",
            "param": exc.param,
            "provider": "cursor",
        }
    }


def refusal_for(
    body: dict[str, Any], step: Mapping[str, Any] | None = None
) -> tuple[int, dict[str, Any]] | None:
    """The typed 400 ``call`` would return before touching the key, or ``None``.

    Tools, images, ``n > 1`` and ``stream`` are refused here. Model/effort
    values that the pinned or cached catalog does not list are refused here
    too, so the hop never takes a hold. A live catalog refresh still happens
    inside ``call`` on an upstream 400.
    """
    try:
        to_cursor_prompt(body)
    except UnsupportedRequestError as exc:
        return 400, _unsupported_body(str(exc))
    if step and step.get("model"):
        catalog = _models_cache.snapshot() or dict(PINNED_MODELS)
        try:
            select_model(step, catalog)
        except CursorParamError as exc:
            return 400, _param_body(exc)
    return None


# --------------------------------------------------------------------------
# SDK / REST runners


def _usage_from_mapping(raw: Any) -> SdkUsage | None:
    if raw is None:
        return None
    if isinstance(raw, SdkUsage):
        return raw
    if not isinstance(raw, dict):
        getter = getattr
        input_tokens = int(getter(raw, "input_tokens", 0) or 0)
        output_tokens = int(getter(raw, "output_tokens", 0) or 0)
        cache_read = int(getter(raw, "cache_read_tokens", 0) or 0)
        cache_write = int(getter(raw, "cache_write_tokens", 0) or 0)
        total = int(getter(raw, "total_tokens", 0) or (input_tokens + output_tokens))
        reasoning = getter(raw, "reasoning_tokens", 0) or 0
        return SdkUsage(
            input_tokens=input_tokens,
            output_tokens=output_tokens,
            cache_read_tokens=cache_read,
            cache_write_tokens=cache_write,
            total_tokens=total,
            reasoning_tokens=int(reasoning or 0),
        )
    input_tokens = int(
        raw.get("input_tokens") or raw.get("inputTokens") or raw.get("prompt_tokens") or 0
    )
    output_tokens = int(
        raw.get("output_tokens") or raw.get("outputTokens") or raw.get("completion_tokens") or 0
    )
    cache_read = int(
        raw.get("cache_read_tokens")
        or raw.get("cacheReadTokens")
        or raw.get("cache_read_input_tokens")
        or 0
    )
    cache_write = int(
        raw.get("cache_write_tokens")
        or raw.get("cacheWriteTokens")
        or raw.get("cache_creation_input_tokens")
        or 0
    )
    reasoning = raw.get("reasoning_tokens") or raw.get("reasoningTokens") or 0
    total = int(raw.get("total_tokens") or raw.get("totalTokens") or (input_tokens + output_tokens))
    return SdkUsage(
        input_tokens=input_tokens,
        output_tokens=output_tokens,
        cache_read_tokens=cache_read,
        cache_write_tokens=cache_write,
        total_tokens=total,
        reasoning_tokens=int(reasoning or 0),
    )


def _billed_usd_from(raw: Any) -> float | None:
    if raw is None:
        return None
    cost = raw if not hasattr(raw, "cost") else getattr(raw, "cost", None)
    if cost is None and isinstance(raw, dict):
        cost = raw.get("cost")
    if cost is None:
        return None
    cents = getattr(cost, "charged_cents", None)
    if cents is None and isinstance(cost, dict):
        cents = cost.get("charged_cents") or cost.get("chargedCents")
    if cents is None:
        return None
    try:
        return float(cents) / 100.0
    except (TypeError, ValueError):
        return None


async def _default_sdk_runner(
    *,
    prompt: str,
    model: SelectedModel,
    tools: Sequence[str],
    disallowed_tools: Sequence[str],
    cwd: str,
    timeout: float,
    key: KeyHandle,
) -> SdkRunResult:
    """Real cursor-sdk path. Imported lazily so CI does not need the package."""
    try:
        from cursor_sdk import (  # type: ignore[import-not-found]
            AgentOptions,
            AsyncAgent,
            LocalAgentOptions,
            ModelParameterValue,
            ModelSelection,
        )
    except ImportError as exc:
        raise CursorHttpError(
            503,
            "cursor-sdk is not installed; local runtime is unavailable",
        ) from exc

    selection = ModelSelection(
        id=model.id,
        params=[ModelParameterValue(id=p.id, value=p.value) for p in model.params],
    )
    options = AgentOptions(
        model=selection,
        tools=list(tools),
        disallowed_tools=list(disallowed_tools),
        local=LocalAgentOptions(cwd=cwd),
        api_key=key(),
    )
    result = await asyncio.wait_for(AsyncAgent.prompt(prompt, options), timeout=timeout)
    text = getattr(result, "result", None) or getattr(result, "text", None) or ""
    if callable(text):
        text = text()
    run_id = str(getattr(result, "id", None) or getattr(result, "run_id", None) or "")
    usage = _usage_from_mapping(getattr(result, "usage", None))
    billed = None
    getter = getattr(result, "get_usage", None)
    if callable(getter):
        try:
            billed_raw = getter()
            billed = _billed_usd_from(billed_raw)
        except Exception:
            billed = None
    return SdkRunResult(
        text=str(text or ""),
        usage=usage,
        run_id=run_id,
        billed_usd=billed,
        model=model.id,
    )


def _rest_model_body(model: SelectedModel) -> dict[str, Any]:
    body: dict[str, Any] = {"id": model.id}
    if model.params:
        body["params"] = [{"id": p.id, "value": p.value} for p in model.params]
    return body


def _assistant_text_from_agent(payload: Any) -> str:
    if not isinstance(payload, dict):
        return ""
    for key in ("result", "text", "output", "summary"):
        value = payload.get(key)
        if isinstance(value, str) and value.strip():
            return value
    messages = payload.get("messages") or payload.get("conversation")
    if isinstance(messages, dict):
        messages = messages.get("messages") or messages.get("data")
    texts: list[str] = []
    for msg in messages if isinstance(messages, list) else ():
        if not isinstance(msg, dict):
            continue
        role = str(msg.get("role") or msg.get("type") or "").lower()
        if role not in ("assistant", "agent", "result"):
            continue
        content = msg.get("text") or msg.get("content") or ""
        if isinstance(content, list):
            content = "".join(str(p.get("text") or "") for p in content if isinstance(p, dict))
        if isinstance(content, str) and content.strip():
            texts.append(content)
    return texts[-1] if texts else ""


async def _rest_wait(
    client: httpx.AsyncClient,
    headers: dict[str, str],
    agent_id: str,
    *,
    timeout: float,
) -> tuple[str, str, dict[str, Any]]:
    """Stream until a result, else poll GET /v1/agents/{id}."""
    deadline = time.monotonic() + timeout
    stream_url = f"{CURSOR_AGENTS_URL}/{agent_id}/stream"
    remaining = max(1.0, deadline - time.monotonic())
    try:
        async with client.stream("GET", stream_url, headers=headers, timeout=remaining) as resp:
            if resp.status_code < 400:
                text_parts: list[str] = []
                run_id = ""
                payload: dict[str, Any] = {}
                async for line in resp.aiter_lines():
                    if not line.startswith("data:"):
                        continue
                    raw = line[5:].strip()
                    if not raw or raw == "[DONE]":
                        continue
                    try:
                        event = json.loads(raw)
                    except ValueError:
                        continue
                    if not isinstance(event, dict):
                        continue
                    payload = event
                    run_id = str(event.get("runId") or event.get("run_id") or run_id)
                    kind = str(event.get("type") or event.get("status") or "").lower()
                    chunk = event.get("text") or event.get("delta") or ""
                    if isinstance(chunk, str) and chunk:
                        text_parts.append(chunk)
                    if kind in ("result", "finished", "completed", "done"):
                        text = "".join(text_parts) or _assistant_text_from_agent(event)
                        return text, run_id, event
                text = "".join(text_parts) or _assistant_text_from_agent(payload)
                return text, run_id, payload
            if resp.status_code not in (404, 405):
                body = await resp.aread()
                raise CursorHttpError(
                    resp.status_code, body.decode("utf-8", errors="replace"), resp.headers
                )
    except httpx.HTTPError:
        pass

    status_url = f"{CURSOR_AGENTS_URL}/{agent_id}"
    payload = {}
    while time.monotonic() < deadline:
        remaining = max(1.0, deadline - time.monotonic())
        resp = await client.get(status_url, headers=headers, timeout=remaining)
        if resp.status_code >= 400:
            raise CursorHttpError(resp.status_code, resp.text, resp.headers)
        try:
            payload = resp.json()
        except ValueError as exc:
            raise CursorHttpError(
                502, "cursor returned a non-JSON agent body", resp.headers
            ) from exc
        status = str(payload.get("status") or "").upper()
        run_id = str(payload.get("runId") or payload.get("run_id") or "")
        if status in ("FINISHED", "COMPLETED", "DONE", "ERROR", "FAILED"):
            if status in ("ERROR", "FAILED"):
                raise CursorHttpError(502, json.dumps(payload), resp.headers)
            return _assistant_text_from_agent(payload), run_id, payload
        await asyncio.sleep(0.4)
    raise CursorHttpError(504, "cursor rest agent timed out")


async def _rest_usage(
    client: httpx.AsyncClient,
    headers: dict[str, str],
    agent_id: str,
    run_id: str,
    *,
    timeout: float,
) -> tuple[SdkUsage | None, float | None]:
    url = f"{CURSOR_AGENTS_URL}/{agent_id}/usage"
    params = {"runId": run_id} if run_id else None
    try:
        resp = await client.get(url, headers=headers, params=params, timeout=timeout)
    except httpx.HTTPError:
        return None, None
    if resp.status_code >= 400:
        return None, None
    try:
        payload = resp.json()
    except ValueError:
        return None, None
    rows = payload.get("runs") if isinstance(payload, dict) else None
    raw = payload
    if isinstance(rows, list) and rows:
        match = None
        for row in rows:
            rid = str(row.get("runId") or row.get("run_id") or "") if isinstance(row, dict) else ""
            if isinstance(row, dict) and run_id and rid == run_id:
                match = row
                break
        raw = match or rows[0]
    usage_raw = raw.get("usage") if isinstance(raw, dict) else raw
    billed = _billed_usd_from(raw if isinstance(raw, dict) else None)
    if billed is None:
        billed = _billed_usd_from(payload if isinstance(payload, dict) else None)
    return _usage_from_mapping(usage_raw), billed


async def _rest_archive(
    client: httpx.AsyncClient, headers: dict[str, str], agent_id: str, *, timeout: float
) -> None:
    url = f"{CURSOR_AGENTS_URL}/{agent_id}/archive"
    try:
        await client.post(url, headers=headers, timeout=min(10.0, timeout))
    except httpx.HTTPError:
        return


async def _rest_runner(
    client: httpx.AsyncClient,
    key: KeyHandle,
    *,
    prompt: str,
    model: SelectedModel,
    timeout: float,
) -> SdkRunResult:
    headers = _basic_headers(key())
    payload: dict[str, Any] = {
        "prompt": {"text": prompt},
        "model": _rest_model_body(model),
    }
    resp = await client.post(CURSOR_AGENTS_URL, json=payload, headers=headers, timeout=timeout)
    if resp.status_code >= 400:
        raise CursorHttpError(resp.status_code, resp.text, resp.headers)
    try:
        created = resp.json()
    except ValueError as exc:
        raise CursorHttpError(502, "cursor returned a non-JSON create body", resp.headers) from exc
    agent_id = str(created.get("id") or "")
    if not agent_id:
        raise CursorHttpError(502, "cursor create returned no agent id", resp.headers)
    try:
        text, run_id, _final = await _rest_wait(client, headers, agent_id, timeout=timeout)
        usage, billed = await _rest_usage(
            client, headers, agent_id, run_id, timeout=min(15.0, timeout)
        )
    finally:
        await _rest_archive(client, headers, agent_id, timeout=timeout)
    return SdkRunResult(
        text=text,
        usage=usage,
        run_id=run_id or agent_id,
        billed_usd=billed,
        model=model.id,
    )


async def _run_sdk(
    *,
    prompt: str,
    model: SelectedModel,
    timeout: float,
    key: KeyHandle,
) -> SdkRunResult:
    runner = _sdk_runner or _default_sdk_runner
    cwd = tempfile.mkdtemp(prefix="ov-cursor-")
    try:
        if os.listdir(cwd):
            raise CursorHttpError(500, "cursor temp cwd was not empty")
        return await runner(
            prompt=prompt,
            model=model,
            tools=[],
            disallowed_tools=list(DISALLOWED_TOOLS),
            cwd=cwd,
            timeout=timeout,
            key=key,
        )
    finally:
        shutil.rmtree(cwd, ignore_errors=True)


# --------------------------------------------------------------------------
# call


async def call(
    client: httpx.AsyncClient,
    key: KeyHandle,
    body: dict[str, Any],
    *,
    step: Mapping[str, Any] | None = None,
    default_model: str | None = None,
    timeout: float = 60.0,
) -> tuple[int, dict[str, Any]]:
    """Send one OpenAI-shaped chat body through Cursor. Returns (status, body).

    HTTP failures come back as ``map_error`` output, not exceptions. Transport
    errors propagate as the ``httpx`` exceptions the proxy already catches.
    """
    try:
        prompt = to_cursor_prompt(body)
    except UnsupportedRequestError as exc:
        return 400, _unsupported_body(str(exc))

    hop = dict(step or {})
    if not hop.get("model"):
        hop["model"] = default_model or str(body.get("model") or "").strip()

    async def _catalog(*, force: bool) -> dict[str, dict[str, tuple[str, ...]]]:
        cached = None if force else _models_cache.snapshot()
        if cached is not None:
            return cached
        try:
            return await fetch_models(client, key, timeout=min(15.0, timeout), force=force)
        except CursorHttpError:
            pinned = dict(PINNED_MODELS)
            if pinned and not force:
                _models_cache.store(pinned)
                return pinned
            raise

    try:
        catalog = await _catalog(force=False)
        selection = select_model(hop, catalog)
    except CursorParamError as exc:
        return 400, _param_body(exc)
    except CursorHttpError as exc:
        return map_error(exc.status, exc.text, exc.headers)

    async def _once(chosen: SelectedModel) -> SdkRunResult:
        if rest_enabled():
            return await _rest_runner(client, key, prompt=prompt, model=chosen, timeout=timeout)
        return await _run_sdk(prompt=prompt, model=chosen, timeout=timeout, key=key)

    try:
        result = await _once(selection)
    except CursorHttpError as exc:
        if exc.status == 400:
            try:
                catalog = await _catalog(force=True)
                selection = select_model(hop, catalog)
                result = await _once(selection)
            except CursorParamError as param_exc:
                return 400, _param_body(param_exc)
            except CursorHttpError as retry_exc:
                return map_error(retry_exc.status, retry_exc.text, retry_exc.headers)
        else:
            return map_error(exc.status, exc.text, exc.headers)
    except asyncio.TimeoutError:
        raise httpx.TimeoutException("cursor agent timed out") from None

    log.info("openvault_cursor_ok", model=selection.id, run_id=result.run_id or None)
    return 200, from_cursor_result(result, json_mode=wants_json(body), model=selection.id)


__all__ = [
    "CHAT_MODELS",
    "CURSOR_API",
    "DISALLOWED_TOOLS",
    "PINNED_MODELS",
    "PROVIDER_FLAG",
    "REST_FLAG",
    "CursorHttpError",
    "CursorParamError",
    "KeyHandle",
    "ModelParam",
    "SdkRunResult",
    "SdkUsage",
    "SelectedModel",
    "UnsupportedRequestError",
    "call",
    "fetch_models",
    "from_cursor_result",
    "map_error",
    "models_cache",
    "parse_models_payload",
    "provider_enabled",
    "refusal_for",
    "rest_enabled",
    "select_model",
    "set_models_catalog",
    "set_sdk_runner",
    "to_cursor_prompt",
    "usage_from_sdk",
    "wants_json",
]
