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
* Tools (OpenVault#230). ``tools`` of ``type: function`` become Anthropic
  ``tools`` (``parameters`` -> ``input_schema``). ``tool_choice`` ``auto`` and
  ``none`` map; ``parallel_tool_calls: false`` sets ``disable_parallel_tool_use``.
  Assistant ``tool_calls`` become ``tool_use`` blocks (arguments must be a JSON
  object). ``role: tool`` messages become ``tool_result`` blocks in the next
  user turn. A ``tool_use`` reply comes back as ``message.tool_calls`` with
  ``finish_reason: tool_calls``. Legacy ``functions`` / ``function_call``,
  non-function tool types, and tool history with no ``tools`` raise
  ``UnsupportedRequestError``.
* A forced ``tool_choice`` (``required`` or a named function) raises
  ``UnsupportedRequestError`` unless ``OV_CLAUDE_STREAM=1``. The Claude docs
  ("Define tools" > "Forcing tool use") list current models that answer
  ``any`` / ``tool`` with a 400 whatever the thinking setting, and name the
  alternative: send ``auto`` and ask for the tool in a user message. With the
  flag on that is done for every model: ``tool_choice`` goes out as ``auto``
  and one sentence asking for the tool (or one of the tools) is added to the
  last user turn, after every cache mark. The tool list, system and marks are
  unchanged. The model can still answer without the tool; that answer is
  returned as it is.
* Images, ``stream`` and ``n > 1`` raise ``UnsupportedRequestError``. ``call``
  turns that into a typed 400; the proxy skips the hop and keeps walking.
  With ``OV_CLAUDE_STREAM=1`` a streamed request is built by
  ``to_anthropic_stream_body`` instead, and ``anthropic_stream`` translates
  the events back. In JSON mode a stream passes the text as written: code
  fences cannot be stripped without holding the answer back.
  Image parts are refused rather than silently dropped, for the reason
  ``proxy._is_multimodal`` documents.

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
from collections.abc import Callable
from dataclasses import dataclass
from typing import Any, Protocol

import httpx
import structlog

from openmw.openvault.vault.anthropic_stream import finish_reason_for, openai_usage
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

_FENCE = re.compile(r"^\s*```[A-Za-z0-9_-]*\s*\n(?P<body>.*?)\n?```\s*$", re.DOTALL)

#: Exact digit ``1`` only. Any other value leaves the body byte-identical when
#: the caller sent no cache_control. Caller-sent breakpoints are always kept.
PROMPT_CACHE_ENV = "OV_PROMPT_CACHE"
MAX_CACHE_BREAKPOINTS = 4
STABLE_PART_KEY = "x-openvault-stable"


def prompt_cache_enabled() -> bool:
    """True only when ``OV_PROMPT_CACHE`` is exactly ``1``."""
    return os.environ.get(PROMPT_CACHE_ENV, "") == "1"


#: Exact digit ``1`` only. Streams and forced tools reach a paid hop, so off
#: is the default and any other value keeps today's skip.
CLAUDE_STREAM_ENV = "OV_CLAUDE_STREAM"


def claude_stream_enabled() -> bool:
    """True only when ``OV_CLAUDE_STREAM`` is exactly ``1``."""
    return os.environ.get(CLAUDE_STREAM_ENV, "") == "1"


class UnsupportedRequestError(ValueError):
    """The OpenAI body uses something this adapter will not translate."""


# --------------------------------------------------------------------------
# request


@dataclass
class _Block:
    text: str
    cache_control: dict[str, str] | None = None
    stable: bool = False
    # A non-text content block (tool_use / tool_result), sent as-is. ``text``
    # is unused when set.
    raw: dict[str, Any] | None = None


def _has_body(block: _Block) -> bool:
    return block.raw is not None or bool(block.text.strip())


# --------------------------------------------------------------------------
# tools (OpenVault#230)


def _tools_payload(body: dict[str, Any]) -> list[dict[str, Any]]:
    """OpenAI ``tools`` -> Anthropic ``tools``. Only ``type: function`` maps."""
    if body.get("functions") or body.get("function_call"):
        raise UnsupportedRequestError(
            "legacy functions / function_call are not supported by the Anthropic adapter"
        )
    raw = body.get("tools")
    if raw is None:
        return []
    if not isinstance(raw, list):
        raise UnsupportedRequestError("tools must be a list")
    out: list[dict[str, Any]] = []
    for tool in raw:
        if not isinstance(tool, dict) or tool.get("type") != "function":
            kind = tool.get("type") if isinstance(tool, dict) else type(tool).__name__
            raise UnsupportedRequestError(f"tool type {kind!r} is not supported")
        fn = tool.get("function")
        if not isinstance(fn, dict):
            raise UnsupportedRequestError("a function tool needs a function object")
        name = fn.get("name")
        if not isinstance(name, str) or not name:
            raise UnsupportedRequestError("a function tool needs a name")
        params = fn.get("parameters")
        if params is None:
            params = {"type": "object", "properties": {}}
        if not isinstance(params, dict):
            raise UnsupportedRequestError(f"tool {name!r} parameters must be an object")
        item: dict[str, Any] = {"name": name, "input_schema": params}
        description = fn.get("description")
        if isinstance(description, str) and description:
            item["description"] = description
        out.append(item)
    return out


def _tool_choice_payload(
    body: dict[str, Any], *, tools: list[dict[str, Any]]
) -> tuple[dict[str, Any] | None, str | None]:
    """OpenAI ``tool_choice`` / ``parallel_tool_calls`` -> Anthropic ``tool_choice``.

    Returns ``(tool_choice, ask)``. ``auto`` and ``none`` map. ``required`` and
    a named function would be Anthropic ``any`` / ``tool``, a 400 on current
    Claude models. Flag off they raise and the proxy skips this hop. With
    ``OV_CLAUDE_STREAM=1`` they go out as ``auto`` and ``ask`` is the sentence
    to add to the last user turn.
    """
    choice = body.get("tool_choice")
    parallel = body.get("parallel_tool_calls")
    if choice is None and parallel is not False:
        return None, None
    if not tools:
        raise UnsupportedRequestError("tool_choice without tools is not supported")
    ask: str | None = None
    if choice is None or choice == "auto":
        out: dict[str, Any] = {"type": "auto"}
    elif choice == "none":
        out = {"type": "none"}
    elif choice == "required" or isinstance(choice, dict):
        if not claude_stream_enabled():
            raise UnsupportedRequestError(
                "a forced tool_choice is not supported by the Anthropic adapter"
            )
        ask = _forced_tool_ask(choice, tools)
        out = {"type": "auto"}
    else:
        raise UnsupportedRequestError(f"tool_choice {choice!r} is not supported")
    if parallel is False and out["type"] == "auto":
        out["disable_parallel_tool_use"] = True
    return out, ask


def _forced_tool_ask(choice: Any, tools: list[dict[str, Any]]) -> str:
    """The sentence that asks for the forced tool, after the Claude docs' alternative."""
    if choice == "required":
        return "Use one of the provided tools in your response."
    fn = choice.get("function") if choice.get("type") == "function" else None
    name = fn.get("name") if isinstance(fn, dict) else None
    if not isinstance(name, str) or not name:
        raise UnsupportedRequestError("a named tool_choice needs type function and a name")
    if all(tool["name"] != name for tool in tools):
        raise UnsupportedRequestError(f"tool_choice names {name!r}, which is not in tools")
    return f"Use the {name} tool in your response."


def forced_tool_asked(body: dict[str, Any]) -> bool:
    """True when a forced ``tool_choice`` in this body went out as ``auto`` plus a request.

    The proxy stamps ``X-OV-Tool-Choice: asked`` on an answer this hop served
    for such a body, because the service cannot be forced.
    """
    choice = body.get("tool_choice")
    return claude_stream_enabled() and (choice == "required" or isinstance(choice, dict))


def _tool_use_blocks(tool_calls: Any) -> list[_Block]:
    """Assistant ``tool_calls`` -> ``tool_use`` blocks. Arguments must be a JSON object."""
    if not isinstance(tool_calls, list):
        raise UnsupportedRequestError("tool_calls must be a list")
    out: list[_Block] = []
    for call in tool_calls:
        if not isinstance(call, dict) or call.get("type", "function") != "function":
            raise UnsupportedRequestError("only function tool_calls are supported")
        fn = call.get("function")
        call_id = call.get("id")
        if not isinstance(fn, dict):
            raise UnsupportedRequestError("a tool_call needs a function object")
        name = fn.get("name")
        if not isinstance(call_id, str) or not call_id or not isinstance(name, str) or not name:
            raise UnsupportedRequestError("a tool_call needs an id and a function name")
        arguments = fn.get("arguments")
        if arguments is None or (isinstance(arguments, str) and not arguments.strip()):
            parsed: Any = {}
        elif isinstance(arguments, str):
            try:
                parsed = json.loads(arguments)
            except ValueError as exc:
                raise UnsupportedRequestError(
                    f"tool_call {call_id!r} arguments are not valid JSON"
                ) from exc
        else:
            parsed = arguments
        if not isinstance(parsed, dict):
            raise UnsupportedRequestError(f"tool_call {call_id!r} arguments must be an object")
        out.append(
            _Block("", raw={"type": "tool_use", "id": call_id, "name": name, "input": parsed})
        )
    return out


def _tool_result_block(msg: dict[str, Any], message_cc: dict[str, str] | None) -> _Block:
    """One ``role: tool`` message -> a ``tool_result`` block for the next user turn."""
    call_id = msg.get("tool_call_id")
    if not isinstance(call_id, str) or not call_id:
        raise UnsupportedRequestError("a tool message needs a tool_call_id")
    text = _text_of(msg.get("content"), role="tool")
    raw: dict[str, Any] = {"type": "tool_result", "tool_use_id": call_id, "content": text}
    return _Block("", cache_control=message_cc, raw=raw)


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
    item: dict[str, Any] = (
        dict(block.raw) if block.raw is not None else {"type": "text", "text": block.text}
    )
    if block.cache_control is not None:
        item["cache_control"] = dict(block.cache_control)
    return item


def _turn_content(blocks: list[_Block]) -> Any:
    if len(blocks) == 1 and blocks[0].cache_control is None and blocks[0].raw is None:
        return blocks[0].text
    return [_block_payload(block) for block in blocks]


def _can_merge_strings(left: list[_Block], right: list[_Block]) -> bool:
    return (
        len(left) == 1
        and len(right) == 1
        and left[0].raw is None
        and right[0].raw is None
        and left[0].cache_control is None
        and right[0].cache_control is None
        and not left[0].stable
        and not right[0].stable
    )


def _iter_prompt_blocks(
    system_blocks: list[_Block], turns: list[tuple[str, list[_Block]]]
) -> list[_Block]:
    ordered: list[_Block] = list(system_blocks)
    for _role, blocks in turns:
        ordered.extend(blocks)
    return ordered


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
    if body.get("stream"):
        raise UnsupportedRequestError("stream is not supported by the Anthropic adapter yet")
    n = body.get("n")
    if isinstance(n, int) and n > 1:
        raise UnsupportedRequestError("n > 1 is not supported by the Anthropic adapter")
    tools = _tools_payload(body)
    tool_choice, ask = _tool_choice_payload(body, tools=tools)

    system_blocks: list[_Block] = []
    turns: list[tuple[str, list[_Block]]] = []
    tool_history = False
    for msg in body.get("messages") or ():
        if not isinstance(msg, dict):
            raise UnsupportedRequestError("messages must be objects")
        role = msg.get("role")
        if role == "function" or msg.get("function_call"):
            raise UnsupportedRequestError(
                "legacy function messages are not supported by the Anthropic adapter"
            )
        message_cc = _parse_cache_control(msg.get("cache_control"))
        if role == "tool":
            # Tool results ride in the next user turn, in message order.
            tool_history = True
            result = _tool_result_block(msg, message_cc)
            if turns and turns[-1][0] == "user":
                turns[-1][1].append(result)
            else:
                turns.append(("user", [result]))
            continue
        tool_calls = msg.get("tool_calls")
        if tool_calls and role != "assistant":
            raise UnsupportedRequestError(f"{role} messages cannot carry tool_calls")
        blocks = _blocks_of(msg.get("content"), role=str(role), message_cc=message_cc)
        if tool_calls:
            tool_history = True
            # Anthropic refuses an empty text block, and a tool-calling turn
            # usually has null content.
            uses = _tool_use_blocks(tool_calls)
            kept = [block for block in blocks if block.text.strip()]
            if not kept and message_cc is not None:
                uses[-1].cache_control = message_cc
            blocks = kept + uses
        if role in ("system", "developer"):
            if any(block.text.strip() or block.cache_control for block in blocks):
                system_blocks.extend(blocks)
        elif role in ("user", "assistant"):
            if not any(_has_body(block) for block in blocks):
                continue
            if turns and turns[-1][0] == role:
                prev = turns[-1][1]
                if _can_merge_strings(prev, blocks):
                    prev[0] = _Block(prev[0].text + "\n\n" + blocks[0].text)
                else:
                    prev.extend(blocks)
            else:
                turns.append((str(role), list(blocks)))
        else:
            raise UnsupportedRequestError(f"message role {role!r} is not supported")

    if not turns or turns[0][0] != "user":
        raise UnsupportedRequestError("the conversation must start with a non-empty user message")
    if tool_history and not tools:
        # Anthropic rejects tool_use / tool_result blocks with no tools defined.
        raise UnsupportedRequestError("tool calls or results in messages need tools")

    caller_marks = [b for b in _iter_prompt_blocks(system_blocks, turns) if b.cache_control]
    if not caller_marks and prompt_cache_enabled():
        applied = False
        first_blocks = turns[0][1]
        first = first_blocks[0]
        last = turns[-1][1][-1]
        if first.stable and first is not last:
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

    if ask is not None:
        # After every cache mark is final, so the marked prefix is unchanged.
        _append_ask(turns, ask)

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
    if tools:
        out["tools"] = tools
    if tool_choice is not None:
        out["tool_choice"] = tool_choice
    return out


def _append_ask(turns: list[tuple[str, list[_Block]]], ask: str) -> None:
    """Add the forced-tool sentence to the last user turn. Marks and raw blocks stay."""
    role, blocks = turns[-1]
    if role != "user":
        raise UnsupportedRequestError(
            "a forced tool_choice needs the conversation to end with a user turn"
        )
    last = blocks[-1]
    if len(blocks) == 1 and last.raw is None and last.cache_control is None:
        blocks[0] = _Block(last.text + "\n\n" + ask, stable=last.stable)
    else:
        blocks.append(_Block(ask))


def to_anthropic_stream_body(
    body: dict[str, Any],
    *,
    default_model: str | None = None,
    trace: _CacheTrace | None = None,
) -> dict[str, Any]:
    """The Messages body for a streamed request. Raises ``UnsupportedRequestError``.

    Same translation as ``to_anthropic_body``, plus ``stream: true``. Flag off
    it refuses with today's reason. ``stream_options`` has no Messages field:
    usage always streams, and the translator writes the OpenAI usage frame
    when the hop body asked for it.
    """
    if not claude_stream_enabled():
        raise UnsupportedRequestError("stream is not supported by the Anthropic adapter yet")
    plain = {k: v for k, v in body.items() if k not in ("stream", "stream_options")}
    out = to_anthropic_body(plain, default_model=default_model, trace=trace)
    out["stream"] = True
    return out


def stream_refusal_for(body: dict[str, Any]) -> tuple[int, dict[str, Any]] | None:
    """``refusal_for`` for a streamed request: the typed 400, or None if it maps."""
    try:
        to_anthropic_stream_body(body)
    except UnsupportedRequestError as exc:
        return 400, _unsupported_body(str(exc))
    return None


def stream_request(
    client: httpx.AsyncClient,
    key: KeyHandle,
    body: dict[str, Any],
    *,
    default_model: str | None = None,
    url: str = ANTHROPIC_MESSAGES_URL,
    trace: _CacheTrace | None = None,
) -> httpx.Request:
    """The streamed Messages request. The key is revealed only into its header.

    The proxy sends it with ``stream=True`` and feeds the body to
    ``anthropic_stream.AnthropicStreamTranslator``.
    """
    payload = to_anthropic_stream_body(body, default_model=default_model, trace=trace)
    headers = {
        "x-api-key": key(),
        "anthropic-version": ANTHROPIC_VERSION,
        "content-type": "application/json",
        "accept": "text/event-stream",
    }
    return client.build_request("POST", url, json=payload, headers=headers)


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
    tool_calls = [
        {
            "id": str(b.get("id") or ""),
            "type": "function",
            "function": {
                "name": str(b.get("name") or ""),
                "arguments": json.dumps(
                    b.get("input") if isinstance(b.get("input"), dict) else {},
                    separators=(",", ":"),
                ),
            },
        }
        for b in (blocks if isinstance(blocks, list) else ())
        if isinstance(b, dict) and b.get("type") == "tool_use"
    ]
    message: dict[str, Any] = {"role": "assistant", "content": text}
    if tool_calls:
        message["tool_calls"] = tool_calls
        if not text:
            message["content"] = None
    raw_usage = payload.get("usage")
    usage: dict[str, Any] = raw_usage if isinstance(raw_usage, dict) else {}
    stop_reason = str(payload.get("stop_reason") or "end_turn")
    return {
        "id": f"chatcmpl-{payload.get('id') or 'anthropic'}",
        "object": "chat.completion",
        "created": int(time.time()),
        "model": str(payload.get("model") or model or ""),
        "choices": [
            {
                "index": 0,
                "message": message,
                "finish_reason": finish_reason_for(stop_reason),
            }
        ],
        "usage": openai_usage(usage),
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

    Lets the non-streaming proxy path skip a hop this adapter cannot translate
    (forced tool_choice, images, ``n > 1``) before it takes a spend hold or
    touches the key. A stream request never gets here: the stream path skips
    the anthropic hop and keeps walking.
    """
    try:
        to_anthropic_body(body)
    except UnsupportedRequestError as exc:
        return 400, _unsupported_body(str(exc))
    return None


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
