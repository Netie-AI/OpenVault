"""Shared helpers for the OV-DEV-TEST-MODE tests.

Every test builds its own throwaway vault under ``tmp_path``. No real vault,
passphrase or key is read. The upstream is ``httpx.MockTransport``: the real
proxy code builds a real ``httpx.AsyncClient``, only the transport is fake.
"""

from __future__ import annotations

import json
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from pathlib import Path
from typing import Any
from unittest.mock import patch

import httpx
import pytest

#: Env that would change what these tests measure if it leaked in from the shell.
_CLEARED_ENV = (
    "OPENVAULT_DEV_MODE",
    "OPENVAULT_LOOKUP_CACHE",
    "OPENVAULT_LOOKUP_CACHE_TTL_S",
    "OPENVAULT_REQUIRE_API_KEY",
    "OPENVAULT_ALLOW_PUBLIC_BIND",
    "OPENVAULT_ADMIN_TOKEN_PATH",
    "OPENVAULT_ROUTE_POLICY",
    "OPENVAULT_LOCAL_BASE_URL",
    "OPENVAULT_LOCAL_MODEL",
    "OPENVAULT_CLI_SHIM_ARGV",
    "OV_SEAT_PLANE",
    "OV_ASK_BUDGET",
)

UPSTREAM_BASE = "https://upstream.test/v1"
CHAT: dict[str, Any] = {
    "model": "auto",
    "messages": [{"role": "user", "content": "hi"}],
    "max_tokens": 8,
}


def clear_env(monkeypatch: pytest.MonkeyPatch) -> None:
    for name in _CLEARED_ENV:
        monkeypatch.delenv(name, raising=False)


def free_openai_policy(tmp_path: Path) -> Path:
    """Mark the test upstream free, so the paid-hop cap rule does not 402 it."""
    path = tmp_path / "ov-test-policy.json"
    path.write_text(json.dumps({"models": {"openai/*": {"free": True}}}), encoding="utf-8")
    return path


def enter_dev_env(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    """Dev mode on, throwaway home, test policy. Returns the dev home."""
    clear_env(monkeypatch)
    home = tmp_path / "ov-dev-home"
    monkeypatch.setenv("OPENVAULT_HOME", str(home))
    monkeypatch.setenv("OPENVAULT_DEV_MODE", "1")
    monkeypatch.setenv("OPENVAULT_ROUTE_POLICY", str(free_openai_policy(tmp_path)))
    return home


def completion(content: str = "ok", *, total: int = 4) -> dict[str, Any]:
    return {
        "id": "chatcmpl-test",
        "object": "chat.completion",
        "model": "gpt-4o-mini",
        "choices": [
            {
                "index": 0,
                "message": {"role": "assistant", "content": content},
                "finish_reason": "stop",
            }
        ],
        "usage": {"prompt_tokens": total - 1, "completion_tokens": 1, "total_tokens": total},
    }


def ok_handler(request: httpx.Request) -> httpx.Response:
    return httpx.Response(200, json=completion())


@contextmanager
def mocked_upstream(
    handler: Callable[[httpx.Request], httpx.Response] = ok_handler,
) -> Iterator[list[httpx.Request]]:
    """Patch the proxy's AsyncClient onto a MockTransport. Yields received requests."""
    seen: list[httpx.Request] = []
    real = httpx.AsyncClient

    def _record(request: httpx.Request) -> httpx.Response:
        seen.append(request)
        return handler(request)

    def _client(*args: Any, **kwargs: Any) -> httpx.AsyncClient:
        kwargs["transport"] = httpx.MockTransport(_record)
        return real(*args, **kwargs)

    with patch("openmw.openvault.vault.proxy.httpx.AsyncClient", side_effect=_client):
        yield seen


def add_upstream_key(
    client: Any, *, provider: str = "openai", base_url: str = UPSTREAM_BASE
) -> str:
    """Vault a test upstream key through the real custody API. Returns its id."""
    from openmw.openvault.vault.admin_token import admin_headers

    resp = client.post(
        "/api/keys",
        headers=admin_headers(),
        json={
            "label": f"test-upstream-{provider}",
            "provider": provider,
            "secret": "sk-test-not-a-real-key-000000",
            "role": "primary",
            "priority": 0,
            "base_url": base_url,
        },
    )
    assert resp.status_code == 200, resp.text
    body = resp.json()
    return str(body.get("id") or body.get("key", {}).get("id"))
