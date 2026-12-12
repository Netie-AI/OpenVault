"""Ops gaps: readyz, drain, log rotation, metrics gating, request ids."""

from __future__ import annotations

import asyncio
import logging
import time
from pathlib import Path

import pytest
import structlog
from conftest import inject_admin_credential, issue_key
from cryptography.fernet import Fernet
from fastapi.testclient import TestClient

from openmw.openvault.app import create_app
from openmw.openvault.vault.admin_token import admin_headers
from openmw.openvault.vault.crypto import Seal
from openmw.openvault.vault.ops_http import (
    REQUEST_ID_HEADER,
    DrainGate,
    parse_request_id,
)
from openmw.openvault.vault.ops_log import configure_api_logging, make_rotating_handler
from openmw.openvault.vault.ops_metrics import render_metrics, reset_metrics
from openmw.openvault.vault.proxy import _ledger_attempt
from openmw.openvault.vault.store import KeyVault

PASSPHRASE = "correct-horse-battery-staple"


def _app(home: Path):
    vault = KeyVault(db_path=home / "keys.db", seal=Seal(Fernet.generate_key()))
    return create_app(
        vault=vault,
        mock_health=True,
        enable_precheck_loop=False,
        cortex_url="http://127.0.0.1:9",
    )


@pytest.fixture()
def home(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    root = tmp_path / "ovhome"
    monkeypatch.setenv("OPENVAULT_HOME", str(root))
    monkeypatch.delenv("OPENVAULT_REDIS_URL", raising=False)
    reset_metrics()
    return root


def test_readyz_sealed_vs_ready(home: Path) -> None:
    first = TestClient(
        create_app(mock_health=True, enable_precheck_loop=False, cortex_url="http://127.0.0.1:9"),
        client=("127.0.0.1", 5555),
    )
    live = first.get("/api/readyz")
    assert live.status_code == 200, live.text
    assert live.json()["status"] == "ready"
    assert live.json()["sealed"] is False
    assert live.json()["dependencies"]["vault"] == "unsealed"
    assert live.json()["dependencies"]["keys_db"] == "ok"
    assert live.json()["dependencies"]["redis"] == "disabled"
    assert first.get("/api/healthz").status_code == 200
    assert first.post("/api/vault/passphrase", json={"passphrase": PASSPHRASE}).status_code == 200

    restarted = TestClient(
        create_app(mock_health=True, enable_precheck_loop=False, cortex_url="http://127.0.0.1:9"),
        client=("127.0.0.1", 5555),
    )
    health = restarted.get("/api/healthz")
    assert health.status_code == 200
    assert health.json()["status"] == "ok"
    sealed = restarted.get("/api/readyz")
    assert sealed.status_code == 503, sealed.text
    body = sealed.json()
    assert body["status"] == "not_ready"
    assert body["sealed"] is True
    assert body["draining"] is False
    assert body["dependencies"]["vault"] == "sealed"
    assert "OPENVAULT_REDIS_URL" not in sealed.text
    assert "ov_" not in sealed.text
    unseal = restarted.post("/api/vault/unseal", json={"passphrase": PASSPHRASE})
    assert unseal.status_code == 200, unseal.text
    ready = restarted.get("/api/readyz")
    assert ready.status_code == 200, ready.text
    assert ready.json()["sealed"] is False
    assert ready.json()["status"] == "ready"


def test_drain_503s_new_work_healthz_stays_up(home: Path) -> None:
    app = _app(home)
    client = TestClient(app, client=("127.0.0.1", 5555))
    app.state.drain.begin()
    health = client.get("/api/healthz")
    assert health.status_code == 200
    ready = client.get("/api/readyz")
    assert ready.status_code == 503
    assert ready.json()["draining"] is True
    assert ready.json()["status"] == "not_ready"
    usage = client.get("/api/usage")
    assert usage.status_code == 503
    assert usage.json()["error"]["type"] == "openvault_draining"
    assert usage.headers.get(REQUEST_ID_HEADER)


def test_drain_waits_until_in_flight_leave() -> None:
    gate = DrainGate()
    gate.enter()
    gate.begin()

    async def run() -> None:
        waiter = asyncio.create_task(gate.wait_idle(2.0))
        await asyncio.sleep(0.05)
        assert not waiter.done()
        gate.leave()
        assert await waiter is True

    asyncio.run(run())


def test_log_rotation_rolls_at_size_and_count_limits(tmp_path: Path) -> None:
    path = tmp_path / "ov-api.log"
    handler = make_rotating_handler(path, max_bytes=400, backup_count=2)
    logger = logging.getLogger("openvault.ops_rotation_test")
    logger.handlers.clear()
    logger.setLevel(logging.INFO)
    logger.addHandler(handler)
    logger.propagate = False
    try:
        for index in range(80):
            logger.info("rotation-probe-%s %s", index, "x" * 60)
        handler.flush()
        handler.close()
    finally:
        logger.removeHandler(handler)
    assert path.is_file()
    assert (tmp_path / "ov-api.log.1").is_file()
    assert not (tmp_path / "ov-api.log.3").exists()
    assert path.stat().st_mode & 0o077 == 0


def test_rotating_log_includes_request_id(tmp_path: Path) -> None:
    path = tmp_path / "ov-api.log"
    saved = structlog.get_config()
    root = logging.getLogger()
    before = list(root.handlers)
    try:
        handler = configure_api_logging(log_path=path)
        assert handler is not None
        structlog.contextvars.bind_contextvars(request_id="req-test-1")
        structlog.get_logger("openvault.ops").info("ops_probe")
        structlog.contextvars.unbind_contextvars("request_id")
        for item in list(root.handlers):
            item.flush()
        text = path.read_text(encoding="utf-8")
        assert "req-test-1" in text
        assert "ops_probe" in text
        assert "ov_" not in text
    finally:
        structlog.configure(**saved)
        for item in list(root.handlers):
            if item not in before:
                root.removeHandler(item)
                item.close()


def test_metrics_output_and_auth_gating(home: Path) -> None:
    app = _app(home)
    loop = TestClient(app, client=("127.0.0.1", 5555))
    assert loop.get("/api/healthz").status_code == 200
    scraped = loop.get("/api/metrics")
    assert scraped.status_code == 200, scraped.text
    assert scraped.headers["content-type"].startswith("text/plain")
    body = scraped.text
    assert "openvault_http_requests_total" in body
    assert "openvault_http_request_duration_seconds" in body
    assert "openvault_provider_requests_total" in body
    assert "openvault_walk_depth" in body
    assert "/api/healthz" in body
    assert "ov_" not in body

    _, key_headers = issue_key(loop)
    token = inject_admin_credential.set(False)
    try:
        assert loop.get("/api/metrics").status_code == 401
        assert loop.get("/api/metrics", headers=key_headers).status_code == 401
        remote = TestClient(app, client=("8.8.8.8", 5555))
        assert remote.get("/api/metrics").status_code == 401
        assert remote.get("/api/metrics", headers=admin_headers()).status_code == 401
        mixed = {**admin_headers(), **key_headers}
        assert remote.get("/api/metrics", headers=mixed).status_code == 403
    finally:
        inject_admin_credential.reset(token)


def test_provider_and_walk_metrics_render(tmp_path: Path) -> None:
    reset_metrics()
    vault = KeyVault(db_path=tmp_path / "keys.db", seal=Seal(Fernet.generate_key()))
    started = time.perf_counter()
    _ledger_attempt(
        vault,
        request_id="r1",
        key_id="k1",
        model="m",
        status="200",
        started=started,
        reason="",
        provider="groq",
    )
    _ledger_attempt(
        vault,
        request_id="r2",
        key_id="k2",
        model="m",
        status="429",
        started=started,
        reason="rate",
        provider="groq",
    )
    from openmw.openvault.vault.ops_metrics import record_walk_depth

    record_walk_depth(3)
    text = render_metrics()
    assert 'openvault_provider_requests_total{provider="groq",result="success"} 1' in text
    assert 'openvault_provider_requests_total{provider="groq",result="failure"} 1' in text
    assert "openvault_walk_depth_count 1" in text
    assert 'openvault_walk_depth_bucket{le="3"} 1' in text


def test_request_id_round_trip(home: Path) -> None:
    client = TestClient(_app(home), client=("127.0.0.1", 5555))
    echoed = client.get("/api/healthz", headers={REQUEST_ID_HEADER: "abc-123"})
    assert echoed.status_code == 200
    assert echoed.headers[REQUEST_ID_HEADER] == "abc-123"
    minted = client.get("/api/healthz")
    assert minted.headers[REQUEST_ID_HEADER]
    assert minted.headers[REQUEST_ID_HEADER] != "abc-123"
    assert len(minted.headers[REQUEST_ID_HEADER]) == 32
    refused = client.get("/api/healthz", headers={REQUEST_ID_HEADER: "not a valid id!!"})
    assert refused.headers[REQUEST_ID_HEADER] != "not a valid id!!"
    ready = client.get("/api/readyz", headers={REQUEST_ID_HEADER: "ready-1"})
    assert ready.headers[REQUEST_ID_HEADER] == "ready-1"


def test_parse_request_id_drops_secret_shaped_values() -> None:
    assert parse_request_id("ok-id") == "ok-id"
    assert parse_request_id("ov_this_looks_like_a_token") != "ov_this_looks_like_a_token"
    assert parse_request_id("a" * 200) != "a" * 200
    assert parse_request_id("has space") != "has space"
