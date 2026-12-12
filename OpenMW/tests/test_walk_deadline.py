"""Wall-clock walk deadline, latency skip, sticky auth_fail. No network."""

from __future__ import annotations

import asyncio
import time
from pathlib import Path
from typing import Any, ClassVar
from unittest.mock import AsyncMock, MagicMock, patch

import pytest
from cryptography.fernet import Fernet

from openmw.openvault.route.breaker import reset_all_circuit_breakers
from openmw.openvault.vault.chat_probe import probe_key_chat
from openmw.openvault.vault.crypto import Seal
from openmw.openvault.vault.fallback import FallbackManager
from openmw.openvault.vault.hop_attempts import (
    SLOW_HOP_MS,
    hop_skip_reason,
    hop_slow_rank,
    recent_hop_stats,
    record_hop_attempt,
)
from openmw.openvault.vault.precheck import PrecheckResult, precheck_one
from openmw.openvault.vault.proxy import chat_completions
from openmw.openvault.vault.store import KeyVault
from openmw.openvault.vault.usage_store import HopTrace
from openmw.openvault.vault.walk_deadline import (
    DEFAULT_WALK_DEADLINE_S,
    MAX_WAIT_HEADER,
    WALK_DEADLINE_MAX_S,
    WALK_DEADLINE_MIN_S,
    WALK_TIMEOUT_TYPE,
    WalkDeadline,
    default_walk_deadline_s,
    parse_max_wait_s,
)

_GROQ = "https://api.groq.com/openai/v1"
_NVIDIA = "https://integrate.api.nvidia.com/v1"
_SECRET = "sk-test-ov-walk-not-a-key"


@pytest.fixture(autouse=True)
def _reset_breakers() -> None:
    reset_all_circuit_breakers()
    yield
    reset_all_circuit_breakers()


@pytest.fixture()
def vault(tmp_path: Path) -> KeyVault:
    return KeyVault(db_path=tmp_path / "keys.db", seal=Seal(Fernet.generate_key()))


class _Clock:
    def __init__(self, start: float = 100.0) -> None:
        self.t = start

    def __call__(self) -> float:
        return self.t

    def advance(self, seconds: float) -> None:
        self.t += seconds


def _key(vault: KeyVault, provider: str, *, priority: int = 0, base_url: str) -> Any:
    record = vault.create(
        label=provider,
        provider=provider,
        secret=f"{_SECRET}-{provider}",
        role="primary",
        priority=priority,
        base_url=base_url,
    )
    vault.set_precheck(record.id, status="ok", latency_ms=5.0, error=None)
    return record


def _ok(model: str = "m") -> MagicMock:
    resp = MagicMock()
    resp.status_code = 200
    resp.text = ""
    resp.headers = {}
    resp.json = MagicMock(
        return_value={
            "id": "chatcmpl-mock",
            "model": model,
            "choices": [{"message": {"role": "assistant", "content": "ok"}}],
            "usage": {"prompt_tokens": 4, "completion_tokens": 2, "total_tokens": 6},
        }
    )
    return resp


def _fail(status: int) -> MagicMock:
    resp = MagicMock()
    resp.status_code = status
    resp.text = "upstream unavailable"
    resp.headers = {}
    resp.json = MagicMock(return_value={"error": "unavailable"})
    return resp


class _Recorder:
    def __init__(
        self,
        *responses: MagicMock,
        clock: _Clock | None = None,
        step_s: float = 0.0,
    ) -> None:
        self.urls: list[str] = []
        self._responses = list(responses)
        self._clock = clock
        self._step_s = step_s
        mock = MagicMock()
        mock.post = AsyncMock(side_effect=self._post)
        mock.__aenter__ = AsyncMock(return_value=mock)
        mock.__aexit__ = AsyncMock(return_value=None)
        mock.aclose = AsyncMock(return_value=None)
        self.mock = mock

    async def _post(self, url: str, **kwargs: Any) -> MagicMock:
        self.urls.append(url)
        if self._clock is not None and self._step_s:
            self._clock.advance(self._step_s)
        if not self._responses:
            raise AssertionError(f"unexpected upstream call {url}")
        return self._responses.pop(0)


def _chat() -> dict[str, Any]:
    return {"model": "auto", "messages": [{"role": "user", "content": "hello"}]}


def test_parse_max_wait_clamps_and_ignores_junk() -> None:
    assert parse_max_wait_s(None) == DEFAULT_WALK_DEADLINE_S
    assert parse_max_wait_s("") == DEFAULT_WALK_DEADLINE_S
    assert parse_max_wait_s("nope") == DEFAULT_WALK_DEADLINE_S
    assert parse_max_wait_s("nan") == DEFAULT_WALK_DEADLINE_S
    assert parse_max_wait_s("0") == WALK_DEADLINE_MIN_S
    assert parse_max_wait_s("3600") == WALK_DEADLINE_MAX_S
    assert parse_max_wait_s("30") == 30.0
    assert MAX_WAIT_HEADER == "X-OpenVault-Max-Wait-S"
    assert default_walk_deadline_s({"OPENVAULT_WALK_DEADLINE_S": "12"}) == 12.0


def test_walk_stops_at_the_deadline(vault: KeyVault) -> None:
    groq = _key(vault, "groq", priority=0, base_url=_GROQ)
    nvidia = _key(vault, "nvidia", priority=1, base_url=_NVIDIA)
    del groq
    clock = _Clock()
    rec = _Recorder(_fail(503), _ok(), clock=clock, step_s=50.0)
    deadline = WalkDeadline(10.0, clock=clock)
    trace = HopTrace()
    mgr = FallbackManager(vault)

    with patch("openmw.openvault.vault.proxy.httpx.AsyncClient", return_value=rec.mock):
        status, payload = asyncio.run(
            chat_completions(vault, mgr, _chat(), trace=trace, deadline=deadline)
        )

    assert status == 504
    assert isinstance(payload, dict)
    assert payload["error"]["type"] == WALK_TIMEOUT_TYPE
    assert payload["error"]["deadline_s"] == 10.0
    assert trace.error_type == WALK_TIMEOUT_TYPE
    assert len(rec.urls) == 1
    assert rec.urls[0].startswith(_GROQ)
    assert nvidia.id not in (trace.vault_key_id or "")
    blob = str(payload) + str(rec.urls)
    assert _SECRET not in blob


def test_slow_hop_is_skipped_next_time(vault: KeyVault) -> None:
    nvidia = _key(vault, "nvidia", priority=0, base_url=_NVIDIA)
    groq = _key(vault, "groq", priority=1, base_url=_GROQ)
    now = time.time()
    for _ in range(2):
        record_hop_attempt(
            vault.db_path,
            request_id="prev",
            key_id=nvidia.id,
            model="nvidia/nemotron-3-super-120b-a12b",
            status="200",
            latency_ms=SLOW_HOP_MS + 5_000,
            reason="",
            ts=now,
            now=now,
        )
    stats = recent_hop_stats(vault.db_path, now=now + 1)
    assert hop_slow_rank(stats[nvidia.id]) == 1
    rec = _Recorder(_ok("openai/gpt-oss-20b"))
    mgr = FallbackManager(vault)

    with patch("openmw.openvault.vault.proxy.httpx.AsyncClient", return_value=rec.mock):
        status, payload = asyncio.run(chat_completions(vault, mgr, _chat()))

    assert status == 200
    assert isinstance(payload, dict)
    assert rec.urls == [f"{_GROQ}/chat/completions"]
    assert payload.get("served_provider") == "groq"
    assert groq.id
    assert nvidia.id not in rec.urls


def test_slow_hop_is_skipped_when_remaining_cannot_cover_it(vault: KeyVault) -> None:
    nvidia = _key(vault, "nvidia", priority=0, base_url=_NVIDIA)
    groq = _key(vault, "groq", priority=1, base_url=_GROQ)
    now = time.time()
    for _ in range(2):
        record_hop_attempt(
            vault.db_path,
            request_id="slow",
            key_id=nvidia.id,
            model="x",
            status="timeout",
            latency_ms=40_000,
            reason="timeout",
            ts=now,
            now=now,
        )
    stats = recent_hop_stats(vault.db_path, now=now + 1)[nvidia.id]
    assert hop_skip_reason(stats, remaining_s=10.0, hop_cap_s=20.0) is not None
    rec = _Recorder(_ok())
    clock = _Clock()
    deadline = WalkDeadline(10.0, clock=clock)
    mgr = FallbackManager(vault)

    with patch("openmw.openvault.vault.proxy.httpx.AsyncClient", return_value=rec.mock):
        status, payload = asyncio.run(chat_completions(vault, mgr, _chat(), deadline=deadline))

    assert status == 200
    assert rec.urls == [f"{_GROQ}/chat/completions"]
    assert groq.id
    blob = str(payload)
    assert _SECRET not in blob


def test_chat_403_stays_auth_fail_after_ok_precheck(vault: KeyVault) -> None:
    record = _key(vault, "groq", base_url=_GROQ)
    vault.set_precheck(record.id, status="auth_fail", latency_ms=None, error="HTTP 403")
    fake = PrecheckResult(record.id, "ok", 8.0, None)

    async def _probe(*_args: object, **_kwargs: object) -> PrecheckResult:
        return fake

    with patch("openmw.openvault.vault.precheck.probe_key", new=_probe):
        result = asyncio.run(precheck_one(vault, record.id))

    assert result.status == "auth_fail"
    stored = vault.get(record.id)
    assert stored is not None
    assert stored.precheck_status == "auth_fail"
    assert stored.last_error == "HTTP 403"
    picked = [row.id for row in FallbackManager(vault).ordered_candidates()]
    assert record.id not in picked
    assert _SECRET not in (stored.last_error or "")


def test_chat_probe_2xx_clears_auth_fail(vault: KeyVault) -> None:
    record = _key(vault, "groq", base_url=_GROQ)
    vault.set_precheck(record.id, status="auth_fail", latency_ms=None, error="HTTP 403")

    class _Resp:
        status_code = 200
        text = ""
        headers: ClassVar[dict[str, str]] = {}

    class _Client:
        async def post(self, *_args: object, **_kwargs: object) -> _Resp:
            return _Resp()

        async def aclose(self) -> None:
            return None

    mgr = FallbackManager(vault)
    result = asyncio.run(probe_key_chat(vault, mgr, record.id, client=_Client()))  # type: ignore[arg-type]
    assert result.status == "ok"
    stored = vault.get(record.id)
    assert stored is not None
    assert stored.precheck_status == "ok"
    assert stored.last_error is None
    assert record.id in [row.id for row in mgr.ordered_candidates()]
