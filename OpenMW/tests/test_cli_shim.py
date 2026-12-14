"""OV-DEV-TEST-MODE local model route: the CLI shim behind the LOCAL-1 hop.

The "CLI" in these tests is a small Python script in ``tmp_path`` run as a real
subprocess. No Claude Code, Cursor or Grok binary is started, and nothing
leaves the machine.
"""

from __future__ import annotations

import json
import socket
import sys
import threading
import time
from collections.abc import Iterator
from pathlib import Path
from typing import Any

import httpx
import pytest
import uvicorn
from fastapi.testclient import TestClient
from ov_dev_support import enter_dev_env
from typer.testing import CliRunner

from openmw.cli import app as cli_app
from openmw.openvault.app import create_app
from openmw.openvault.budget_lease import Budget, BudgetLease, dev_admin_headers
from openmw.openvault.dev_mode import open_dev_vault
from openmw.openvault.vault.cli_shim import (
    BACKENDS,
    CLI_SHIM_ARGV_ENV,
    CliBackend,
    build_shim_app,
    child_env,
    flatten_messages,
    resolve_backend,
)

_FAKE_JSON_CLI = r"""
import json, os, sys
prompt = sys.stdin.read() if len(sys.argv) < 2 else sys.argv[-1]
leaked = sorted(k for k in os.environ if k.startswith("ANTHROPIC_"))
print(json.dumps({
    "type": "result", "subtype": "success", "is_error": False,
    "result": "echo:" + prompt + "|leaked:" + ",".join(leaked),
    "usage": {"input_tokens": 11, "output_tokens": 2},
}))
"""

_FAKE_TEXT_CLI = r"""
import sys
# An arg-prompt CLI gets a closed stdin, never the server's own.
print("text:" + sys.argv[-1] + "|stdin:" + repr(sys.stdin.read()))
"""


def _script(tmp_path: Path, name: str, body: str) -> list[str]:
    path = tmp_path / name
    path.write_text(body, encoding="utf-8")
    return [sys.executable, "-I", str(path)]


@pytest.fixture
def json_backend(tmp_path: Path) -> CliBackend:
    return CliBackend(
        "claude-code", tuple(_script(tmp_path, "fake_claude.py", _FAKE_JSON_CLI)), "stdin", "json"
    )


class TestShimUnit:
    def test_backends_are_the_three_cli_routes(self) -> None:
        assert set(BACKENDS) == {"claude-code", "cursor", "grok"}
        assert BACKENDS["claude-code"].argv[0] == "claude"
        assert BACKENDS["cursor"].argv[0] == "cursor-agent"
        assert BACKENDS["grok"].argv[0] == "grok"

    def test_child_env_drops_every_anthropic_api_switch(self) -> None:
        env = child_env(
            {
                "PATH": "/bin",
                "ANTHROPIC_API_KEY": "x",
                "ANTHROPIC_AUTH_TOKEN": "x",
                "ANTHROPIC_BASE_URL": "x",
                "CLAUDE_CODE_USE_BEDROCK": "1",
                "CLAUDE_CODE_USE_VERTEX": "1",
                "XAI_API_KEY": "kept-for-grok",
            }
        )
        assert env == {"PATH": "/bin", "XAI_API_KEY": "kept-for-grok"}

    def test_flatten_keeps_roles_and_text_parts(self) -> None:
        prompt = flatten_messages(
            [
                {"role": "system", "content": "be brief"},
                {"role": "user", "content": [{"type": "text", "text": "hi"}, {"type": "image"}]},
                {"role": "assistant", "content": ""},
            ]
        )
        assert prompt == "system: be brief\n\nuser: hi"

    def test_argv_override(self, monkeypatch: pytest.MonkeyPatch) -> None:
        monkeypatch.setenv(CLI_SHIM_ARGV_ENV, json.dumps(["/opt/grok", "--prompt"]))
        assert resolve_backend("grok").argv == ("/opt/grok", "--prompt")
        monkeypatch.setenv(CLI_SHIM_ARGV_ENV, "not json")
        with pytest.raises(ValueError):
            resolve_backend("grok")
        monkeypatch.delenv(CLI_SHIM_ARGV_ENV)
        with pytest.raises(ValueError, match="unknown backend"):
            resolve_backend("anthropic-api")


class TestShimHttp:
    def test_json_cli_answers_as_openai_chat(
        self, json_backend: CliBackend, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        monkeypatch.setenv("ANTHROPIC_API_KEY", "must-not-reach-the-cli")
        client = TestClient(build_shim_app(json_backend, timeout_s=30))
        assert client.get("/v1/models").json()["data"][0]["id"] == "claude-code"
        resp = client.post(
            "/v1/chat/completions",
            json={"model": "claude-code", "messages": [{"role": "user", "content": "ping"}]},
        )
        assert resp.status_code == 200, resp.text
        body = resp.json()
        assert body["choices"][0]["message"]["content"] == "echo:user: ping|leaked:"
        assert body["usage"] == {"prompt_tokens": 11, "completion_tokens": 2, "total_tokens": 13}

    def test_text_cli_has_no_invented_usage(self, tmp_path: Path) -> None:
        argv = tuple(_script(tmp_path, "g.py", _FAKE_TEXT_CLI))
        backend = CliBackend("grok", argv, "arg", "text")
        resp = TestClient(build_shim_app(backend, timeout_s=30)).post(
            "/v1/chat/completions", json={"messages": [{"role": "user", "content": "yo"}]}
        )
        assert resp.status_code == 200
        assert resp.json()["choices"][0]["message"]["content"] == "text:user: yo|stdin:''"
        assert "usage" not in resp.json()

    @pytest.mark.parametrize(
        ("script", "status", "error_type"),
        [
            ("import sys; sys.exit(3)", 502, "cli_shim_failed"),
            ("print('not json')", 502, "cli_shim_bad_output"),
            (
                "import json; print(json.dumps({'is_error': True, 'result': 'x'}))",
                502,
                "cli_shim_failed",
            ),
            ("import time; time.sleep(5)", 504, "cli_shim_timeout"),
        ],
    )
    def test_cli_failures_are_typed(
        self, tmp_path: Path, script: str, status: int, error_type: str
    ) -> None:
        backend = CliBackend(
            "claude-code", tuple(_script(tmp_path, "bad.py", script)), "stdin", "json"
        )
        resp = TestClient(build_shim_app(backend, timeout_s=1)).post(
            "/v1/chat/completions", json={"messages": [{"role": "user", "content": "x"}]}
        )
        assert resp.status_code == status
        assert resp.json()["error"]["type"] == error_type

    def test_missing_cli_is_503(self) -> None:
        backend = CliBackend("claude-code", ("/nonexistent/claude-binary",), "stdin", "json")
        resp = TestClient(build_shim_app(backend, timeout_s=5)).post(
            "/v1/chat/completions", json={"messages": [{"role": "user", "content": "x"}]}
        )
        assert resp.status_code == 503
        assert resp.json()["error"]["type"] == "cli_shim_cli_missing"

    def test_wrong_model_and_stream_are_refused(self, json_backend: CliBackend) -> None:
        client = TestClient(build_shim_app(json_backend, timeout_s=5))
        msgs = [{"role": "user", "content": "x"}]
        assert (
            client.post(
                "/v1/chat/completions", json={"model": "gpt-4o", "messages": msgs}
            ).status_code
            == 404
        )
        assert (
            client.post("/v1/chat/completions", json={"messages": msgs, "stream": True}).status_code
            == 400
        )

    def test_cli_command_refuses_a_lan_bind(self) -> None:
        result = CliRunner().invoke(cli_app, ["cli-shim", "--host", "0.0.0.0"])
        assert result.exit_code == 2
        assert "loopback only" in result.output


# ─── end to end: dev OpenVault -> LOCAL-1 hop -> shim -> fake CLI ────────────


def _free_port() -> int:
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return int(sock.getsockname()[1])


@pytest.fixture
def shim_url(json_backend: CliBackend) -> Iterator[str]:
    """The shim on a real loopback socket, as `openmw cli-shim` would serve it."""
    port = _free_port()
    server = uvicorn.Server(
        uvicorn.Config(
            build_shim_app(json_backend, timeout_s=30),
            host="127.0.0.1",
            port=port,
            log_level="warning",
        )
    )
    thread = threading.Thread(target=server.run, daemon=True)
    thread.start()
    deadline = time.monotonic() + 10
    while not server.started:
        if time.monotonic() > deadline:
            raise RuntimeError("shim did not start")
        time.sleep(0.02)
    yield f"http://127.0.0.1:{port}/v1"
    server.should_exit = True
    thread.join(timeout=10)


def test_dev_openvault_routes_local_only_through_the_shim(
    shim_url: str, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    home = enter_dev_env(tmp_path, monkeypatch)
    monkeypatch.setenv("OPENVAULT_LOCAL_BASE_URL", shim_url)
    monkeypatch.setenv("OPENVAULT_LOCAL_MODEL", "claude-code")
    monkeypatch.setenv("ANTHROPIC_API_KEY", "must-not-reach-the-cli")
    app = create_app(
        vault=open_dev_vault(),
        mock_health=True,
        enable_precheck_loop=False,
        cortex_url="http://127.0.0.1:9",
    )
    client = TestClient(app, client=("127.0.0.1", 5555))
    lease = BudgetLease.open(client, Budget(max_calls=2), admin=dev_admin_headers(home))
    body: dict[str, Any] = {
        "model": "claude-code",
        "local_only": True,
        "messages": [{"role": "user", "content": "route me"}],
    }
    resp = lease.chat(body)
    assert resp.status_code == 200, resp.text
    out = resp.json()
    assert out["served_local"] is True
    assert out["served_model"] == "claude-code"
    assert out["choices"][0]["message"]["content"] == "echo:user: route me|leaked:"
    report = lease.close()
    assert report.calls == 1
    rows = client.get("/api/usage", params={"api_key_id": lease.key_id}).json()["events"]
    assert [(r["status"], r["total_tokens"], r["estimated"]) for r in rows] == [(200, 13, False)]
    # The shim is a plain loopback HTTP service; nothing about it is Anthropic.
    assert httpx.URL(shim_url).host == "127.0.0.1"
