"""OV-DEV-TEST-MODE overhead gate: OpenVault's own time on a cached request.

Method and numbers: ``tests/ov_overhead.py`` and the PR body. Reproduce with
``uv run python scripts/ov_overhead_bench.py --dir /dev/shm --calls 300``.

The gate runs on tmpfs when it is writable. On the NAS ZFS pool every ledger
commit is an fsync and the disk, not OpenVault, sets the number.

Target, from the measurements (tmpfs, i5-1235U, cache on, 300 calls, five
runs on a shared box: p50 8.8-9.5 ms, p95 14-22 ms): cached p50 at or under
25 ms and cached p95 at or under 60 ms, roughly 2.5x measured, for runner
noise. The cache must also really serve: one store read for the whole
run.
"""

from __future__ import annotations

from pathlib import Path

import pytest
from ov_overhead import MIN_CALLS, WARMUP_CALLS, default_base_dir, run_pair

TARGET_P50_MS = 25.0
TARGET_P95_MS = 60.0


def test_cached_request_overhead_stays_under_target(
    tmp_path: Path, record_property: pytest.RecordProperty
) -> None:
    report = run_pair(default_base_dir(tmp_path), calls=MIN_CALLS)
    report["target"] = {"p50_ms": TARGET_P50_MS, "p95_ms": TARGET_P95_MS}
    record_property("ov_overhead", report)
    on = report["cache_on"]
    assert on["token_store_reads"] == 1, report
    assert on["token_cache_hits"] == WARMUP_CALLS + MIN_CALLS - 1, report
    assert on["p50_ms"] <= TARGET_P50_MS, report
    assert on["p95_ms"] <= TARGET_P95_MS, report
