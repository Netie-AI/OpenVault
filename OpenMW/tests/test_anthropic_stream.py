"""Claude for streamed requests and forced tools (OV_CLAUDE_STREAM=1, OpenVault#230).

Every upstream here is ``httpx.MockTransport``. The Messages event streams are
written by hand after the streaming documentation (message_start,
content_block_start/delta/stop, ping, message_delta, message_stop, error).
No network, no real key, no paid call. All text is invented.
"""

from __future__ import annotations

import asyncio
import json
from collections.abc import AsyncIterator, Callable
from pathlib import Path
from typing import Any
from unittest.mock import patch

import httpx
import pytest
from cryptography.fernet import Fernet
from fastapi.testclient import TestClient

from openmw.openvault.app import create_app
from openmw.openvault.route import semaphore
from openmw.openvault.route.breaker import reset_all_circuit_breakers
from openmw.openvault.vault import anthropic_messages as am
from openmw.openvault.vault import egress, proxy, route_policy
from openmw.openvault.vault.anthropic_stream import (
    FAILURE_CUT,
    FAILURE_INTERNAL,
    AnthropicStreamTranslator,
)
from openmw.openvault.vault.crypto import Seal
from openmw.openvault.vault.fallback import reset_key_spread
from openmw.openvault.vault.ratelimit import TokenBudgetLimiter
from openmw.openvault.vault.route_policy import POLICY_ENV, reset_pending
from openmw.openvault.vault.store import KeyVault, ProviderKind
from openmw.openvault.vault.usage_store import UsageStore

_SECRET = "sk-ant-not-a-real-key"
_GROQ = "https://api.groq.com/openai/v1"
_ANTHROPIC = "https://api.anthropic.com/v1/messages"
# Invented id: the hop sends whatever the route policy names.
_MODEL = "stand-in-chat-model"
_FREE = "openai/gpt-oss-20b"
_IN_USD = 3.0
_OUT_USD = 15.0
_READ_USD = 0.3
_WRITE_USD = 3.75
_FLAG = am.CLAUDE_STREAM_ENV

_TOOLS = [
    {
        "type": "function",
        "function": {
            "name": "run_sql",
            "description": "Run one read-only SQL query.",
            "parameters": {
                "type": "object",
                "properties": {"query": {"type": "string"}},
                "required": ["query"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "lookup_tile",
            "description": "Look up one map tile by id.",
            "parameters": {"type": "object", "properties": {"tile": {"type": "integer"}}},
        },
    },
]


# --- recorded event streams ---------------------------------------------------


def _ev(kind: str, **fields: Any) -> bytes:
    data = json.dumps({"type": kind, **fields}, ensure_ascii=False)
    return f"event: {kind}\ndata: {data}\n\n".encode()


def _start(usage: dict[str, int] | None = None) -> bytes:
    return _ev(
        "message_start",
        message={
            "id": "msg_stream01",
            "type": "message",
            "role": "assistant",
            "model": _MODEL,
            "content": [],
            "stop_reason": None,
            "usage": usage or {"input_tokens": 120, "output_tokens": 1},
        },
    )


def _text_block(index: int, *pieces: str) -> list[bytes]:
    out = [_ev("content_block_start", index=index, content_block={"type": "text", "text": ""})]
    out += [
        _ev("content_block_delta", index=index, delta={"type": "text_delta", "text": p})
        for p in pieces
    ]
    out.append(_ev("content_block_stop", index=index))
    return out


def _tool_block(index: int, call_id: str, name: str, *pieces: str) -> list[bytes]:
    block = {"type": "tool_use", "id": call_id, "name": name, "input": {}}
    out = [_ev("content_block_start", index=index, content_block=block)]
    out += [
        _ev(
            "content_block_delta",
            index=index,
            delta={"type": "input_json_delta", "partial_json": p},
        )
        for p in pieces
    ]
    out.append(_ev("content_block_stop", index=index))
    return out


def _end(stop_reason: str = "end_turn", output_tokens: int = 40) -> list[bytes]:
    return [
        _ev(
            "message_delta",
            delta={"stop_reason": stop_reason, "stop_sequence": None},
            usage={"output_tokens": output_tokens},
        ),
        _ev("message_stop"),
    ]


def _text_stream(*pieces: str, stop_reason: str = "end_turn") -> list[bytes]:
    return [_start(), _ev("ping"), *_text_block(0, *pieces), *_end(stop_reason)]


def _tool_stream() -> list[bytes]:
    return [
        _start(),
        *_text_block(0, "Checking ", "both."),
        *_tool_block(1, "toolu_A", "run_sql", '{"que', 'ry": "sel', 'ect 1"}'),
        *_tool_block(2, "toolu_B", "lookup_tile", "", '{"tile":', " 7}"),
        *_end("tool_use", 60),
    ]


def _tool_message() -> dict[str, Any]:
    """The same answer as ``_tool_stream``, not streamed."""
    return {
        "id": "msg_stream01",
        "type": "message",
        "role": "assistant",
        "model": _MODEL,
        "content": [
            {"type": "text", "text": "Checking both."},
            {
                "type": "tool_use",
                "id": "toolu_A",
                "name": "run_sql",
                "input": {"query": "select 1"},
            },
            {"type": "tool_use", "id": "toolu_B", "name": "lookup_tile", "input": {"tile": 7}},
        ],
        "stop_reason": "tool_use",
        "usage": {"input_tokens": 120, "output_tokens": 60},
    }


# --- reading the caller's frames ------------------------------------------------


def _frames(raw: bytes) -> list[Any]:
    """Every ``data:`` payload: dicts, or the string ``[DONE]``."""
    out: list[Any] = []
    for line in raw.split(b"\n"):
        if not line.startswith(b"data: "):
            continue
        payload = line[6:].strip()
        out.append("[DONE]" if payload == b"[DONE]" else json.loads(payload))
    return out


def _assemble(frames: list[Any]) -> dict[str, Any]:
    """Put streamed deltas together the way an OpenAI client does."""
    content = ""
    calls: dict[int, dict[str, Any]] = {}
    finishes: list[str] = []
    roles: list[str] = []
    for frame in frames:
        if not isinstance(frame, dict):
            continue
        for choice in frame.get("choices") or ():
            delta = choice.get("delta") or {}
            if "role" in delta:
                roles.append(delta["role"])
            content += delta.get("content") or ""
            for call in delta.get("tool_calls") or ():
                slot = calls.setdefault(call["index"], {"arguments": "", "ids": [], "names": []})
                if "id" in call:
                    slot["ids"].append(call["id"])
                fn = call.get("function") or {}
                if "name" in fn:
                    slot["names"].append(fn["name"])
                slot["arguments"] += fn.get("arguments") or ""
            if choice.get("finish_reason"):
                finishes.append(choice["finish_reason"])
    return {"content": content, "calls": calls, "finishes": finishes, "roles": roles}


def _translate(events: list[bytes], *, include_usage: bool = True, split: int = 0) -> bytes:
    tr = AnthropicStreamTranslator(model=_MODEL, include_usage=include_usage, created=1)
    blob = b"".join(events)
    pieces = [blob[i : i + split] for i in range(0, len(blob), split)] if split else [blob]
    out = b"".join(tr.feed(p) for p in pieces) + tr.finish()
    assert tr.completed, tr.failure
    return out


# --- translator, no network -----------------------------------------------------


def test_text_stream_has_role_pieces_one_finish_usage_then_done() -> None:
    frames = _frames(_translate(_text_stream("Hel", "lo ", "there")))
    assert frames[0]["choices"][0]["delta"] == {"role": "assistant", "content": ""}
    assert [f["choices"][0]["delta"]["content"] for f in frames[1:4]] == ["Hel", "lo ", "there"]
    assert frames[4]["choices"] == [{"index": 0, "delta": {}, "finish_reason": "stop"}]
    assert frames[5]["choices"] == []
    assert frames[5]["usage"]["prompt_tokens"] == 120
    assert frames[5]["usage"]["completion_tokens"] == 40
    assert frames[6] == "[DONE]"
    assert len(frames) == 7
    assert all(f["object"] == "chat.completion.chunk" for f in frames[:6])
    assert {f["id"] for f in frames[:6]} == {"chatcmpl-msg_stream01"}


def test_no_usage_frame_unless_asked() -> None:
    frames = _frames(_translate(_text_stream("x"), include_usage=False))
    assert not any(isinstance(f, dict) and "usage" in f for f in frames)
    assert frames[-1] == "[DONE]"


def test_tool_calls_stream_in_pieces_and_match_the_plain_answer() -> None:
    frames = _frames(_translate(_tool_stream()))
    got = _assemble(frames)
    plain = am.from_anthropic_response(_tool_message())["choices"][0]
    assert got["content"] == plain["message"]["content"] == "Checking both."
    assert got["finishes"] == ["tool_calls"] == [plain["finish_reason"]]
    assert sorted(got["calls"]) == [0, 1]
    for index, want in enumerate(plain["message"]["tool_calls"]):
        slot = got["calls"][index]
        assert slot["ids"] == [want["id"]], "id exactly once"
        assert slot["names"] == [want["function"]["name"]], "name exactly once"
        assert json.loads(slot["arguments"]) == json.loads(want["function"]["arguments"])
    # The arguments came in more than one piece under their own index.
    arg_frames = [
        f
        for f in frames
        if isinstance(f, dict)
        and f["choices"]
        and any(
            c["function"].get("arguments") for c in f["choices"][0]["delta"].get("tool_calls", [])
        )
    ]
    assert len(arg_frames) >= 4
    # Text came before the first call.
    first_call = next(
        i
        for i, f in enumerate(frames)
        if isinstance(f, dict) and f["choices"] and "tool_calls" in f["choices"][0]["delta"]
    )
    first_text = next(
        i
        for i, f in enumerate(frames)
        if isinstance(f, dict) and f["choices"] and f["choices"][0]["delta"].get("content")
    )
    assert first_text < first_call


def test_tool_call_with_no_input_gets_the_same_arguments_as_plain() -> None:
    events = [_start(), *_tool_block(0, "toolu_E", "run_sql"), *_end("tool_use")]
    got = _assemble(_frames(_translate(events)))
    plain = am.from_anthropic_response(
        {
            "content": [{"type": "tool_use", "id": "toolu_E", "name": "run_sql", "input": {}}],
            "stop_reason": "tool_use",
        }
    )
    assert (
        got["calls"][0]["arguments"]
        == plain["choices"][0]["message"]["tool_calls"][0]["function"]["arguments"]
    )


def test_chinese_cut_mid_character_ping_unknown_event_and_thinking_break_nothing() -> None:
    events = [
        _start(),
        _ev("ping"),
        _ev("content_block_start", index=0, content_block={"type": "thinking", "thinking": ""}),
        _ev(
            "content_block_delta",
            index=0,
            delta={"type": "thinking_delta", "thinking": "hidden plan"},
        ),
        _ev("content_block_delta", index=0, delta={"type": "signature_delta", "signature": "c2ln"}),
        _ev("content_block_stop", index=0),
        _ev("brand_new_event", detail={"x": 1}),
        *_text_block(1, "数据仓库", "已经准备好。", " Selamat pagi."),
        _ev("ping"),
        *_end(),
    ]
    # One byte at a time cuts every multi-byte character in the middle.
    raw = _translate(events, split=1)
    got = _assemble(_frames(raw))
    assert got["content"] == "数据仓库已经准备好。 Selamat pagi."
    assert got["finishes"] == ["stop"]
    assert got["roles"] == ["assistant"]
    assert b"hidden plan" not in raw
    assert b"c2ln" not in raw
    assert b"brand_new_event" not in raw


@pytest.mark.parametrize(
    ("stop_reason", "finish"),
    [("max_tokens", "length"), ("refusal", "content_filter"), ("stop_sequence", "stop")],
)
def test_stop_reasons_map_like_the_plain_answer(stop_reason: str, finish: str) -> None:
    got = _assemble(_frames(_translate(_text_stream("part", stop_reason=stop_reason))))
    assert got["finishes"] == [finish]


def test_error_event_and_cut_line_set_a_failure_without_inventing_frames() -> None:
    tr = AnthropicStreamTranslator(model=_MODEL, include_usage=True)
    out = tr.feed(b"".join([_start(), *_text_block(0, "half")[:2]]))
    out += tr.feed(_ev("error", error={"type": "overloaded_error", "message": "Overloaded"}))
    assert tr.failure == "overloaded_error" and tr.error_event
    assert not tr.completed
    assert b"[DONE]" not in out and b'finish_reason":"' not in out

    cut = AnthropicStreamTranslator(model=_MODEL, include_usage=True)
    blob = b"".join(_text_stream("whole", "answer"))
    cut.feed(blob[: blob.index(b"message_delta") + 30])
    assert cut.finish() == b""
    assert cut.failure == FAILURE_CUT
    assert not cut.completed


# --- through the gateway ---------------------------------------------------------


@pytest.fixture(autouse=True)
def _clean(monkeypatch: pytest.MonkeyPatch) -> None:
    for name in (POLICY_ENV, "OPENVAULT_LOCAL_BASE_URL", "OPENVAULT_MAX_OUTPUT_TOKENS"):
        monkeypatch.delenv(name, raising=False)
    monkeypatch.delenv(egress.EGRESS_PACE_ENV, raising=False)
    monkeypatch.setenv(_FLAG, "1")
    egress.reset()
    reset_all_circuit_breakers()
    reset_key_spread()
    reset_pending()
    yield
    reset_all_circuit_breakers()
    reset_pending()


@pytest.fixture()
def vault(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> KeyVault:
    monkeypatch.setenv("OPENVAULT_HOME", str(tmp_path / "home"))
    return KeyVault(db_path=tmp_path / "keys.db", seal=Seal(Fernet.generate_key()))


def _key(vault: KeyVault, provider: ProviderKind) -> None:
    hosts = {"groq": _GROQ, "anthropic": "https://api.anthropic.com"}
    record = vault.create(
        label=provider,
        provider=provider,
        secret=_SECRET if provider == "anthropic" else "placeholder-groq-not-a-key",
        role="primary",
        base_url=hosts[provider],
    )
    vault.set_precheck(record.id, status="ok", latency_ms=1.0, error=None)


def _policy(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    *,
    daily_usd: float = 10,
    pace: bool = False,
) -> None:
    doc: dict[str, Any] = {
        "roles": {
            "reason": [
                {"provider": "anthropic", "model": _MODEL},
                {"provider": "groq", "model": _FREE},
            ]
        },
        "models": {
            f"anthropic/{_MODEL}": {
                "free": False,
                "usd_per_1m_in": _IN_USD,
                "usd_per_1m_out": _OUT_USD,
                "usd_per_1m_cache_read": _READ_USD,
                "usd_per_1m_cache_write": _WRITE_USD,
            }
        },
        "caps": {"callers": {"cortex": {"daily_usd": daily_usd}}},
    }
    if pace:
        doc["pace"] = {
            "queue_deadline_ms": 0,
            "default": {"max_in_flight": 2, "source": "test fixture"},
        }
        monkeypatch.setenv(egress.EGRESS_PACE_ENV, "1")
    path = tmp_path / "route_policy.override.json"
    path.write_text(json.dumps(doc), encoding="utf-8")
    monkeypatch.setenv(POLICY_ENV, str(path))


def _app(vault: KeyVault, limiter: TokenBudgetLimiter | None = None) -> Any:
    return create_app(
        vault=vault,
        mock_health=True,
        enable_precheck_loop=False,
        cortex_url="http://127.0.0.1:9",
        rate_limiter=limiter,
    )


def _sse_response(events: list[bytes] | AsyncIterator[bytes]) -> httpx.Response:
    content: Any = b"".join(events) if isinstance(events, list) else events
    return httpx.Response(200, content=content, headers={"content-type": "text/event-stream"})


def _groq_stream() -> httpx.Response:
    return _sse_response(
        [
            b'data: {"choices":[{"index":0,"delta":{"role":"assistant","content":""}}]}\n\n',
            b'data: {"choices":[{"index":0,"delta":{"content":"from the free hop"}}]}\n\n',
            b'data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n',
            b"data: [DONE]\n\n",
        ]
    )


class _Upstream:
    """Records every upstream call. ``anthropic`` answers anthropic.com."""

    def __init__(self, anthropic: Callable[[], httpx.Response]) -> None:
        self.anthropic = anthropic
        self.urls: list[str] = []
        self.bodies: list[dict[str, Any]] = []
        self.headers: list[dict[str, str]] = []

    def __call__(self, request: httpx.Request) -> httpx.Response:
        self.urls.append(str(request.url))
        self.bodies.append(json.loads(request.content or b"{}"))
        self.headers.append(dict(request.headers))
        if "anthropic.com" in str(request.url):
            return self.anthropic()
        return _groq_stream()


def _patched(handler: Callable[[httpx.Request], httpx.Response]) -> Any:
    transport = httpx.MockTransport(handler)
    real = httpx.AsyncClient

    def factory(*_args: Any, **kwargs: Any) -> httpx.AsyncClient:
        kwargs["transport"] = transport
        return real(**kwargs)

    return patch("openmw.openvault.vault.proxy.httpx.AsyncClient", factory)


def _body(**over: Any) -> dict[str, Any]:
    return {
        "model": "auto",
        "role": "reason",
        "service_id": "cortex",
        "stream": True,
        "messages": [{"role": "user", "content": "hello"}],
        **over,
    }


def _post(vault: KeyVault, up: _Upstream, body: dict[str, Any]) -> httpx.Response:
    client = TestClient(_app(vault), client=("127.0.0.1", 5555))
    with _patched(up):
        return client.post("/v1/chat/completions", json=body)


def _served(resp: httpx.Response) -> str | None:
    return resp.headers.get("x-openvault-served-provider")


def test_streamed_chat_is_served_by_claude_with_openai_frames(
    vault: KeyVault, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _key(vault, "anthropic")
    _key(vault, "groq")
    _policy(tmp_path, monkeypatch)
    up = _Upstream(lambda: _sse_response(_text_stream("Hel", "lo")))

    resp = _post(
        vault,
        up,
        _body(
            messages=[{"role": "system", "content": "be terse"}, {"role": "user", "content": "hi"}]
        ),
    )

    assert resp.status_code == 200, resp.text
    assert resp.headers["content-type"].startswith("text/event-stream")
    assert _served(resp) == "anthropic"
    assert up.urls == [_ANTHROPIC]
    wire = up.bodies[0]
    assert wire["stream"] is True
    assert wire["model"] == _MODEL
    assert wire["system"] == "be terse"
    assert "stream_options" not in wire
    assert up.headers[0]["x-api-key"] == _SECRET
    frames = _frames(resp.content)
    got = _assemble(frames)
    assert got["roles"] == ["assistant"]
    assert got["content"] == "Hello"
    assert got["finishes"] == ["stop"]
    # A cap holds money, so the usage frame comes even though nobody asked.
    usage = [f for f in frames if isinstance(f, dict) and isinstance(f.get("usage"), dict)]
    assert len(usage) == 1
    assert usage[0]["usage"]["prompt_tokens"] == 120
    assert usage[0]["est_cost_usd"] == round((120 * _IN_USD + 40 * _OUT_USD) / 1_000_000, 8)
    assert frames[-1] == "[DONE]"
    assert all(f["served_provider"] == "anthropic" for f in frames if isinstance(f, dict))
    assert _SECRET not in resp.text
    assert "x-ov-tool-choice" not in resp.headers


def test_tool_calls_stream_through_the_gateway(
    vault: KeyVault, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _key(vault, "anthropic")
    _policy(tmp_path, monkeypatch)
    up = _Upstream(lambda: _sse_response(_tool_stream()))

    resp = _post(vault, up, _body(tools=_TOOLS))

    assert resp.status_code == 200, resp.text
    got = _assemble(_frames(resp.content))
    assert got["content"] == "Checking both."
    assert got["finishes"] == ["tool_calls"]
    assert json.loads(got["calls"][0]["arguments"]) == {"query": "select 1"}
    assert json.loads(got["calls"][1]["arguments"]) == {"tile": 7}
    assert up.bodies[0]["tools"][0]["name"] == "run_sql"


def _run_caller(app: Any, body: dict[str, Any], script: Callable[[Any], Any]) -> None:
    """Drive the ASGI app as a real caller would: chunks arrive one by one."""

    async def go() -> None:
        sent = json.dumps(body).encode()
        chunks: asyncio.Queue[bytes | None] = asyncio.Queue()
        gone = asyncio.Event()
        start: dict[str, Any] = {}
        requested = False

        async def receive() -> dict[str, Any]:
            nonlocal requested
            if not requested:
                requested = True
                return {"type": "http.request", "body": sent, "more_body": False}
            await gone.wait()
            return {"type": "http.disconnect"}

        async def send(message: dict[str, Any]) -> None:
            if message["type"] == "http.response.start":
                start.update(message)
            elif message["type"] == "http.response.body":
                if message.get("body"):
                    await chunks.put(message["body"])
                if not message.get("more_body"):
                    await chunks.put(None)

        scope = {
            "type": "http",
            "asgi": {"version": "3.0"},
            "http_version": "1.1",
            "method": "POST",
            "scheme": "http",
            "path": "/v1/chat/completions",
            "raw_path": b"/v1/chat/completions",
            "query_string": b"",
            "root_path": "",
            "headers": [
                (b"host", b"testserver"),
                (b"content-type", b"application/json"),
                (b"content-length", str(len(sent)).encode()),
            ],
            "client": ("127.0.0.1", 5555),
            "server": ("testserver", 80),
        }
        task = asyncio.create_task(app(scope, receive, send))

        class Caller:
            status = start

            async def chunk(self) -> bytes | None:
                return await asyncio.wait_for(chunks.get(), timeout=10)

            def leave(self) -> None:
                gone.set()

        try:
            await script(Caller())
        finally:
            gone.set()
            await asyncio.wait_for(task, timeout=10)

    asyncio.run(go())


def test_first_words_reach_the_caller_while_upstream_is_held_back(
    vault: KeyVault, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _key(vault, "anthropic")
    _policy(tmp_path, monkeypatch)
    released: dict[str, asyncio.Event] = {}

    async def held() -> AsyncIterator[bytes]:
        yield b"".join([_start(), *_text_block(0, "First words")[:2]])
        await released["go"].wait()
        yield b"".join([*_text_block(0, "", " and the rest")[1:], *_end()])

    up = _Upstream(lambda: _sse_response(held()))

    async def script(caller: Any) -> None:
        released["go"] = asyncio.Event()
        seen = b""
        while b"First words" not in seen:
            chunk = await caller.chunk()
            assert chunk is not None, "stream ended before the first words"
            seen += chunk
        # The upstream has not sent the rest yet, and the caller already has this.
        assert not released["go"].is_set()
        assert b"[DONE]" not in seen
        released["go"].set()
        while (chunk := await caller.chunk()) is not None:
            seen += chunk
        got = _assemble(_frames(seen))
        assert got["content"] == "First words and the rest"
        assert _frames(seen)[-1] == "[DONE]"

    with _patched(up):
        _run_caller(_app(vault), _body(), script)


def test_error_event_after_first_word_ends_with_the_broken_frame_and_no_other_hop(
    vault: KeyVault, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _key(vault, "anthropic")
    _key(vault, "groq")
    _policy(tmp_path, monkeypatch)
    events = [
        _start(),
        *_text_block(0, "Partial answer")[:2],
        _ev("error", error={"type": "overloaded_error", "message": "Overloaded"}),
    ]
    up = _Upstream(lambda: _sse_response(events))

    resp = _post(vault, up, _body())

    assert resp.status_code == 200
    frames = _frames(resp.content)
    assert _assemble(frames)["content"] == "Partial answer"
    assert frames[-1]["error"]["type"] == "openvault_upstream_stream_broken"
    assert "[DONE]" not in frames
    assert up.urls == [_ANTHROPIC], "no other service once the first word is out"
    row = UsageStore().events()[-1]
    assert row["status"] == 502
    assert row["error_type"] == "openvault_upstream_stream_broken"


def test_cut_line_after_first_word_ends_with_the_broken_frame(
    vault: KeyVault, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _key(vault, "anthropic")
    _key(vault, "groq")
    _policy(tmp_path, monkeypatch)
    blob = b"".join(_text_stream("Some ", "text"))
    cut = blob[: blob.index(b"message_delta") + 25]
    up = _Upstream(lambda: _sse_response([cut]))

    resp = _post(vault, up, _body())

    frames = _frames(resp.content)
    assert _assemble(frames)["content"] == "Some text"
    assert frames[-1]["error"]["type"] == "openvault_upstream_stream_broken"
    assert up.urls == [_ANTHROPIC]


def _overloaded_event_stream() -> httpx.Response:
    return _sse_response(
        [_start(), _ev("ping"), _ev("error", error={"type": "overloaded_error", "message": "x"})]
    )


def _read_timeout() -> httpx.Response:
    raise httpx.ReadTimeout("timed out")


def _cut_before_word() -> httpx.Response:
    return _sse_response([_start(), b'event: content_block_start\ndata: {"type":"conte'])


@pytest.mark.parametrize(
    ("answer", "detail"),
    [
        (
            lambda: httpx.Response(
                429,
                json={"type": "error", "error": {"type": "rate_limit_error", "message": "x"}},
                headers={"retry-after": "9"},
            ),
            "HTTP 429",
        ),
        (
            lambda: httpx.Response(
                529, json={"type": "error", "error": {"type": "overloaded_error", "message": "x"}}
            ),
            "HTTP 503",
        ),
        (
            lambda: httpx.Response(
                500, json={"type": "error", "error": {"type": "api_error", "message": "x"}}
            ),
            "HTTP 500",
        ),
        (_read_timeout, "timeout"),
        (_overloaded_event_stream, "HTTP 503"),
        (_cut_before_word, "stream ended before the first word"),
    ],
    ids=["429", "529", "500", "timeout", "error-event", "cut"],
)
def test_failure_before_the_first_word_walks_to_the_next_hop(
    vault: KeyVault,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    answer: Callable[[], httpx.Response],
    detail: str,
) -> None:
    _key(vault, "anthropic")
    _key(vault, "groq")
    _policy(tmp_path, monkeypatch)
    up = _Upstream(answer)

    resp = _post(vault, up, _body())

    assert resp.status_code == 200, resp.text
    assert _served(resp) == "groq"
    assert up.urls[0] == _ANTHROPIC
    assert up.urls[1].startswith(_GROQ)
    frames = _frames(resp.content)
    assert _assemble(frames)["content"] == "from the free hop"
    assert not any(isinstance(f, dict) and "error" in f for f in frames)
    row = UsageStore().events()[-1]
    assert row["provider"] == "groq"
    assert row["error_type"] == ""
    assert _SECRET not in resp.text


def test_failure_before_the_first_word_with_no_other_hop_is_one_plain_error(
    vault: KeyVault, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _key(vault, "anthropic")
    _policy(tmp_path, monkeypatch)
    up = _Upstream(_overloaded_event_stream)

    resp = _post(vault, up, _body())

    assert resp.status_code == 502
    err = resp.json()["error"]
    assert err["type"] == "openvault_fallback_exhausted"
    assert any(d.startswith("anthropic: HTTP 503") for d in err["details"]), err["details"]


# --- money ------------------------------------------------------------------------


def test_stream_is_held_against_the_cap_before_it_starts(
    vault: KeyVault, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _key(vault, "anthropic")
    _policy(tmp_path, monkeypatch, daily_usd=0.0000001)
    up = _Upstream(lambda: _sse_response(_text_stream("x")))

    resp = _post(vault, up, _body())

    assert resp.status_code == 402
    assert resp.json()["error"]["cap"] == "caller.daily_usd"
    assert up.urls == []
    assert route_policy._PENDING == {}


def test_stream_settles_from_real_usage_with_cache_reads_and_writes(
    vault: KeyVault, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _key(vault, "anthropic")
    _policy(tmp_path, monkeypatch)
    usage = {
        "input_tokens": 50,
        "cache_creation_input_tokens": 300,
        "cache_read_input_tokens": 1800,
        "output_tokens": 1,
    }
    events = [_start(usage), *_text_block(0, "cached"), *_end(output_tokens=25)]
    up = _Upstream(lambda: _sse_response(events))

    resp = _post(vault, up, _body())

    assert resp.status_code == 200, resp.text
    row = UsageStore().events()[-1]
    want = round(
        (50 * _IN_USD + 300 * _WRITE_USD + 1800 * _READ_USD + 25 * _OUT_USD) / 1_000_000, 8
    )
    assert row["provider"] == "anthropic"
    assert row["estimated"] == 0
    assert row["prompt_tokens"] == 2150
    assert row["completion_tokens"] == 25
    assert row["cache_read_tokens"] == 1800
    assert row["cache_write_tokens"] == 300
    assert row["input_tokens_uncached"] == 50
    assert round(row["est_cost_usd"], 8) == want
    usage_frame = next(f for f in _frames(resp.content) if isinstance(f, dict) and "usage" in f)
    assert usage_frame["est_cost_usd"] == want
    assert route_policy._PENDING == {}, "the hold is gone once the row carries the spend"


def test_caller_gone_mid_stream_frees_key_slot_caller_slot_and_hold(
    vault: KeyVault, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _key(vault, "anthropic")
    _policy(tmp_path, monkeypatch, pace=True)
    key_id = next(r.id for r in vault.list_keys() if r.provider == "anthropic")
    limiter = TokenBudgetLimiter()
    upstream_closed: list[bool] = []

    async def held() -> AsyncIterator[bytes]:
        try:
            yield b"".join([_start(), *_text_block(0, "Started")[:2]])
            await asyncio.sleep(30)
            yield b"".join(_end())
        finally:
            upstream_closed.append(True)

    up = _Upstream(lambda: _sse_response(held()))

    async def script(caller: Any) -> None:
        seen = b""
        while b"Started" not in seen:
            chunk = await caller.chunk()
            assert chunk is not None
            seen += chunk
        assert semaphore.in_flight(key_id) == 1
        assert sum(route_policy._PENDING.values()) > 0
        # Gone: the app sees http.disconnect and stops the response.
        caller.leave()

    with _patched(up):
        _run_caller(_app(vault, limiter), _body(), script)

    assert semaphore.in_flight(key_id) == 0, "key slot"
    assert route_policy._PENDING == {}, "spend hold"
    assert upstream_closed == [True], "upstream body closed"
    row = UsageStore().events()[-1]
    assert limiter.in_flight(row["identity"], tier=row["tier"]) == 0, "caller slot"
    # What is known: Claude served and nothing reported the final usage, so the
    # row is the reservation, flagged estimated, billed at the held worst case.
    assert row["provider"] == "anthropic"
    assert row["status"] == 200
    assert row["estimated"] == 1
    assert row["est_cost_usd"] is not None and row["est_cost_usd"] > 0
    assert row["completion_tokens"] == 0


# --- what still skips the hop -----------------------------------------------------


def test_n_above_one_still_skips_with_its_reason(
    vault: KeyVault, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _key(vault, "anthropic")
    _key(vault, "groq")
    _policy(tmp_path, monkeypatch)
    up = _Upstream(lambda: _sse_response(_text_stream("x")))

    resp = _post(vault, up, _body(n=2))

    assert resp.status_code == 200, resp.text
    assert _served(resp) == "groq"
    assert all("anthropic.com" not in url for url in up.urls)


def test_n_above_one_with_only_claude_is_the_typed_400_naming_the_reason(
    vault: KeyVault, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _key(vault, "anthropic")
    _policy(tmp_path, monkeypatch)
    up = _Upstream(lambda: _sse_response(_text_stream("x")))

    resp = _post(vault, up, _body(n=2))

    assert resp.status_code == 400
    err = resp.json()["error"]
    assert err["type"] == "openvault_anthropic_unsupported"
    assert "n > 1" in err["message"]
    assert up.urls == []


def test_image_stream_still_skips_claude(
    vault: KeyVault, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _key(vault, "anthropic")
    _key(vault, "groq")
    _policy(tmp_path, monkeypatch)
    up = _Upstream(lambda: _sse_response(_text_stream("x")))
    image = {"type": "image_url", "image_url": {"url": "data:image/png;base64,AAAA"}}

    resp = _post(
        vault,
        up,
        _body(messages=[{"role": "user", "content": [{"type": "text", "text": "see"}, image]}]),
    )

    assert all("anthropic.com" not in url for url in up.urls)
    assert resp.status_code >= 400
    assert "anthropic: no vision model for provider anthropic" in resp.json()["error"]["details"]


@pytest.mark.parametrize("value", ["", "0", "true", "yes", " 1"])
def test_flag_not_exactly_one_keeps_todays_skip(
    vault: KeyVault, tmp_path: Path, monkeypatch: pytest.MonkeyPatch, value: str
) -> None:
    monkeypatch.setenv(_FLAG, value)
    _key(vault, "anthropic")
    _policy(tmp_path, monkeypatch)
    up = _Upstream(lambda: _sse_response(_text_stream("x")))

    resp = _post(vault, up, _body())

    assert resp.status_code == 400
    assert resp.json()["error"]["message"] == "stream is not supported by the Anthropic adapter yet"
    assert up.urls == []


# --- part B: a forced tool ----------------------------------------------------------


_CACHED_SYSTEM = [
    {"type": "text", "text": "Long stable instructions.", "cache_control": {"type": "ephemeral"}}
]


def _forced_body(choice: Any, *, stream: bool) -> dict[str, Any]:
    return _body(
        stream=stream,
        tools=_TOOLS,
        tool_choice=choice,
        messages=[
            {"role": "system", "content": _CACHED_SYSTEM},
            {"role": "user", "content": "How many rows are in the sales table?"},
        ],
    )


def _plain_answer(text: str = "There are 42 rows.") -> httpx.Response:
    return httpx.Response(
        200,
        json={
            "id": "msg_plain",
            "type": "message",
            "role": "assistant",
            "model": _MODEL,
            "content": [{"type": "text", "text": text}],
            "stop_reason": "end_turn",
            "usage": {"input_tokens": 10, "output_tokens": 5},
        },
    )


@pytest.mark.parametrize(
    ("choice", "sentence"),
    [
        (
            {"type": "function", "function": {"name": "run_sql"}},
            "Use the run_sql tool in your response.",
        ),
        ("required", "Use one of the provided tools in your response."),
    ],
    ids=["named", "required"],
)
@pytest.mark.parametrize("stream", [False, True], ids=["plain", "stream"])
def test_forced_tool_goes_out_as_auto_plus_one_sentence(
    vault: KeyVault,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    choice: Any,
    sentence: str,
    stream: bool,
) -> None:
    _key(vault, "anthropic")
    _key(vault, "groq")
    _policy(tmp_path, monkeypatch)
    answer = (
        (lambda: _sse_response(_tool_stream()))
        if stream
        else (lambda: httpx.Response(200, json=_tool_message()))
    )
    up = _Upstream(answer)
    auto_wire = am.to_anthropic_body(
        {k: v for k, v in _forced_body("auto", stream=False).items() if k != "stream"},
        default_model=_MODEL,
    )

    resp = _post(vault, up, _forced_body(choice, stream=stream))

    assert resp.status_code == 200, resp.text
    assert _served(resp) == "anthropic"
    assert resp.headers["x-ov-tool-choice"] == "asked"
    wire = up.bodies[0]
    assert wire["tool_choice"] == {"type": "auto"}
    # Tool list, system text and cache marks are byte for byte the auto request.
    assert json.dumps(wire["tools"]) == json.dumps(auto_wire["tools"])
    assert json.dumps(wire["system"]) == json.dumps(auto_wire["system"])
    last = wire["messages"][-1]
    assert last["role"] == "user"
    assert last["content"] == "How many rows are in the sales table?\n\n" + sentence
    assert wire["messages"][:-1] == auto_wire["messages"][:-1]


def test_model_that_does_not_call_the_tool_comes_back_as_it_is(
    vault: KeyVault, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _key(vault, "anthropic")
    _policy(tmp_path, monkeypatch)
    up = _Upstream(lambda: _plain_answer())

    resp = _post(vault, up, _forced_body("required", stream=False))

    assert resp.status_code == 200, resp.text
    assert resp.headers["x-ov-tool-choice"] == "asked"
    choice = resp.json()["choices"][0]
    assert choice["finish_reason"] == "stop"
    assert choice["message"]["content"] == "There are 42 rows."
    assert "tool_calls" not in choice["message"]


def test_forced_tool_appends_after_cache_marks_in_the_last_user_turn() -> None:
    marked = {"type": "text", "text": "Big table dump.", "cache_control": {"type": "ephemeral"}}
    body = {
        "tools": _TOOLS[:1],
        "tool_choice": {"type": "function", "function": {"name": "run_sql"}},
        "messages": [{"role": "user", "content": [marked]}],
    }
    out = am.to_anthropic_body(body)
    assert out["messages"][-1]["content"] == [
        {"type": "text", "text": "Big table dump.", "cache_control": {"type": "ephemeral"}},
        {"type": "text", "text": "Use the run_sql tool in your response."},
    ]


def test_tool_results_turn_keeps_its_blocks_and_gets_the_sentence_after_them() -> None:
    body = {
        "tools": _TOOLS[:1],
        "tool_choice": "required",
        "messages": [
            {"role": "user", "content": "rows?"},
            {
                "role": "assistant",
                "content": None,
                "tool_calls": [
                    {
                        "id": "c1",
                        "type": "function",
                        "function": {"name": "run_sql", "arguments": "{}"},
                    }
                ],
            },
            {"role": "tool", "tool_call_id": "c1", "content": "42"},
        ],
    }
    out = am.to_anthropic_body(body)
    assert out["messages"][-1]["content"] == [
        {"type": "tool_result", "tool_use_id": "c1", "content": "42"},
        {"type": "text", "text": "Use one of the provided tools in your response."},
    ]


def test_named_tool_missing_from_tools_skips_claude(
    vault: KeyVault, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _key(vault, "anthropic")
    _key(vault, "groq")
    _policy(tmp_path, monkeypatch)
    up = _Upstream(lambda: _plain_answer())

    resp = _post(
        vault, up, _forced_body({"type": "function", "function": {"name": "nope"}}, stream=True)
    )

    assert resp.status_code == 200, resp.text
    assert _served(resp) == "groq"
    assert "x-ov-tool-choice" not in resp.headers
    assert all("anthropic.com" not in url for url in up.urls)


def test_forced_tool_served_by_the_free_hop_has_no_asked_header(
    vault: KeyVault, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _key(vault, "anthropic")
    _key(vault, "groq")
    _policy(tmp_path, monkeypatch)
    up = _Upstream(
        lambda: httpx.Response(
            529, json={"type": "error", "error": {"type": "overloaded_error", "message": "x"}}
        )
    )

    resp = _post(vault, up, _forced_body("required", stream=True))

    assert resp.status_code == 200, resp.text
    assert _served(resp) == "groq"
    assert "x-ov-tool-choice" not in resp.headers
    # The free hop gets the caller's forced choice untouched.
    assert up.bodies[1]["tool_choice"] == "required"


# --- what a broken stream costs (OpenVault#230 review) ------------------------------
#
# A Claude hop that fails after the service took the work on is billed on a row
# of its own: its final usage when the stream reported it, else the held worst
# case flagged estimated. A plain refusal before any work stays free.

_OUT_BIG = 20_000  # 0.3 USD of output: three such holds fit a 1 USD cap, a fourth does not.
_HALF_EMOJI = (
    '{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"a \\ud83d"}}'
)


def _client(vault: KeyVault, limiter: TokenBudgetLimiter | None = None) -> TestClient:
    return TestClient(
        _app(vault, limiter), client=("127.0.0.1", 5555), raise_server_exceptions=False
    )


def _claude_rows() -> list[dict[str, Any]]:
    return [r for r in UsageStore().events(limit=1000) if r["provider"] == "anthropic"]


def _caller_spent() -> float:
    return UsageStore().spend_usd(service_id="cortex", since=0)


def _raw(payload: str) -> bytes:
    """One SSE event from JSON text written by hand, escapes kept as written."""
    return b"data: " + payload.encode("ascii") + b"\n\n"


def _half_emoji_stream() -> list[bytes]:
    return [_start(), *_text_block(0)[:1], _raw(_HALF_EMOJI), *_end()]


def test_no_final_usage_sends_no_usage_frame() -> None:
    no_delta_usage = [
        _start(),
        *_text_block(0, "words"),
        _ev("message_delta", delta={"stop_reason": "end_turn"}),
        _ev("message_stop"),
    ]
    tr = AnthropicStreamTranslator(model=_MODEL, include_usage=True, created=1)
    frames = _frames(tr.feed(b"".join(no_delta_usage)) + tr.finish())
    assert tr.completed
    assert tr.final_usage() is None
    assert not any(isinstance(f, dict) and "usage" in f for f in frames)
    assert frames[-1] == "[DONE]"

    no_input = AnthropicStreamTranslator(model=_MODEL, include_usage=True, created=1)
    start = _ev("message_start", message={"id": "msg_x", "type": "message", "content": []})
    no_input.feed(b"".join([start, *_text_block(0, "w"), *_end()]))
    assert no_input.completed
    assert no_input.final_usage() is None, "an output count without the input is not final"


def test_lone_surrogate_is_escaped_not_raised() -> None:
    tr = AnthropicStreamTranslator(model=_MODEL, include_usage=True, created=1)
    out = tr.feed(b"".join(_half_emoji_stream())) + tr.finish()
    assert tr.completed, tr.failure
    assert b"a \\ud83d" in out
    out.decode("ascii")


def _block_delta_raising_on(call: int) -> Callable[..., None]:
    """The translator's own ``_block_delta``, raising on purpose at call ``call``."""
    real = AnthropicStreamTranslator._block_delta
    seen = {"n": 0}

    def block_delta(self: AnthropicStreamTranslator, event: Any, out: list[bytes]) -> None:
        seen["n"] += 1
        if seen["n"] == call:
            raise RuntimeError("raised on purpose")
        real(self, event, out)

    return block_delta


def test_error_inside_translator_never_raises_and_keeps_whole_frames(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(AnthropicStreamTranslator, "_block_delta", _block_delta_raising_on(2))
    tr = AnthropicStreamTranslator(model=_MODEL, include_usage=True, created=1)
    out = tr.feed(b"".join(_text_stream("one ", "two")))
    assert tr.failure == FAILURE_INTERNAL
    assert not tr.completed
    assert _assemble(_frames(out))["content"] == "one "
    assert tr.feed(b"more") == b""
    assert tr.finish() == b""


def test_broken_before_first_word_is_billed_until_the_cap_stops_claude(
    vault: KeyVault, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _key(vault, "anthropic")
    _key(vault, "groq")
    _policy(tmp_path, monkeypatch, daily_usd=1.0)
    up = _Upstream(_cut_before_word)
    client = _client(vault)

    with _patched(up):
        for _ in range(12):
            # Only the cap may stop Claude here, not the key's failure count.
            reset_all_circuit_breakers()
            resp = client.post("/v1/chat/completions", json=_body(max_tokens=_OUT_BIG))
            assert resp.status_code == 200, resp.text
            assert _served(resp) == "groq"
            assert _assemble(_frames(resp.content))["content"] == "from the free hop"

    rows = _claude_rows()
    held = rows[0]["est_cost_usd"]
    # The hold is the worst case: the prompt estimate plus every output token.
    assert _OUT_BIG * _OUT_USD / 1_000_000 <= held < 0.31
    claude_calls = sum(url == _ANTHROPIC for url in up.urls)
    assert len(rows) == claude_calls == 3, "Claude is not called once the cap is reached"
    for row in rows:
        assert row["est_cost_usd"] == held
        assert row["estimated"] == 1
        assert row["status"] == 502
        assert row["error_type"] == "openvault_upstream_stream_broken"
        assert row["stream"] == 1
    assert _caller_spent() == pytest.approx(3 * held)
    assert _caller_spent() <= 1.0 < _caller_spent() + held
    assert route_policy._PENDING == {}
    assert _SECRET not in json.dumps(UsageStore().events(limit=1000))


class _NoSpendLedger:
    def spend_usd(
        self, *, vault_key_id: str | None = None, service_id: str | None = None, since: float
    ) -> float:
        return 0.0

    def ask_spend_usd(self, *, service_id: str, ask_id: str) -> float:
        return 0.0


def test_failed_hop_row_not_written_keeps_the_hold(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _policy(tmp_path, monkeypatch, daily_usd=1.0)

    def cannot_write(_hop: route_policy.FailedHop) -> None:
        raise OSError("ledger unavailable")

    guard = route_policy.SpendGuard(
        policy=route_policy.load_route_policy(),
        ledger=_NoSpendLedger(),
        caller_id="cortex",
        failed_hop_recorder=cannot_write,
    )
    admit = {"provider": "anthropic", "model": _MODEL, "key_id": "", "prompt_tokens": 10}
    assert guard.admit(**admit, max_output=1000) is None
    held = guard.held_usd
    hop = guard.charge_failed_hop(
        provider="anthropic",
        model=_MODEL,
        vault_key_id="",
        status=502,
        error_type="openvault_upstream_stream_broken",
        usage=None,
    )
    assert hop is not None and hop.estimated and hop.est_cost_usd == held
    assert not guard.holding
    # The next hop's admit and release cannot drop spend that has no row.
    assert guard.admit(**admit, max_output=1000) is None
    guard.release()
    assert sum(route_policy._PENDING.values()) == pytest.approx(held)


def test_broken_before_first_word_bills_the_final_usage_it_saw(
    vault: KeyVault, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _key(vault, "anthropic")
    _key(vault, "groq")
    _policy(tmp_path, monkeypatch)
    thinking = {"type": "thinking", "thinking": ""}
    events = [
        _start({"input_tokens": 200, "output_tokens": 1}),
        _ev("content_block_start", index=0, content_block=thinking),
        _ev("content_block_stop", index=0),
        _ev("message_delta", delta={"stop_reason": "end_turn"}, usage={"output_tokens": 70}),
    ]  # and the body ends there: no message_stop, no word
    up = _Upstream(lambda: _sse_response(events))

    resp = _post(vault, up, _body())

    assert _served(resp) == "groq"
    [row] = _claude_rows()
    assert row["estimated"] == 0
    assert row["prompt_tokens"] == 200
    assert row["completion_tokens"] == 70
    assert round(row["est_cost_usd"], 8) == round((200 * _IN_USD + 70 * _OUT_USD) / 1e6, 8)
    assert route_policy._PENDING == {}


def _refusal(status: int, kind: str) -> Callable[[], httpx.Response]:
    return lambda: httpx.Response(
        status, json={"type": "error", "error": {"type": kind, "message": "x"}}
    )


@pytest.mark.parametrize(
    "answer",
    [
        _refusal(400, "invalid_request_error"),
        _refusal(401, "authentication_error"),
        _refusal(429, "rate_limit_error"),
        _refusal(529, "overloaded_error"),
        lambda: _sse_response([_ev("error", error={"type": "overloaded_error", "message": "x"})]),
    ],
    ids=["400", "401", "429", "529", "error-event-before-message-start"],
)
def test_plain_refusal_before_any_work_costs_nothing(
    vault: KeyVault,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    answer: Callable[[], httpx.Response],
) -> None:
    _key(vault, "anthropic")
    _key(vault, "groq")
    _policy(tmp_path, monkeypatch)
    up = _Upstream(answer)

    resp = _post(vault, up, _body())

    # 400 and 401 end the walk as today; the others walk on to the free hop.
    assert resp.status_code in (200, 400, 401), resp.text
    if resp.status_code == 200:
        assert _served(resp) == "groq"
    assert up.urls[0] == _ANTHROPIC
    assert _claude_rows() == []
    assert _caller_spent() == 0
    assert route_policy._PENDING == {}


def test_error_event_after_message_start_is_billed(
    vault: KeyVault, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _key(vault, "anthropic")
    _key(vault, "groq")
    _policy(tmp_path, monkeypatch)
    up = _Upstream(_overloaded_event_stream)

    resp = _post(vault, up, _body())

    assert _served(resp) == "groq"
    [row] = _claude_rows()
    assert row["status"] == 503
    assert row["estimated"] == 1
    assert row["est_cost_usd"] > 0


@pytest.mark.parametrize(
    "events",
    [
        [
            _start(),
            *_text_block(0, "done"),
            _ev("message_delta", delta={"stop_reason": "end_turn"}),
            _ev("message_stop"),
        ],
        [
            _ev("message_start", message={"id": "msg_n", "type": "message", "content": []}),
            *_text_block(0, "done"),
            _ev("message_stop"),
        ],
    ],
    ids=["no-final-usage", "no-usage-at-all"],
)
def test_stream_with_no_final_usage_bills_the_hold_as_estimated(
    vault: KeyVault, tmp_path: Path, monkeypatch: pytest.MonkeyPatch, events: list[bytes]
) -> None:
    _key(vault, "anthropic")
    _policy(tmp_path, monkeypatch)
    up = _Upstream(lambda: _sse_response(events))

    resp = _post(vault, up, _body(max_tokens=1000))

    assert resp.status_code == 200, resp.text
    assert _assemble(_frames(resp.content))["content"] == "done"
    [row] = _claude_rows()
    assert row["status"] == 200
    assert row["estimated"] == 1
    # The worst case held: at least every output token, never 0 USD.
    assert row["est_cost_usd"] >= 1000 * _OUT_USD / 1_000_000
    assert route_policy._PENDING == {}


def _feed_raising_on(call: int) -> Callable[..., bytes]:
    """``feed`` raising where the translator's own guard cannot catch it."""
    real = AnthropicStreamTranslator.feed
    seen = {"n": 0}

    def feed(self: AnthropicStreamTranslator, data: bytes) -> bytes:
        seen["n"] += 1
        if seen["n"] == call:
            raise RuntimeError("raised on purpose")
        return real(self, data)

    return feed


def _chunked(events: list[bytes]) -> httpx.Response:
    async def body() -> AsyncIterator[bytes]:
        for event in events:
            yield event

    return _sse_response(body())


@pytest.mark.parametrize(
    "case",
    [
        "half-emoji",
        "translator-before-word",
        "translator-after-word",
        "unguarded-before-word",
        "unguarded-after-word",
    ],
)
def test_any_error_in_the_stream_path_frees_everything_and_the_next_request_is_answered(
    vault: KeyVault, tmp_path: Path, monkeypatch: pytest.MonkeyPatch, case: str
) -> None:
    _key(vault, "anthropic")
    _key(vault, "groq")
    key_id = next(r.id for r in vault.list_keys() if r.provider == "anthropic")
    # A hold is about 0.075 USD (5000 output tokens, above the reasoning floor).
    # The cap has room for two and a half: a hold left behind by the first
    # request (billed or not) refuses Claude on the second.
    _policy(tmp_path, monkeypatch, daily_usd=0.19, pace=True)
    limiter = TokenBudgetLimiter()
    client = _client(vault, limiter)
    first = _half_emoji_stream() if case == "half-emoji" else _text_stream("one ", "two")
    with monkeypatch.context() as m:
        if case.startswith("translator"):
            at = 1 if case == "translator-before-word" else 2
            m.setattr(AnthropicStreamTranslator, "_block_delta", _block_delta_raising_on(at))
        elif case.startswith("unguarded"):
            # One upstream chunk per event: message_start, ping, block start, "one "...
            at = 3 if case == "unguarded-before-word" else 5
            m.setattr(AnthropicStreamTranslator, "feed", _feed_raising_on(at))
        up = _Upstream(lambda: _chunked(first))
        with _patched(up):
            resp = client.post("/v1/chat/completions", json=_body(max_tokens=5000))

    frames = _frames(resp.content) if resp.status_code == 200 else []
    if case == "half-emoji":
        assert _served(resp) == "anthropic"
        assert _assemble(frames)["content"] == "a \ud83d"
        assert frames[-1] == "[DONE]"
    elif case == "translator-before-word":
        assert _served(resp) == "groq", "walks on like any break before the first word"
        assert _claude_rows()[0]["estimated"] == 1, "and the call is billed"
    elif case == "unguarded-before-word":
        assert resp.status_code == 500, "an error nobody named still fails the request"
        assert _claude_rows()[0]["estimated"] == 1, "and the call is billed"
        assert _claude_rows()[0]["error_type"] == "openvault_stream_gateway_error"
    else:
        assert _served(resp) == "anthropic"
        assert _assemble(frames)["content"] == "one "
        assert frames[-1]["error"]["type"] == "openvault_upstream_stream_broken"
        assert _claude_rows()[-1]["status"] == 502
    assert route_policy._PENDING == {}, "spend hold"
    assert semaphore.in_flight(key_id) == 0, "key slot"
    row = UsageStore().events()[-1]
    assert limiter.in_flight(row["identity"], tier=row["tier"]) == 0, "caller slot"

    reset_all_circuit_breakers()
    up.anthropic = lambda: _sse_response(_text_stream("fine"))
    with _patched(up):
        again = client.post("/v1/chat/completions", json=_body(max_tokens=5000))
    assert again.status_code == 200, again.text
    assert _served(again) == "anthropic", again.text
    assert _assemble(_frames(again.content))["content"] == "fine"
    assert route_policy._PENDING == {}


def test_no_first_word_in_the_plain_time_limit_walks_on_and_is_billed(
    vault: KeyVault, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _key(vault, "anthropic")
    _key(vault, "groq")
    _policy(tmp_path, monkeypatch)
    monkeypatch.setattr(proxy, "_PLAIN_CHAT_TIMEOUT_S", 0.5)
    closed: list[bool] = []

    async def pings() -> AsyncIterator[bytes]:
        # Each ping is well inside httpx's per-read timeout; no word ever comes.
        try:
            yield _start()
            while True:
                await asyncio.sleep(0.05)
                yield _ev("ping")
        finally:
            closed.append(True)

    up = _Upstream(lambda: _sse_response(pings()))

    resp = _post(vault, up, _body())

    assert resp.status_code == 200, resp.text
    assert _served(resp) == "groq"
    assert closed == [True], "the Claude call was stopped"
    [row] = _claude_rows()
    assert row["status"] == 504
    assert row["error_type"] == "openvault_first_word_timeout"
    assert row["estimated"] == 1
    assert row["est_cost_usd"] > 0
    assert route_policy._PENDING == {}


def test_caller_gone_before_first_word_stops_claude_and_is_billed(
    vault: KeyVault, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _key(vault, "anthropic")
    _key(vault, "groq")
    key_id = next(r.id for r in vault.list_keys() if r.provider == "anthropic")
    _policy(tmp_path, monkeypatch, pace=True)
    limiter = TokenBudgetLimiter()
    closed: list[bool] = []

    async def thinking() -> AsyncIterator[bytes]:
        try:
            yield _start()
            await asyncio.sleep(30)
            yield b"".join(_text_block(0, "too late"))
        finally:
            closed.append(True)

    up = _Upstream(lambda: _sse_response(thinking()))

    async def script(caller: Any) -> None:
        while not up.urls:
            await asyncio.sleep(0.01)
        caller.leave()

    with _patched(up):
        _run_caller(_app(vault, limiter), _body(), script)

    assert closed == [True], "the Claude call was stopped"
    assert up.urls == [_ANTHROPIC], "nobody to answer: no other hop"
    [row] = _claude_rows()
    assert row["status"] == 499
    assert row["error_type"] == "openvault_caller_gone"
    assert row["estimated"] == 1
    assert row["est_cost_usd"] > 0
    assert route_policy._PENDING == {}
    assert semaphore.in_flight(key_id) == 0
    last = UsageStore().events()[-1]
    assert limiter.in_flight(last["identity"], tier=last["tier"]) == 0
