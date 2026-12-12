"""In-process Prometheus text metrics for the custody API.

No third-party client. Labels are bounded: HTTP path is the Starlette route
template (or ``other``), provider is a catalog id, result is success/failure.
Request bodies, tokens, keys, and bind addresses never appear here.
"""

from __future__ import annotations

import math
import threading
from collections import defaultdict
from typing import Final

# Default Prometheus HTTP buckets (seconds).
_HTTP_BUCKETS: Final[tuple[float, ...]] = (
    0.005,
    0.01,
    0.025,
    0.05,
    0.1,
    0.25,
    0.5,
    1.0,
    2.5,
    5.0,
    10.0,
    math.inf,
)
# Hop-walk length. 0 is a sealed or refused request that never sent upstream.
_WALK_BUCKETS: Final[tuple[float, ...]] = (0, 1, 2, 3, 4, 5, 8, 13, math.inf)

_LABEL_MAX = 120
_SAFE = frozenset("abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_/:.-{}")


def _clean_label(value: str) -> str:
    raw = (value or "").strip()[:_LABEL_MAX]
    if not raw:
        return "unknown"
    cleaned = "".join(ch if ch in _SAFE else "_" for ch in raw)
    return cleaned or "unknown"


def _esc(value: str) -> str:
    return _clean_label(value).replace("\\", "\\\\").replace("\n", "\\n").replace('"', '\\"')


def _bucket_le(edge: float) -> str:
    if math.isinf(edge):
        return "+Inf"
    if edge == int(edge) and edge >= 1:
        return str(int(edge))
    text = f"{edge:.3f}".rstrip("0").rstrip(".")
    return text


class _Histogram:
    def __init__(self, buckets: tuple[float, ...]) -> None:
        self.buckets = buckets
        self.counts = [0] * len(buckets)
        self.total = 0
        self.sum = 0.0

    def observe(self, value: float) -> None:
        sample = max(0.0, float(value))
        self.total += 1
        self.sum += sample
        for index, edge in enumerate(self.buckets):
            if sample <= edge:
                self.counts[index] += 1


class MetricsRegistry:
    """Counters and histograms for one process. Call ``reset`` in tests."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._http: dict[tuple[str, str, str], int] = defaultdict(int)
        self._latency: dict[tuple[str, str], _Histogram] = {}
        self._provider: dict[tuple[str, str], int] = defaultdict(int)
        self._walk = _Histogram(_WALK_BUCKETS)

    def reset(self) -> None:
        with self._lock:
            self._http.clear()
            self._latency.clear()
            self._provider.clear()
            self._walk = _Histogram(_WALK_BUCKETS)

    def record_http(self, method: str, path: str, status: int, seconds: float) -> None:
        method_l = _clean_label(method.upper() or "GET")
        path_l = _clean_label(path or "other")
        code = str(int(status)) if status else "000"
        key = (method_l, path_l, code)
        lat_key = (method_l, path_l)
        with self._lock:
            self._http[key] += 1
            hist = self._latency.get(lat_key)
            if hist is None:
                hist = _Histogram(_HTTP_BUCKETS)
                self._latency[lat_key] = hist
            hist.observe(seconds)

    def record_provider(self, provider: str, *, success: bool) -> None:
        name = _clean_label(provider or "unknown")
        result = "success" if success else "failure"
        with self._lock:
            self._provider[(name, result)] += 1

    def record_walk_depth(self, depth: int) -> None:
        with self._lock:
            self._walk.observe(float(max(0, int(depth))))

    def render(self) -> str:
        lines: list[str] = []
        with self._lock:
            lines.append("# HELP openvault_http_requests_total HTTP requests by method, path, code")
            lines.append("# TYPE openvault_http_requests_total counter")
            if self._http:
                for (method, path, code), count in sorted(self._http.items()):
                    lines.append(
                        "openvault_http_requests_total{"
                        f'method="{_esc(method)}",path="{_esc(path)}",code="{_esc(code)}"'
                        f"}} {count}"
                    )
            else:
                lines.append('openvault_http_requests_total{method="none",path="none",code="0"} 0')

            lines.append(
                "# HELP openvault_http_request_duration_seconds HTTP request latency in seconds"
            )
            lines.append("# TYPE openvault_http_request_duration_seconds histogram")
            if self._latency:
                for (method, path), hist in sorted(self._latency.items()):
                    labels = f'method="{_esc(method)}",path="{_esc(path)}"'
                    for edge, count in zip(hist.buckets, hist.counts, strict=True):
                        lines.append(
                            "openvault_http_request_duration_seconds_bucket{"
                            f'{labels},le="{_bucket_le(edge)}"}} {count}'
                        )
                    lines.append(
                        f"openvault_http_request_duration_seconds_sum{{{labels}}} {hist.sum:.9f}"
                    )
                    lines.append(
                        f"openvault_http_request_duration_seconds_count{{{labels}}} {hist.total}"
                    )
            else:
                empty = 'method="none",path="none"'
                for edge in _HTTP_BUCKETS:
                    lines.append(
                        "openvault_http_request_duration_seconds_bucket{"
                        f'{empty},le="{_bucket_le(edge)}"}} 0'
                    )
                lines.append(f"openvault_http_request_duration_seconds_sum{{{empty}}} 0")
                lines.append(f"openvault_http_request_duration_seconds_count{{{empty}}} 0")

            lines.append(
                "# HELP openvault_provider_requests_total Per-provider hop success and failure"
            )
            lines.append("# TYPE openvault_provider_requests_total counter")
            if self._provider:
                for (provider, result), count in sorted(self._provider.items()):
                    lines.append(
                        "openvault_provider_requests_total{"
                        f'provider="{_esc(provider)}",result="{_esc(result)}"'
                        f"}} {count}"
                    )
            else:
                lines.append('openvault_provider_requests_total{provider="none",result="none"} 0')

            lines.append("# HELP openvault_walk_depth Fallback hops attempted per request")
            lines.append("# TYPE openvault_walk_depth histogram")
            for edge, count in zip(self._walk.buckets, self._walk.counts, strict=True):
                lines.append(f'openvault_walk_depth_bucket{{le="{_bucket_le(edge)}"}} {count}')
            lines.append(f"openvault_walk_depth_sum {self._walk.sum:.9f}")
            lines.append(f"openvault_walk_depth_count {self._walk.total}")
        return "\n".join(lines) + "\n"


METRICS = MetricsRegistry()


def record_http(method: str, path: str, status: int, seconds: float) -> None:
    METRICS.record_http(method, path, status, seconds)


def record_provider(provider: str, *, success: bool) -> None:
    METRICS.record_provider(provider, success=success)


def record_walk_depth(depth: int) -> None:
    METRICS.record_walk_depth(depth)


def render_metrics() -> str:
    return METRICS.render()


def reset_metrics() -> None:
    METRICS.reset()


__all__ = [
    "METRICS",
    "MetricsRegistry",
    "record_http",
    "record_provider",
    "record_walk_depth",
    "render_metrics",
    "reset_metrics",
]
