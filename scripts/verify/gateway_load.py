#!/usr/bin/env python3
"""Loopback gateway load: mock 200 ms upstream, chat req/s, healthz p95.

Forces a temporary OPENVAULT_HOME. Does not read or write the operator vault.
Does not set OPENVAULT_ALLOW_PUBLIC_BIND. Binds 127.0.0.1 only.
Does not print tokens, keys, or the admin credential.

Run from the OpenMW uv env:

    cd OpenMW && uv run python ../scripts/verify/gateway_load.py
"""

from __future__ import annotations

import json
import os
import shutil
import socket
import statistics
import sys
import tempfile
import threading
import time
from concurrent.futures import ThreadPoolExecutor, as_completed
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

_UPSTREAM_SLEEP_S = 0.200
_CHAT_SECONDS = 6.0
_WARMUP_S = 1.0
_CONCURRENCIES = (10, 50, 100)
_HEALTHZ_SAMPLES = 200
_tls = threading.local()


def _scrub(text: str) -> str:
    out: list[str] = []
    for token in text.split():
        if token.startswith("ov_") or token.startswith("ovm_") or token.startswith("sk-"):
            out.append("[redacted]")
        else:
            out.append(token)
    return " ".join(out)


def _free_loopback_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.bind(("127.0.0.1", 0))
        sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        return int(sock.getsockname()[1])


class _UpstreamHandler(BaseHTTPRequestHandler):
    def do_POST(self) -> None:  # noqa: N802
        length = int(self.headers.get("Content-Length") or "0")
        if length:
            self.rfile.read(length)
        time.sleep(_UPSTREAM_SLEEP_S)
        body = json.dumps(
            {
                "id": "load",
                "object": "chat.completion",
                "choices": [
                    {
                        "index": 0,
                        "message": {"role": "assistant", "content": "ok"},
                        "finish_reason": "stop",
                    }
                ],
                "usage": {"prompt_tokens": 3, "completion_tokens": 1, "total_tokens": 4},
            }
        ).encode("utf-8")
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, format: str, *args: object) -> None:  # noqa: A003
        return


def _p95(samples: list[float]) -> float:
    if not samples:
        return 0.0
    ordered = sorted(samples)
    index = min(len(ordered) - 1, max(0, int(round(0.95 * (len(ordered) - 1)))))
    return ordered[index]


def _http() -> Any:
    import httpx

    client = getattr(_tls, "client", None)
    if client is None:
        client = httpx.Client(timeout=30.0)
        _tls.client = client
    return client


def _chat_once(url: str) -> tuple[int, float]:
    started = time.perf_counter()
    resp = _http().post(
        f"{url}/v1/chat/completions",
        json={
            "model": "openai/gpt-oss-120b",
            "messages": [{"role": "user", "content": "ping"}],
        },
    )
    return resp.status_code, time.perf_counter() - started


def _healthz_once(url: str) -> tuple[int, float]:
    started = time.perf_counter()
    resp = _http().get(f"{url}/api/healthz")
    return resp.status_code, time.perf_counter() - started


def _measure_chat(url: str, concurrency: int, seconds: float) -> dict[str, Any]:
    stop_at = time.perf_counter() + seconds
    ok = 0
    fail = 0
    latencies: list[float] = []
    lock = threading.Lock()

    def _worker() -> None:
        nonlocal ok, fail
        while time.perf_counter() < stop_at:
            try:
                status, elapsed = _chat_once(url)
            except Exception:
                with lock:
                    fail += 1
                continue
            with lock:
                if status == 200:
                    ok += 1
                    latencies.append(elapsed)
                else:
                    fail += 1

    threads = [threading.Thread(target=_worker, daemon=True) for _ in range(concurrency)]
    started = time.perf_counter()
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join()
    wall = max(0.001, time.perf_counter() - started)
    return {
        "concurrency": concurrency,
        "ok": ok,
        "fail": fail,
        "req_per_s": round(ok / wall, 2),
        "chat_p95_s": round(_p95(latencies), 4),
    }


def _measure_healthz_during_chat(url: str, concurrency: int) -> dict[str, Any]:
    stop = threading.Event()

    def _chat_load() -> None:
        while not stop.is_set():
            try:
                _chat_once(url)
            except Exception:
                continue

    loaders = [threading.Thread(target=_chat_load, daemon=True) for _ in range(concurrency)]
    for thread in loaders:
        thread.start()
    time.sleep(_WARMUP_S)
    samples: list[float] = []
    fail = 0
    # Chat load is already at `concurrency`. Probe healthz with a small pool so
    # the p95 is "snappy under chat load", not a second 100-wide healthz flood.
    probes = min(8, max(2, concurrency))
    with ThreadPoolExecutor(max_workers=probes) as pool:
        futs = [pool.submit(_healthz_once, url) for _ in range(_HEALTHZ_SAMPLES)]
        for fut in as_completed(futs):
            try:
                status, elapsed = fut.result()
            except Exception:
                fail += 1
                continue
            if status == 200:
                samples.append(elapsed)
            else:
                fail += 1
    stop.set()
    p95_ms = round(_p95(samples) * 1000.0, 2)
    median_ms = round((statistics.median(samples) * 1000.0) if samples else 0.0, 2)
    return {
        "concurrency": concurrency,
        "healthz_ok": len(samples),
        "healthz_fail": fail,
        "healthz_p95_ms": p95_ms,
        "healthz_median_ms": median_ms,
    }


def main() -> int:
    if os.environ.get("OPENVAULT_ALLOW_PUBLIC_BIND"):
        raise SystemExit("gateway-load fail OPENVAULT_ALLOW_PUBLIC_BIND must stay unset")
    home = Path(tempfile.mkdtemp(prefix="ov-gw-load-"))
    os.environ["OPENVAULT_HOME"] = str(home)
    os.environ.pop("OPENVAULT_ALLOW_PUBLIC_BIND", None)
    os.environ.pop("OPENVAULT_REQUIRE_API_KEY", None)
    os.environ.pop("OPENVAULT_ROUTE_POLICY", None)
    os.environ.pop("OPENVAULT_REDIS_URL", None)
    os.environ.pop("OV_SEAT_PLANE", None)
    upstream_port = _free_loopback_port()
    gateway_port = _free_loopback_port()
    upstream = ThreadingHTTPServer(("127.0.0.1", upstream_port), _UpstreamHandler)
    upstream_thread = threading.Thread(target=upstream.serve_forever, daemon=True)
    upstream_thread.start()
    server: Any = None
    try:
        import logging

        import structlog
        import uvicorn
        from cryptography.fernet import Fernet

        from openmw.openvault.app import create_app
        from openmw.openvault.vault.crypto import Seal
        from openmw.openvault.vault.store import KeyVault

        # Info proxy lines on a piped stdout stall the event loop (pipe full).
        _devnull = open(os.devnull, "w", encoding="utf-8")
        logging.basicConfig(level=logging.ERROR, stream=_devnull)
        logging.getLogger().setLevel(logging.ERROR)
        structlog.configure(
            wrapper_class=structlog.make_filtering_bound_logger(logging.ERROR),
            logger_factory=structlog.PrintLoggerFactory(file=_devnull),
            processors=[structlog.processors.JSONRenderer()],
            cache_logger_on_first_use=True,
        )

        vault = KeyVault(db_path=home / "keys.db", seal=Seal(Fernet.generate_key()))
        rec = vault.create(
            label="load-groq",
            provider="groq",
            secret="sk-test-load-stub-only",
            role="free",
            priority=0,
            base_url=f"http://127.0.0.1:{upstream_port}/openai/v1",
        )
        vault.set_precheck(rec.id, status="ok", latency_ms=1.0, error=None)
        app = create_app(
            vault=vault,
            mock_health=True,
            enable_precheck_loop=False,
            cortex_url="http://127.0.0.1:9",
        )
        config = uvicorn.Config(
            app,
            host="127.0.0.1",
            port=gateway_port,
            log_level="warning",
            access_log=False,
            proxy_headers=False,
        )
        server = uvicorn.Server(config)
        gateway_thread = threading.Thread(target=server.run, daemon=True)
        gateway_thread.start()
        deadline = time.time() + 15
        ready = False
        while time.time() < deadline:
            try:
                status, _elapsed = _healthz_once(f"http://127.0.0.1:{gateway_port}")
            except Exception:
                time.sleep(0.05)
                continue
            if status == 200:
                ready = True
                break
            time.sleep(0.05)
        if not ready:
            raise SystemExit("gateway-load fail gateway did not become ready on loopback")
        base = f"http://127.0.0.1:{gateway_port}"
        rows: list[dict[str, Any]] = []
        for concurrency in _CONCURRENCIES:
            chat = _measure_chat(base, concurrency, _CHAT_SECONDS)
            health = _measure_healthz_during_chat(base, concurrency)
            rows.append({**chat, **health})
        report = {
            "bind": "127.0.0.1",
            "upstream_sleep_s": _UPSTREAM_SLEEP_S,
            "chat_seconds": _CHAT_SECONDS,
            "rows": rows,
        }
        print(json.dumps(report, indent=2))
        return 0
    except Exception as exc:
        print(_scrub(f"gateway-load fail {type(exc).__name__}: {exc}"), file=sys.stderr)
        return 1
    finally:
        if server is not None:
            server.should_exit = True
        upstream.shutdown()
        shutil.rmtree(home, ignore_errors=True)


if __name__ == "__main__":
    raise SystemExit(main())
