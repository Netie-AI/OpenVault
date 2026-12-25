"""A mock OpenAI-compatible upstream that records load per vault key (OpenVault#201).

Every send is matched to a vault key by its bearer secret. The mock records
in-flight count, the peak, and the monotonic time of each send. A stream
stays in flight until the gateway closes its body, which is how a leaked
slot would show up. No network: ``httpx.MockTransport`` only.
"""

from __future__ import annotations

import asyncio
import json
import time
from collections import defaultdict
from collections.abc import AsyncIterator, Callable, Iterator
from contextlib import contextmanager
from typing import Any
from unittest.mock import patch

import httpx

#: ``(status, headers)`` for the n-th send (0-based) on a key, or None for 200.
Script = Callable[[str, int], tuple[int, dict[str, str]] | None]


class MockUpstream:
    def __init__(
        self,
        secrets: dict[str, str],
        *,
        delay_s: float = 0.05,
        chunk_delay_s: float = 0.0,
        script: Script | None = None,
    ) -> None:
        self._key_for_secret = dict(secrets)
        self.delay_s = delay_s
        self.chunk_delay_s = chunk_delay_s
        self.script = script
        self.in_flight: dict[str, int] = defaultdict(int)
        self.peak: dict[str, int] = defaultdict(int)
        self.sends: dict[str, list[float]] = defaultdict(list)
        self.unknown = 0

    def _enter(self, key: str) -> None:
        self.in_flight[key] += 1
        self.peak[key] = max(self.peak[key], self.in_flight[key])

    def _leave(self, key: str) -> None:
        self.in_flight[key] -= 1

    def max_in_window(self, key: str, window_s: float) -> int:
        """Most sends on ``key`` inside any trailing ``window_s``."""
        times = sorted(self.sends.get(key, []))
        best = 0
        start = 0
        for end, stamp in enumerate(times):
            while stamp - times[start] >= window_s:
                start += 1
            best = max(best, end - start + 1)
        return best

    async def handler(self, request: httpx.Request) -> httpx.Response:
        auth = request.headers.get("authorization", "")
        secret = auth[7:] if auth.lower().startswith("bearer ") else ""
        key = self._key_for_secret.get(secret)
        if key is None:
            self.unknown += 1
            return httpx.Response(503, json={"error": {"message": "unknown hop"}})
        nth = len(self.sends[key])
        self.sends[key].append(time.monotonic())
        body: dict[str, Any] = json.loads(request.content or b"{}")
        scripted = self.script(key, nth) if self.script is not None else None
        if scripted is not None:
            status, headers = scripted
            return httpx.Response(
                status, headers=headers, json={"error": {"message": f"scripted {status}"}}
            )
        self._enter(key)
        if body.get("stream"):
            return httpx.Response(
                200,
                headers={"content-type": "text/event-stream"},
                stream=_ClosableStream(self._sse(key)),
            )
        try:
            await asyncio.sleep(self.delay_s)
        finally:
            self._leave(key)
        return httpx.Response(
            200,
            json={
                "id": "mock",
                "object": "chat.completion",
                "choices": [{"index": 0, "message": {"role": "assistant", "content": "ok"}}],
                "usage": {"prompt_tokens": 3, "completion_tokens": 2, "total_tokens": 5},
            },
        )

    async def _sse(self, key: str) -> AsyncIterator[bytes]:
        try:
            for n in range(5):
                await asyncio.sleep(self.chunk_delay_s)
                frame = {"id": f"c{n}", "choices": [{"delta": {"content": "x"}}]}
                yield f"data: {json.dumps(frame)}\n\n".encode()
            yield b"data: [DONE]\n\n"
        finally:
            self._leave(key)


class _ClosableStream(httpx.AsyncByteStream):
    """Closing the response closes the body, as a real connection would."""

    def __init__(self, gen: AsyncIterator[bytes]) -> None:
        self._gen = gen

    async def __aiter__(self) -> AsyncIterator[bytes]:
        async for chunk in self._gen:
            yield chunk

    async def aclose(self) -> None:
        closer = getattr(self._gen, "aclose", None)
        if closer is not None:
            await closer()


@contextmanager
def patched_upstream(mock: MockUpstream) -> Iterator[type[httpx.AsyncClient]]:
    """Route every ``httpx.AsyncClient`` to ``mock``. Yields the real class."""
    real = httpx.AsyncClient
    transport = httpx.MockTransport(mock.handler)

    class _MockedClient(real):  # type: ignore[misc,valid-type]
        def __init__(self, *args: Any, **kwargs: Any) -> None:
            kwargs["transport"] = transport
            super().__init__(*args, **kwargs)

    with patch.object(httpx, "AsyncClient", _MockedClient):
        yield real
