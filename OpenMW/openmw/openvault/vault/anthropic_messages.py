"""Anthropic Messages API adapter for the OpenAI-shaped chat proxy.

Pure functions plus one async ``call``. The proxy imports this only for an
explicit ``route_policy.json`` hop, and only when a vault key whose provider
is ``anthropic`` exists. With no such hop the free pins stay the path that
runs. This module translates; it does not decide whether to run.

Founder decision 2026-10-29: Claude is an opt-in escalation tier. The free pins
stay the default.

Request mapping (OpenAI chat body -> ``POST /v1/messages``):

* ``system`` and ``developer`` messages are hoisted into the top-level ``system``.
  When any block carries ``cache_control``, system is a list of text blocks.
  Otherwise it stays a string, byte-identical to the previous body.
* Caller ``cache_control`` on a system/developer message or on a user/assistant
  text part is kept. Only ``{"type":"ephemeral"}`` and optional ``ttl`` of
  ``5m`` or ``1h`` pass. More than 4 breakpoints: the first 4 in prompt order
  stay; the rest drop and ``cache_breakpoints_dropped`` is stamped on the trace.
  Never a top-level ``cache_control``.
* ``OV_PROMPT_CACHE=1`` (exact digit) adds one default breakpoint on the last
  system block, or on a first user part marked ``x-openvault-stable``, and never
  on the last block of the request. Any other flag value adds nothing.
* ``user`` and ``assistant`` turns map one to one. Consecutive same-role turns merge.
  A part with ``cache_control`` stays its own Anthropic text block.
* ``max_tokens`` is required upstream. ``max_tokens``, then ``max_completion_tokens``,
  then ``DEFAULT_MAX_TOKENS``.
* ``stop`` becomes ``stop_sequences``.
* ``response_format`` json_object / json_schema: instruct-and-parse. The proxy
  has no schema handling of its own (it forwards ``response_format`` untouched
  to OpenAI-compatible hops), so this adapter adds a JSON-only instruction to
  ``system`` and strips code fences from the reply. No assistant prefill (400
  on the current Claude models) and no forced ``tool_choice`` (400 on Opus 5.5
  and Sonnet 5.5).
* ``temperature`` / ``top_p`` are dropped on purpose. Non-default sampling
  values are a 400 on the current Claude models, so forwarding the caller's
  value would turn a working request into a hard failure.
* ``thinking`` and ``effort`` are not sent. The models' own defaults apply.
* OpenAI ``tools`` / ``functions``, ``tool_choice`` / ``function_call``,
  assistant ``tool_calls`` and ``role: tool`` (or ``function``) messages map to
  Anthropic ``tools``, ``tool_choice``, ``tool_use`` and ``tool_result``. Reply
  ``tool_use`` blocks become OpenAI ``tool_calls`` with JSON-string ``arguments``.
* ``stream`` is forwarded as Anthropic SSE and translated to OpenAI chunks by
  ``call_stream``. ``call`` never sends ``stream`` (it would try to JSON-parse
  an event stream).
* Images and ``n > 1`` raise ``UnsupportedRequestError``. ``call`` turns that
  into a typed 400. Image parts are refused rather than silently dropped, for
  the reason ``proxy._is_multimodal`` documents. The hop walk skips that 400
  and tries the next hop.

Secrets: ``call`` takes a ``KeyHandle`` (a zero-argument callable), reveals the
key only while building the request header, and never logs, returns or
formats it. Error text from upstream goes through ``provider_error_text``,
which scrubs key-shaped substrings.
"""

from __future__ import annotations

import json
import os
import re
import time
from collections.abc import AsyncIterator, Callable, Sequence
from dataclasses import dataclass
from typing import Any, Protocol

import httpx
import structlog

from openmw.openvault.vault.parks import provider_error_text

log = structlog.get_logger()

ANTHROPIC_MESSAGES_URL = "https://api.anthropic.com/v1/messages"
ANTHROPIC_VERSION = "2023-06-01"

# Strongest first. Escalation default is the middle model: Sonnet 5.5 is
# the cheapest of the two top rungs that still reasons well. Ids verified
# against the claude-api reference (cached 2026-10-06); no date suffixes.
CHAT_MODELS: tuple[str, ...] = (
    "claude-opus-5-5",
    "claude-sonnet-5-5",
    "claude-haiku-5-5",
)
ESCALATION_DEFAULT_MODEL = "claude-sonnet-5-5"

# Required upstream. Generous enough that adaptive thinking (on by default on
# these models) cannot eat the whole budget before any text is written.
DEFAULT_MAX_TOKENS = 4096

KeyHandle = Callable[[], str]
"""Returns the key on demand. Pass a closure over the vault decrypt, not the key."""


class _CacheTrace(Protocol):
    """HopTrace duck type: only the cache-breakpoint drop counter is written."""

    cache_breakpoints_dropped: int


_JSON_OBJECT_INSTRUCTION = (
    "Respond with a single valid JSON object and nothing else. "
    "No prose before or after it and no markdown code fences."
)
_JSON_SCHEMA_INSTRUCTION = (
    "Respond with a single valid JSON value that conforms to this JSON Schema, "
    "and nothing else. No prose before or after it and no markdown code fences.\n"
    "JSON Schema:\n{schema}"
)

_FINISH_REASONS: dict[str, str] = {
    "end_turn": "stop",
    "stop_sequence": "stop",
    "pause_turn": "stop",
    "max_tokens": "length",
    "model_context_window_exceeded": "length",
    "tool_use": "tool_calls",
    "refusal": "content_filter",
}

_FENCE = re.compile(r"^\s*```[A-Za-z0-9_-]*\s*\n(?P<body>.*?)\n?```\s*$", re.DOTALL)

#: Exact digit ``1`` only. Any other value leaves the body byte-identical when
#: the caller sent no cache_control. Caller-sent breakpoints are always kept.
PROMPT_CACHE_ENV = "OV_PROMPT_CACHE"
MAX_CACHE_BREAKPOINTS = 4
STABLE_PART_KEY = "x-openvault-stable"


def prompt_cache_enabled() -> bool:
    """True only when ``OV_PROMPT_CACHE`` is exactly ``1``."""
    return os.environ.get(PROMPT_CACHE_ENV, "") == "1"


class UnsupportedRequestError(ValueError):
    """The OpenAI body uses something this adapter will not translate."""


# --------------------------------------------------------------------------
# request


@dataclass
class _Block:
    text: str
    cache_control: dict[str, str] | None = None
    stable: bool = False


@dataclass
class _ToolUse:
    id: str
    name: str
    input: dict[str, Any]


@dataclass
class _ToolResult:
    tool_use_id: str
    content: str
    is_error: bool = False


_TurnItem = _Block | _ToolUse | _ToolResult


def _parse_cache_control(raw: Any) -> dict[str, str] | None:
    """Sanitize a caller cache_control. None if absent. Else ephemeral plus optional ttl."""
    if raw is None:
        return None
    if not isinstance(raw, dict):
        raise UnsupportedRequestError("cache_control must be an object")
    extra = [key for key in raw if key not in ("type", "ttl")]
    if extra or raw.get("type") != "ephemeral":
        raise UnsupportedRequestError("cache_control type must be ephemeral")
    out: dict[str, str] = {"type": "ephemeral"}
    ttl = raw.get("ttl")
    if ttl is not None:
        if ttl not in ("5m", "1h"):
            raise UnsupportedRequestError("cache_control ttl must be 5m or 1h")
        out["ttl"] = str(ttl)
    return out


def _blocks_of(content: Any, *, role: str, message_cc: dict[str, str] | None) -> list[_Block]:
    """Text blocks for one message, keeping per-part cache_control when present."""
    if content is None:
        return [_Block("", cache_control=message_cc)]
    if isinstance(content, str):
        return [_Block(content, cache_control=message_cc)]
    if not isinstance(content, list):
        raise UnsupportedRequestError(
            f"{role} message content must be a string or a list of text parts"
        )
    parsed: list[_Block] = []
    part_markers = False
    for part in content:
        if isinstance(part, str):
            parsed.append(_Block(part, cache_control=message_cc))
            continue
        if isinstance(part, dict) and part.get("type") in ("text", "input_text"):
            part_cc = _parse_cache_control(part.get("cache_control"))
            if part_cc is not None:
                part_markers = True
            parsed.append(
                _Block(
                    str(part.get("text") or ""),
                    cache_control=part_cc,
                    stable=part.get(STABLE_PART_KEY) is True,
                )
            )
            continue
        kind = part.get("type") if isinstance(part, dict) else type(part).__name__
        raise UnsupportedRequestError(f"{role} message part type {kind!r} is not supported")
    if part_markers:
        return parsed
    if prompt_cache_enabled() and any(block.stable for block in parsed):
        return parsed
    return [_Block("".join(block.text for block in parsed), cache_control=message_cc)]


def _block_payload(block: _Block) -> dict[str, Any]:
    item: dict[str, Any] = {"type": "text", "text": block.text}
    if block.cache_control is not None:
        item["cache_control"] = dict(block.cache_control)
    return item


def _item_payload(item: _TurnItem) -> dict[str, Any]:
    if isinstance(item, _Block):
        return _block_payload(item)
    if isinstance(item, _ToolUse):
        return {"type": "tool_use", "id": item.id, "name": item.name, "input": item.input}
    payload: dict[str, Any] = {
        "type": "tool_result",
        "tool_use_id": item.tool_use_id,
        "content": item.content,
    }
    if item.is_error:
        payload["is_error"] = True
    return payload


def _turn_content(items: list[_TurnItem]) -> Any:
    if len(items) == 1 and isinstance(items[0], _Block) and items[0].cache_control is None:
        return items[0].text
    return [_item_payload(item) for item in items]


def _can_merge_strings(left: list[_TurnItem], right: list[_TurnItem]) -> bool:
    return (
        len(left) == 1
        and len(right) == 1
        and isinstance(left[0], _Block)
        and isinstance(right[0], _Block)
        and left[0].cache_control is None
        and right[0].cache_control is None
        and not left[0].stable
        and not right[0].stable
    )


def _iter_prompt_blocks(
    system_blocks: list[_Block], turns: list[tuple[str, list[_TurnItem]]]
) -> list[_Block]:
    ordered: list[_Block] = list(system_blocks)
    for _role, items in turns:
        ordered.extend(item for item in items if isinstance(item, _Block))
    return ordered


def _json_arguments(raw: Any) -> dict[str, Any]:
    if raw is None or raw == "":
        return {}
    if isinstance(raw, dict):
        return raw
    if not isinstance(raw, str):
        raise UnsupportedRequestError("tool call arguments must be a JSON object string")
    try:
        parsed: Any = json.loads(raw)
    except ValueError as exc:
        raise UnsupportedRequestError("tool call arguments must be valid JSON") from exc
    if isinstance(parsed, dict):
        return parsed
    raise UnsupportedRequestError("tool call arguments must be a JSON object")


def _tool_use_of(call: Any) -> _ToolUse:
    if not isinstance(call, dict):
        raise UnsupportedRequestError("tool_calls entries must be objects")
    fn = call.get("function") if isinstance(call.get("function"), dict) else call
    name = str((fn or {}).get("name") or "").strip()
    if not name:
        raise UnsupportedRequestError("tool call is missing function.name")
    call_id = str(call.get("id") or name)
    return _ToolUse(id=call_id, name=name, input=_json_arguments((fn or {}).get("arguments")))


def _tool_result_content(content: Any) -> str:
    if content is None:
        return ""
    if isinstance(content, str):
        return content
    if isinstance(content, (dict, list)):
        return json.dumps(content, separators=(",", ":"))
    return str(content)


def _tool_result_of(msg: dict[str, Any]) -> _ToolResult:
    tool_use_id = str(msg.get("tool_call_id") or msg.get("id") or msg.get("name") or "").strip()
    if not tool_use_id:
        raise UnsupportedRequestError("tool message is missing tool_call_id")
    return _ToolResult(
        tool_use_id=tool_use_id,
        content=_tool_result_content(msg.get("content")),
        is_error=msg.get("is_error") is True,
    )


def _assistant_items(msg: dict[str, Any], message_cc: dict[str, str] | None) -> list[_TurnItem]:
    items: list[_TurnItem] = []
    content = msg.get("content")
    if content not in (None, ""):
        items.extend(_blocks_of(content, role="assistant", message_cc=message_cc))
    for call in msg.get("tool_calls") or ():
        items.append(_tool_use_of(call))
    fn = msg.get("function_call")
    if isinstance(fn, dict) and fn.get("name"):
        items.append(
            _tool_use_of({"id": fn.get("id") or fn.get("name"), "type": "function", "function": fn})
        )
    return items


def _function_schema(fn: Any) -> dict[str, Any]:
    if not isinstance(fn, dict):
        raise UnsupportedRequestError("tool function must be an object")
    name = str(fn.get("name") or "").strip()
    if not name:
        raise UnsupportedRequestError("tool function is missing name")
    schema = fn.get("parameters")
    if schema is None:
        schema = {"type": "object", "properties": {}}
    if not isinstance(schema, dict):
        raise UnsupportedRequestError("tool function parameters must be an object")
    out: dict[str, Any] = {"name": name, "input_schema": schema}
    description = fn.get("description")
    if isinstance(description, str) and description:
        out["description"] = description
    return out


def _tools_of(body: dict[str, Any]) -> list[dict[str, Any]] | None:
    raw = body.get("tools")
    if isinstance(raw, list) and raw:
        mapped: list[dict[str, Any]] = []
        for item in raw:
            if not isinstance(item, dict):
                raise UnsupportedRequestError("tools entries must be objects")
            kind = item.get("type")
            if kind not in (None, "function"):
                raise UnsupportedRequestError(f"tool type {kind!r} is not supported")
            fn = item.get("function") if "function" in item else item
            mapped.append(_function_schema(fn))
        return mapped
    functions = body.get("functions")
    if isinstance(functions, list) and functions:
        return [_function_schema(fn) for fn in functions]
    return None


def _tool_choice_of(choice: Any, *, parallel_tool_calls: Any) -> dict[str, Any]:
    mapped: dict[str, Any]
    if choice in (None, "auto"):
        mapped = {"type": "auto"}
    elif choice == "none":
        mapped = {"type": "none"}
    elif choice == "required":
        mapped = {"type": "any"}
    elif isinstance(choice, dict):
        kind = choice.get("type")
        if kind in (None, "function"):
            fn = choice.get("function") if isinstance(choice.get("function"), dict) else choice
            name = str((fn or {}).get("name") or "").strip()
            if not name:
                raise UnsupportedRequestError("tool_choice function is missing name")
            mapped = {"type": "tool", "name": name}
        elif kind == "auto":
            mapped = {"type": "auto"}
        elif kind == "none":
            mapped = {"type": "none"}
        elif kind in ("any", "required"):
            mapped = {"type": "any"}
        elif kind == "tool":
            name = str(choice.get("name") or "").strip()
            if not name:
                raise UnsupportedRequestError("tool_choice is missing name")
            mapped = {"type": "tool", "name": name}
        else:
            raise UnsupportedRequestError(f"tool_choice type {kind!r} is not supported")
    elif isinstance(choice, str) and choice:
        mapped = {"type": "tool", "name": choice}
    else:
        raise UnsupportedRequestError("tool_choice must be auto, none, required, or a function")
    if parallel_tool_calls is False and mapped.get("type") in ("auto", "any", "tool"):
        mapped["disable_parallel_tool_use"] = True
    return mapped


def _item_keeps_turn(item: _TurnItem) -> bool:
    if isinstance(item, _Block):
        return bool(item.text.strip() or item.cache_control)
    return True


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


def to_anthropic_body(
    body: dict[str, Any],
    *,
    default_model: str | None = None,
    trace: _CacheTrace | None = None,
) -> dict[str, Any]:
    """OpenAI chat body -> Anthropic Messages body. Raises ``UnsupportedRequestError``.

    Caller ``cache_control`` is kept. A default breakpoint is added only when
    ``OV_PROMPT_CACHE=1`` and the caller sent none. Never a top-level
    ``cache_control``: that would write the last (varying) block every call.
    """
    n = body.get("n")
    if isinstance(n, int) and n > 1:
        raise UnsupportedRequestError("n > 1 is not supported by the Anthropic adapter")

    tools = _tools_of(body)
    choice = body.get("tool_choice", body.get("function_call"))
    if choice is not None and tools is None:
        raise UnsupportedRequestError("tool_choice requires tools")

    system_blocks: list[_Block] = []
    turns: list[tuple[str, list[_TurnItem]]] = []

    def _append_turn(role: str, items: Sequence[_TurnItem]) -> None:
        kept = [item for item in items if _item_keeps_turn(item)]
        if not kept:
            return
        if turns and turns[-1][0] == role:
            prev = turns[-1][1]
            if _can_merge_strings(prev, kept):
                left = prev[0]
                right = kept[0]
                assert isinstance(left, _Block) and isinstance(right, _Block)
                prev[0] = _Block(left.text + "\n\n" + right.text)
            else:
                prev.extend(kept)
        else:
            turns.append((role, list(kept)))

    for msg in body.get("messages") or ():
        if not isinstance(msg, dict):
            raise UnsupportedRequestError("messages must be objects")
        role = msg.get("role")
        message_cc = _parse_cache_control(msg.get("cache_control"))
        if role in ("system", "developer"):
            blocks = _blocks_of(msg.get("content"), role=str(role), message_cc=message_cc)
            if any(block.text.strip() or block.cache_control for block in blocks):
                system_blocks.extend(blocks)
        elif role in ("tool", "function"):
            _append_turn("user", [_tool_result_of(msg)])
        elif role == "assistant":
            _append_turn("assistant", _assistant_items(msg, message_cc))
        elif role == "user":
            _append_turn("user", _blocks_of(msg.get("content"), role="user", message_cc=message_cc))
        else:
            raise UnsupportedRequestError(f"message role {role!r} is not supported")

    if not turns or turns[0][0] != "user":
        raise UnsupportedRequestError("the conversation must start with a non-empty user message")

    caller_marks = [b for b in _iter_prompt_blocks(system_blocks, turns) if b.cache_control]
    if not caller_marks and prompt_cache_enabled():
        applied = False
        first_blocks = turns[0][1]
        first = first_blocks[0]
        last = turns[-1][1][-1]
        if (
            isinstance(first, _Block)
            and isinstance(last, _Block)
            and first.stable
            and first is not last
        ):
            first.cache_control = {"type": "ephemeral"}
            applied = True
        if not applied and system_blocks:
            # The conversation always has a user turn, so a system block is never last.
            system_blocks[-1].cache_control = {"type": "ephemeral"}

    # JSON-mode instruction after the last system breakpoint so it does not
    # sit in the cached prefix.
    instruction = _json_instruction(body.get("response_format"))
    if instruction:
        system_blocks.append(_Block(instruction))

    marked = [b for b in _iter_prompt_blocks(system_blocks, turns) if b.cache_control]
    dropped = 0
    if len(marked) > MAX_CACHE_BREAKPOINTS:
        dropped = len(marked) - MAX_CACHE_BREAKPOINTS
        for block in marked[MAX_CACHE_BREAKPOINTS:]:
            block.cache_control = None
    if trace is not None:
        trace.cache_breakpoints_dropped = dropped

    model = str(body.get("model") or "").strip()
    if not model or model.lower() in ("auto", "default"):
        model = default_model or ESCALATION_DEFAULT_MODEL

    max_tokens = body.get("max_tokens") or body.get("max_completion_tokens") or DEFAULT_MAX_TOKENS
    out: dict[str, Any] = {
        "model": model,
        "max_tokens": int(max_tokens),
        "messages": [{"role": role, "content": _turn_content(blocks)} for role, blocks in turns],
    }
    if any(block.cache_control for block in system_blocks):
        out["system"] = [_block_payload(block) for block in system_blocks]
    else:
        texts = [block.text for block in system_blocks if block.text.strip()]
        if texts:
            out["system"] = "\n\n".join(texts)
    stop = body.get("stop")
    if isinstance(stop, str) and stop:
        out["stop_sequences"] = [stop]
    elif isinstance(stop, list) and stop:
        out["stop_sequences"] = [str(s) for s in stop if s]
    if tools is not None:
        out["tools"] = tools
        if choice is not None:
            out["tool_choice"] = _tool_choice_of(
                choice, parallel_tool_calls=body.get("parallel_tool_calls")
            )
        elif body.get("parallel_tool_calls") is False:
            out["tool_choice"] = _tool_choice_of("auto", parallel_tool_calls=False)
    if body.get("stream"):
        out["stream"] = True
    return out


# --------------------------------------------------------------------------
# response


def _strip_json(text: str) -> str:
    """Return the JSON text when it parses, with fences removed. Else unchanged."""
    candidate = text.strip()
    fenced = _FENCE.match(candidate)
    if fenced:
        candidate = fenced.group("body").strip()
    try:
        json.loads(candidate)
    except ValueError:
        return text
    return candidate


def _tool_calls_from_blocks(blocks: Any) -> list[dict[str, Any]]:
    calls: list[dict[str, Any]] = []
    for block in blocks if isinstance(blocks, list) else ():
        if not isinstance(block, dict) or block.get("type") != "tool_use":
            continue
        raw_input = block.get("input")
        payload = raw_input if isinstance(raw_input, dict) else {}
        arguments = json.dumps(payload, separators=(",", ":"))
        calls.append(
            {
                "id": str(block.get("id") or ""),
                "type": "function",
                "function": {
                    "name": str(block.get("name") or ""),
                    "arguments": arguments,
                },
            }
        )
    return calls


def _usage_from_anthropic(raw_usage: Any) -> tuple[dict[str, Any], int, int, int]:
    usage: dict[str, Any] = raw_usage if isinstance(raw_usage, dict) else {}
    input_tokens = int(usage.get("input_tokens") or 0)
    cache_write = int(usage.get("cache_creation_input_tokens") or 0)
    cache_read = int(usage.get("cache_read_input_tokens") or 0)
    prompt = input_tokens + cache_write + cache_read
    completion = int(usage.get("output_tokens") or 0)
    return (
        {
            "prompt_tokens": prompt,
            "completion_tokens": completion,
            "total_tokens": prompt + completion,
            "prompt_tokens_details": {"cached_tokens": cache_read},
            "cache_read_input_tokens": cache_read,
            "cache_creation_input_tokens": cache_write,
            "input_tokens_uncached": input_tokens,
        },
        prompt,
        completion,
        cache_read,
    )


def from_anthropic_response(
    payload: dict[str, Any], *, json_mode: bool = False, model: str | None = None
) -> dict[str, Any]:
    """Anthropic Messages response -> OpenAI chat.completion body."""
    blocks = payload.get("content")
    text = "".join(
        str(b.get("text") or "")
        for b in (blocks if isinstance(blocks, list) else ())
        if isinstance(b, dict) and b.get("type") == "text"
    )
    if json_mode:
        text = _strip_json(text)
    tool_calls = _tool_calls_from_blocks(blocks)
    message: dict[str, Any] = {
        "role": "assistant",
        "content": text if text else (None if tool_calls else ""),
    }
    if tool_calls:
        message["tool_calls"] = tool_calls
    mapped_usage, _prompt, _completion, _cache_read = _usage_from_anthropic(payload.get("usage"))
    stop_reason = str(payload.get("stop_reason") or "end_turn")
    finish = _FINISH_REASONS.get(stop_reason, "stop")
    return {
        "id": f"chatcmpl-{payload.get('id') or 'anthropic'}",
        "object": "chat.completion",
        "created": int(time.time()),
        "model": str(payload.get("model") or model or ""),
        "choices": [
            {
                "index": 0,
                "message": message,
                "finish_reason": finish,
            }
        ],
        "usage": mapped_usage,
    }


# --------------------------------------------------------------------------
# errors


def map_error(status: int, text: str, headers: Any = None) -> tuple[int, dict[str, Any]]:
    """Upstream HTTP error -> (status, OpenAI-style error body) the proxy can classify.

    The proxy's classifier keys on the status: 401/403 auth, 429 rate limit,
    404 and some 400s model unavailable, and only 408/500/502/503/504 are
    retryable. Anthropic's 529 (overloaded) is not on that list, so it is
    presented as 503. Any other 5xx becomes 502. The message is scrubbed.
    """
    if status == 529:
        out_status, kind = 503, "overloaded_error"
    elif status >= 500:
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
        "provider": "anthropic",
    }
    retry_after = _retry_after(headers)
    if retry_after is not None:
        error["retry_after_s"] = retry_after
    return out_status, {"error": error}


def _retry_after(headers: Any) -> int | None:
    if headers is None:
        return None
    try:
        raw = headers.get("retry-after")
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
            "type": "openvault_anthropic_unsupported",
            "provider": "anthropic",
        }
    }


def refusal_for(body: dict[str, Any]) -> tuple[int, dict[str, Any]] | None:
    """The typed 400 ``call`` would return for this body, or ``None`` if it maps.

    Lets the proxy refuse a hop this adapter cannot translate (images, ``n > 1``)
    before it takes a spend hold or touches the key. The hop walk records that
    400 in ``details`` and continues; it is not a request-level failure unless
    every hop was this skip.
    """
    try:
        to_anthropic_body(body)
    except UnsupportedRequestError as exc:
        return 400, _unsupported_body(str(exc))
    return None


# --------------------------------------------------------------------------
# streaming: Anthropic SSE -> OpenAI chat.completion.chunk


def _sse_data(obj: dict[str, Any]) -> bytes:
    return b"data: " + json.dumps(obj, separators=(",", ":")).encode("utf-8") + b"\n\n"


class AnthropicSseTranslator:
    """Byte-in, OpenAI SSE bytes-out. Used by ``call_stream`` and tests."""

    def __init__(self) -> None:
        self._buf = ""
        self._event: str | None = None
        self._data: str | None = None
        self._id = "chatcmpl-anthropic"
        self._model = ""
        self._created = int(time.time())
        self._role_sent = False
        self._tool_index: dict[int, int] = {}
        self._next_tool = 0
        self._finish: str | None = None
        self._input_tokens = 0
        self._output_tokens = 0
        self._cache_write = 0
        self._cache_read = 0
        self._done = False

    def feed(self, data: bytes) -> list[bytes]:
        self._buf += data.decode("utf-8", errors="replace")
        out: list[bytes] = []
        while True:
            nl = self._buf.find("\n")
            if nl < 0:
                break
            line = self._buf[:nl].rstrip("\r")
            self._buf = self._buf[nl + 1 :]
            out.extend(self._line(line))
        return out

    def finish(self) -> list[bytes]:
        out: list[bytes] = []
        if self._buf.strip():
            out.extend(self._line(self._buf.rstrip("\r")))
            self._buf = ""
        if self._data is not None or self._event is not None:
            out.extend(self._dispatch())
        if not self._done:
            out.extend(self._close())
        return out

    def _line(self, line: str) -> list[bytes]:
        if line == "":
            return self._dispatch()
        if line.startswith(":"):
            return []
        if line.startswith("event:"):
            self._event = line[6:].strip()
            return []
        if line.startswith("data:"):
            piece = line[5:].lstrip()
            self._data = piece if self._data is None else self._data + "\n" + piece
        return []

    def _chunk(self, delta: dict[str, Any], *, finish_reason: str | None = None) -> bytes:
        return _sse_data(
            {
                "id": self._id,
                "object": "chat.completion.chunk",
                "created": self._created,
                "model": self._model,
                "choices": [{"index": 0, "delta": delta, "finish_reason": finish_reason}],
            }
        )

    def _usage_chunk(self) -> bytes:
        mapped, _prompt, _completion, _cache = _usage_from_anthropic(
            {
                "input_tokens": self._input_tokens,
                "output_tokens": self._output_tokens,
                "cache_creation_input_tokens": self._cache_write,
                "cache_read_input_tokens": self._cache_read,
            }
        )
        return _sse_data(
            {
                "id": self._id,
                "object": "chat.completion.chunk",
                "created": self._created,
                "model": self._model,
                "choices": [],
                "usage": mapped,
            }
        )

    def _close(self) -> list[bytes]:
        if self._done:
            return []
        self._done = True
        out: list[bytes] = []
        if not self._role_sent:
            out.append(self._chunk({"role": "assistant"}))
            self._role_sent = True
        out.append(self._chunk({}, finish_reason=self._finish or "stop"))
        out.append(self._usage_chunk())
        out.append(b"data: [DONE]\n\n")
        return out

    def _note_usage(self, usage: Any) -> None:
        if not isinstance(usage, dict):
            return
        if "input_tokens" in usage:
            self._input_tokens = int(usage.get("input_tokens") or 0)
        if "output_tokens" in usage:
            self._output_tokens = int(usage.get("output_tokens") or 0)
        if "cache_creation_input_tokens" in usage:
            self._cache_write = int(usage.get("cache_creation_input_tokens") or 0)
        if "cache_read_input_tokens" in usage:
            self._cache_read = int(usage.get("cache_read_input_tokens") or 0)

    def _dispatch(self) -> list[bytes]:
        event = self._event
        data = self._data
        self._event = None
        self._data = None
        if not data or data.strip() == "[DONE]":
            return self._close() if data and data.strip() == "[DONE]" else []
        try:
            payload = json.loads(data)
        except ValueError:
            return []
        if not isinstance(payload, dict):
            return []
        kind = str(payload.get("type") or event or "")
        if kind == "message_start":
            return self._on_message_start(payload)
        if kind == "content_block_start":
            return self._on_block_start(payload)
        if kind == "content_block_delta":
            return self._on_block_delta(payload)
        if kind == "message_delta":
            raw_delta = payload.get("delta")
            delta = raw_delta if isinstance(raw_delta, dict) else {}
            stop = delta.get("stop_reason")
            if stop:
                self._finish = _FINISH_REASONS.get(str(stop), "stop")
            self._note_usage(payload.get("usage"))
            return []
        if kind in ("message_stop", "content_block_stop"):
            return self._close() if kind == "message_stop" else []
        return []

    def _on_message_start(self, payload: dict[str, Any]) -> list[bytes]:
        raw_msg = payload.get("message")
        msg: dict[str, Any] = raw_msg if isinstance(raw_msg, dict) else {}
        raw_id = str(msg.get("id") or "anthropic")
        self._id = f"chatcmpl-{raw_id}"
        self._model = str(msg.get("model") or "")
        self._note_usage(msg.get("usage"))
        self._role_sent = True
        return [self._chunk({"role": "assistant", "content": ""})]

    def _on_block_start(self, payload: dict[str, Any]) -> list[bytes]:
        index = int(payload.get("index") or 0)
        raw_block = payload.get("content_block")
        block = raw_block if isinstance(raw_block, dict) else {}
        if block.get("type") != "tool_use":
            return []
        tool_i = self._next_tool
        self._next_tool += 1
        self._tool_index[index] = tool_i
        raw_input = block.get("input")
        arguments = ""
        if isinstance(raw_input, dict) and raw_input:
            arguments = json.dumps(raw_input, separators=(",", ":"))
        return [
            self._chunk(
                {
                    "content": None,
                    "tool_calls": [
                        {
                            "index": tool_i,
                            "id": str(block.get("id") or ""),
                            "type": "function",
                            "function": {
                                "name": str(block.get("name") or ""),
                                "arguments": arguments,
                            },
                        }
                    ],
                }
            )
        ]

    def _on_block_delta(self, payload: dict[str, Any]) -> list[bytes]:
        index = int(payload.get("index") or 0)
        raw_delta = payload.get("delta")
        delta = raw_delta if isinstance(raw_delta, dict) else {}
        dtype = delta.get("type")
        if dtype == "text_delta":
            text = str(delta.get("text") or "")
            if not text:
                return []
            return [self._chunk({"content": text})]
        if dtype == "input_json_delta":
            tool_i = self._tool_index.get(index)
            if tool_i is None:
                return []
            partial = str(delta.get("partial_json") or "")
            return [
                self._chunk({"tool_calls": [{"index": tool_i, "function": {"arguments": partial}}]})
            ]
        return []


# --------------------------------------------------------------------------
# call


async def call(
    client: httpx.AsyncClient,
    key: KeyHandle,
    body: dict[str, Any],
    *,
    default_model: str | None = None,
    url: str = ANTHROPIC_MESSAGES_URL,
    timeout: float = 120.0,
    trace: _CacheTrace | None = None,
) -> tuple[int, dict[str, Any]]:
    """Send one OpenAI-shaped chat body through Anthropic. Returns (status, body).

    HTTP failures come back as ``map_error`` output, not exceptions. Transport
    errors (timeout, connect) propagate as the ``httpx`` exceptions the proxy
    already catches around its other hops; they carry the URL, never headers.
    """
    try:
        payload = to_anthropic_body(body, default_model=default_model, trace=trace)
    except UnsupportedRequestError as exc:
        return 400, _unsupported_body(str(exc))
    payload.pop("stream", None)

    headers = {
        "x-api-key": key(),
        "anthropic-version": ANTHROPIC_VERSION,
        "content-type": "application/json",
    }
    resp = await client.post(url, json=payload, headers=headers, timeout=timeout)
    request_id = resp.headers.get("request-id")
    if resp.status_code >= 400:
        status, err = map_error(resp.status_code, resp.text, resp.headers)
        log.warning(
            "openvault_anthropic_error",
            status=resp.status_code,
            mapped=status,
            model=payload["model"],
            request_id=request_id,
        )
        return status, err
    try:
        data = resp.json()
    except ValueError:
        return 502, {
            "error": {
                "message": "anthropic returned a non-JSON body",
                "type": "api_error",
                "provider": "anthropic",
            }
        }
    log.info("openvault_anthropic_ok", model=payload["model"], request_id=request_id)
    return 200, from_anthropic_response(data, json_mode=wants_json(body), model=payload["model"])


async def call_stream(
    client: httpx.AsyncClient,
    key: KeyHandle,
    body: dict[str, Any],
    *,
    default_model: str | None = None,
    url: str = ANTHROPIC_MESSAGES_URL,
    timeout: float = 120.0,
    trace: _CacheTrace | None = None,
) -> tuple[int, dict[str, Any] | AsyncIterator[bytes]]:
    """Send one streaming OpenAI-shaped chat body through Anthropic.

    On success returns ``(200, async_iterator[bytes])`` of OpenAI SSE chunks.
    On a typed refusal or mapped upstream error returns ``(status, error body)``.
    The key is revealed only while building the request header.
    """
    try:
        payload = to_anthropic_body(body, default_model=default_model, trace=trace)
    except UnsupportedRequestError as exc:
        return 400, _unsupported_body(str(exc))
    payload["stream"] = True

    headers = {
        "x-api-key": key(),
        "anthropic-version": ANTHROPIC_VERSION,
        "content-type": "application/json",
        "accept": "text/event-stream",
    }
    req = client.build_request("POST", url, json=payload, headers=headers, timeout=timeout)
    resp = await client.send(req, stream=True)
    request_id = resp.headers.get("request-id")
    if resp.status_code >= 400:
        raw = await resp.aread()
        await resp.aclose()
        status, err = map_error(
            resp.status_code, raw.decode("utf-8", errors="replace"), resp.headers
        )
        log.warning(
            "openvault_anthropic_error",
            status=resp.status_code,
            mapped=status,
            model=payload["model"],
            request_id=request_id,
        )
        return status, err

    log.info("openvault_anthropic_stream_ok", model=payload["model"], request_id=request_id)
    translator = AnthropicSseTranslator()

    async def _bytes() -> AsyncIterator[bytes]:
        try:
            async for chunk in resp.aiter_bytes():
                for piece in translator.feed(chunk):
                    yield piece
            for piece in translator.finish():
                yield piece
        finally:
            await resp.aclose()

    return 200, _bytes()
