"""Anthropic Messages SSE -> OpenAI ``chat.completion.chunk`` SSE (OpenVault#230).

One translator per streamed answer. No network, no key, no logging of text:
the proxy feeds it the upstream bytes as they arrive and forwards what it
returns at once. Nothing is collected first.

Frames, in the order an OpenAI-shaped service sends them:

1. ``message_start`` -> the role frame (``delta: {role: assistant, content: ""}``).
2. ``text_delta`` -> a ``content`` piece, as it comes.
3. ``content_block_start`` of a ``tool_use`` -> one frame with the call's
   ``index``, ``id``, ``type`` and ``name``, arguments ``""``. Each
   ``input_json_delta`` -> an ``arguments`` piece under the same index. A call
   whose input never streamed gets ``"{}"`` at its ``content_block_stop``, so the
   pieces put together equal ``from_anthropic_response``'s arguments.
4. ``message_stop`` -> one ``finish_reason`` frame (same mapping as the
   non-streamed answer: ``max_tokens`` -> ``length``, ``refusal`` ->
   ``content_filter``, ``tool_use`` -> ``tool_calls``), then the usage frame
   when ``include_usage`` was asked (the proxy asks for it whenever a cap holds
   money) and the stream reported its final usage, then ``data: [DONE]``. A
   stream with no final usage sends no usage frame: the ledger then bills the
   held worst case, flagged estimated, never a zero it did not measure.

``ping``, any unknown event type, thinking blocks and their deltas
(``thinking_delta``, ``signature_delta``) produce nothing: thinking is never
passed on. Bytes are split on newlines before they are decoded, so a
multi-byte character cut across two upstream chunks is joined before it is
read.

An ``error`` event, or a stream that ends before ``message_stop``, sets
``failure``. So does an error inside the translator itself
(``FAILURE_INTERNAL``): ``feed`` and ``finish`` never raise, so the proxy's
failure path, and with it the release of the hold, always runs.
The translator does not write an error frame of its own: the
proxy owns the broken-stream frame, and before the first word it walks on to
the next hop instead.
"""

from __future__ import annotations

import json
import time
from typing import Any

_FINISH_REASONS: dict[str, str] = {
    "end_turn": "stop",
    "stop_sequence": "stop",
    "pause_turn": "stop",
    "max_tokens": "length",
    "model_context_window_exceeded": "length",
    "tool_use": "tool_calls",
    "refusal": "content_filter",
}


def finish_reason_for(stop_reason: str) -> str:
    """Anthropic ``stop_reason`` -> OpenAI ``finish_reason``. Unknown is ``stop``.

    Shared with ``anthropic_messages.from_anthropic_response``, so a streamed
    and a plain answer end the same way.
    """
    return _FINISH_REASONS.get(stop_reason, "stop")


def openai_usage(usage: dict[str, Any]) -> dict[str, Any]:
    """Anthropic usage counts -> the OpenAI usage block the proxy bills from.

    Shared with the answer not streamed. ``prompt_tokens`` counts fresh input
    plus cache writes and reads; the split rides alongside so cost is exact.
    """
    input_tokens = int(usage.get("input_tokens") or 0)
    cache_write = int(usage.get("cache_creation_input_tokens") or 0)
    cache_read = int(usage.get("cache_read_input_tokens") or 0)
    prompt = input_tokens + cache_write + cache_read
    completion = int(usage.get("output_tokens") or 0)
    return {
        "prompt_tokens": prompt,
        "completion_tokens": completion,
        "total_tokens": prompt + completion,
        "prompt_tokens_details": {"cached_tokens": cache_read},
        "cache_read_input_tokens": cache_read,
        "cache_creation_input_tokens": cache_write,
        "input_tokens_uncached": input_tokens,
    }


#: ``failure`` when the upstream ended (EOF) before ``message_stop``.
FAILURE_CUT = "stream_cut"
#: ``failure`` when a complete event was not readable JSON.
FAILURE_MALFORMED = "malformed_event"
#: ``failure`` when the translator itself raised. No stream text is kept.
FAILURE_INTERNAL = "translator_error"

# Anthropic error event types -> the HTTP status the same error has before the
# headers (errors doc). ``map_error`` then turns that into what the walk reads.
_ERROR_STATUS: dict[str, int] = {
    "invalid_request_error": 400,
    "authentication_error": 401,
    "billing_error": 402,
    "permission_error": 403,
    "not_found_error": 404,
    "request_too_large": 413,
    "rate_limit_error": 429,
    "api_error": 500,
    "timeout_error": 504,
    "overloaded_error": 529,
}


class AnthropicStreamBrokenError(Exception):
    """The upstream stream failed after the caller already got frames."""


def error_status_for(error_type: str) -> int:
    """Upstream HTTP status for an in-stream ``error`` event type. Unknown is 500."""
    return _ERROR_STATUS.get(error_type, 500)


def _frame(obj: dict[str, Any]) -> bytes:
    # ASCII escapes: a lone surrogate (half an emoji) has no UTF-8 encoding.
    return b"data: " + json.dumps(obj, separators=(",", ":")).encode() + b"\n\n"


def _is_count(value: object) -> bool:
    return isinstance(value, int) and not isinstance(value, bool)


class AnthropicStreamTranslator:
    """Feed Anthropic SSE bytes; get OpenAI chunk SSE bytes back."""

    def __init__(self, *, model: str, include_usage: bool, created: int | None = None) -> None:
        self._model = model
        self._include_usage = include_usage
        self._created = int(time.time()) if created is None else created
        self._id = "chatcmpl-anthropic"
        self._carry = b""
        self._data: list[bytes] = []
        self._role_sent = False
        #: Anthropic content block index -> ("text",) | ("tool", openai_index, args_sent)
        self._blocks: dict[int, list[Any]] = {}
        self._tools = 0
        self._stop_reason: str | None = None
        self._usage: dict[str, int] = {}
        #: A ``message_delta`` carried ``output_tokens``: the final output count.
        self._final_output = False
        self._started = False
        #: A frame past the role frame went out: a text piece, a tool call, or the end.
        self.visible = False
        #: ``message_stop`` was read and ``[DONE]`` written.
        self.completed = False
        #: Why the stream cannot complete: an upstream error type, ``FAILURE_CUT``
        #: or ``FAILURE_MALFORMED``. None while the stream is healthy.
        self.failure: str | None = None
        #: Set with ``failure`` when it came from an ``error`` event.
        self.error_event = False

    # -- input ---------------------------------------------------------------

    def feed(self, data: bytes) -> bytes:
        """Translate what arrived. Returns the OpenAI SSE bytes for it, maybe ``b""``.

        Never raises: an error inside sets ``failure`` to ``FAILURE_INTERNAL``
        and returns the whole frames made before it, so ``visible`` stays exact.
        """
        if self._closed() or not data:
            return b""
        out: list[bytes] = []
        try:
            lines = (self._carry + data).split(b"\n")
            self._carry = lines.pop()
            for line in lines:
                self._line(line, out)
                if self._closed():
                    break
        except Exception:
            self._internal_failure()
        return b"".join(out)

    def finish(self) -> bytes:
        """The upstream body ended. Flush a last unterminated event, then judge.

        Never raises, like ``feed``.
        """
        out: list[bytes] = []
        try:
            if not self._closed():
                if self._carry:
                    self._line(self._carry, out)
                    self._carry = b""
                if self._data and not self._closed():
                    self._dispatch(out, at_eof=True)
        except Exception:
            self._internal_failure()
        if not self._closed():
            self.failure = FAILURE_CUT
        return b"".join(out)

    def usage(self) -> dict[str, Any]:
        """OpenAI-shaped usage from what the stream has reported so far."""
        return openai_usage(self._usage)

    def final_usage(self) -> dict[str, Any] | None:
        """The usage to bill from, or None when the stream never reported all of it.

        Final means the input count and a ``message_delta`` output count were
        both read. ``message_start`` carries a start value for ``output_tokens``,
        not what was generated, so on its own it is not final.
        """
        if not self._final_output or "input_tokens" not in self._usage:
            return None
        return self.usage()

    @property
    def started(self) -> bool:
        """``message_start`` was read: the service took the work on."""
        return self._started

    def _internal_failure(self) -> None:
        # The bytes may hold request or answer text: nothing of them is kept.
        if self.failure is None:
            self.failure = FAILURE_INTERNAL
        self._data = []
        self._carry = b""

    def _closed(self) -> bool:
        return self.completed or self.failure is not None

    def _line(self, raw: bytes, out: list[bytes]) -> None:
        line = raw[:-1] if raw.endswith(b"\r") else raw
        if not line:
            if self._data:
                self._dispatch(out)
            return
        if line.startswith(b":"):
            return  # SSE comment
        field, _, value = line.partition(b":")
        if value.startswith(b" "):
            value = value[1:]
        if field == b"data":
            self._data.append(value)
        # ``event:`` repeats the JSON ``type``; ``id:`` / ``retry:`` are unused.

    def _dispatch(self, out: list[bytes], *, at_eof: bool = False) -> None:
        payload = b"\n".join(self._data)
        self._data = []
        try:
            event = json.loads(payload.decode("utf-8"))
        except (UnicodeDecodeError, ValueError):
            # A half line at EOF is the cut stream, judged in ``finish``.
            if not at_eof:
                self.failure = FAILURE_MALFORMED
            return
        if isinstance(event, dict):
            self._event(event, out)

    # -- events --------------------------------------------------------------

    def _event(self, event: dict[str, Any], out: list[bytes]) -> None:
        kind = event.get("type")
        if kind == "message_start":
            self._started = True
            message = event.get("message")
            if isinstance(message, dict):
                if message.get("id"):
                    self._id = f"chatcmpl-{message['id']}"
                if isinstance(message.get("model"), str) and message["model"]:
                    self._model = message["model"]
                self._take_usage(message.get("usage"))
            self._role(out)
        elif kind == "content_block_start":
            self._block_start(event, out)
        elif kind == "content_block_delta":
            self._block_delta(event, out)
        elif kind == "content_block_stop":
            self._block_stop(event, out)
        elif kind == "message_delta":
            delta = event.get("delta")
            if isinstance(delta, dict) and isinstance(delta.get("stop_reason"), str):
                self._stop_reason = delta["stop_reason"]
            usage = event.get("usage")
            self._take_usage(usage)
            if isinstance(usage, dict) and _is_count(usage.get("output_tokens")):
                self._final_output = True
        elif kind == "message_stop":
            self._stop(out)
        elif kind == "error":
            err = event.get("error")
            kind_name = err.get("type") if isinstance(err, dict) else None
            self.failure = str(kind_name or "api_error")
            self.error_event = True
        # ``ping`` and any event type added later: nothing.

    def _block_start(self, event: dict[str, Any], out: list[bytes]) -> None:
        index = event.get("index")
        block = event.get("content_block")
        if not isinstance(index, int) or not isinstance(block, dict):
            return
        kind = block.get("type")
        if kind == "text":
            self._blocks[index] = ["text"]
            text = block.get("text")
            if isinstance(text, str) and text:
                self._delta(out, {"content": text})
        elif kind == "tool_use":
            tool_index = self._tools
            self._tools += 1
            self._blocks[index] = ["tool", tool_index, False]
            call = {
                "index": tool_index,
                "id": str(block.get("id") or ""),
                "type": "function",
                "function": {"name": str(block.get("name") or ""), "arguments": ""},
            }
            self._delta(out, {"tool_calls": [call]})
        # thinking, redacted_thinking and server-side blocks are not passed on.

    def _block_delta(self, event: dict[str, Any], out: list[bytes]) -> None:
        index = event.get("index")
        delta = event.get("delta")
        block = self._blocks.get(index) if isinstance(index, int) else None
        if block is None or not isinstance(delta, dict):
            return
        kind = delta.get("type")
        if kind == "text_delta" and block[0] == "text":
            text = delta.get("text")
            if isinstance(text, str) and text:
                self._delta(out, {"content": text})
        elif kind == "input_json_delta" and block[0] == "tool":
            piece = delta.get("partial_json")
            if isinstance(piece, str) and piece:
                block[2] = True
                self._args(out, block[1], piece)

    def _block_stop(self, event: dict[str, Any], out: list[bytes]) -> None:
        index = event.get("index")
        block = self._blocks.get(index) if isinstance(index, int) else None
        if block is not None and block[0] == "tool" and not block[2]:
            # A call with no input streams nothing; the answer not streamed says "{}".
            block[2] = True
            self._args(out, block[1], "{}")

    def _stop(self, out: list[bytes]) -> None:
        self._role(out)
        reason = finish_reason_for(self._stop_reason or "end_turn")
        out.append(_frame(self._chunk([{"index": 0, "delta": {}, "finish_reason": reason}])))
        final = self.final_usage()
        if self._include_usage and final is not None:
            out.append(_frame({**self._chunk([]), "usage": final}))
        out.append(b"data: [DONE]\n\n")
        self.visible = True
        self.completed = True

    # -- output --------------------------------------------------------------

    def _take_usage(self, raw: Any) -> None:
        if not isinstance(raw, dict):
            return
        for name, value in raw.items():
            if _is_count(value):
                self._usage[name] = value

    def _chunk(self, choices: list[dict[str, Any]]) -> dict[str, Any]:
        return {
            "id": self._id,
            "object": "chat.completion.chunk",
            "created": self._created,
            "model": self._model,
            "choices": choices,
        }

    def _role(self, out: list[bytes]) -> None:
        if self._role_sent:
            return
        self._role_sent = True
        delta = {"role": "assistant", "content": ""}
        out.append(_frame(self._chunk([{"index": 0, "delta": delta, "finish_reason": None}])))

    def _delta(self, out: list[bytes], delta: dict[str, Any]) -> None:
        self._role(out)
        out.append(_frame(self._chunk([{"index": 0, "delta": delta, "finish_reason": None}])))
        self.visible = True

    def _args(self, out: list[bytes], tool_index: int, piece: str) -> None:
        call = {"index": tool_index, "function": {"arguments": piece}}
        self._delta(out, {"tool_calls": [call]})


__all__ = [
    "FAILURE_CUT",
    "FAILURE_INTERNAL",
    "FAILURE_MALFORMED",
    "AnthropicStreamBrokenError",
    "AnthropicStreamTranslator",
    "error_status_for",
    "finish_reason_for",
    "openai_usage",
]
