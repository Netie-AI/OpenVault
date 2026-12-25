"""Measure OpenVault's own overhead on a served request, lookup cache off vs on.

Mocked upstream (httpx.MockTransport), throwaway vault, no network, no key.
Same implementation as the gate in ``tests/test_ov_dev_overhead.py``.

    uv run python scripts/ov_overhead_bench.py --dir /dev/shm --calls 300
    uv run python scripts/ov_overhead_bench.py --dir /tmp --calls 300 --report out.json
"""

from __future__ import annotations

import argparse
import json
import logging
import sys
from pathlib import Path

import structlog

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "tests"))

from ov_overhead import MIN_CALLS, run_pair


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--dir", type=Path, required=True, help="where the throwaway vault lives")
    parser.add_argument("--calls", type=int, default=MIN_CALLS, help=f"at least {MIN_CALLS}")
    parser.add_argument("--report", type=Path, default=None, help="write the JSON here too")
    args = parser.parse_args(argv)
    # Per-request info lines would be timed too; keep warnings and errors.
    structlog.configure(wrapper_class=structlog.make_filtering_bound_logger(logging.WARNING))
    report = run_pair(args.dir, calls=args.calls)
    text = json.dumps(report, indent=2) + "\n"
    if args.report is not None:
        args.report.write_text(text, encoding="utf-8")
    sys.stdout.write(text)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
