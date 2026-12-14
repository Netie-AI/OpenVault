"""OV-DEV-TEST-MODE per-test budget: each test its own lease, fails when over.

The USD figures come from the gateway's own cost stamps and ledger, priced by
a test policy. Nothing here calls a paid API: the upstream is a MockTransport.
"""

from __future__ import annotations

import json
import os
import subprocess
import sys
import textwrap
from collections.abc import Iterator
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from typing import Any

import pytest
from fastapi.testclient import TestClient
from ov_dev_support import CHAT, add_upstream_key, enter_dev_env, mocked_upstream

from openmw.openvault.app import create_app
from openmw.openvault.budget_lease import (
    MAX_LEASE_CALLS,
    Budget,
    BudgetExceededError,
    BudgetLease,
    dev_admin_headers,
)
from openmw.openvault.dev_mode import open_dev_vault

TESTS_DIR = Path(__file__).resolve().parent


def _app(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> tuple[TestClient, Path, str]:
    home = enter_dev_env(tmp_path, monkeypatch)
    app = create_app(
        vault=open_dev_vault(),
        mock_health=True,
        enable_precheck_loop=False,
        cortex_url="http://127.0.0.1:9",
    )
    client = TestClient(app, client=("127.0.0.1", 5555))
    key_id = add_upstream_key(client)
    return client, home, key_id


@pytest.fixture
def dev(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Iterator[tuple[TestClient, Path]]:
    client, home, _key_id = _app(tmp_path, monkeypatch)
    yield client, home


def _priced(tmp_path: Path, monkeypatch: pytest.MonkeyPatch, vault_key_id: str) -> None:
    """$1 per token in and out, with a vault-key cap so the paid hop may serve."""
    policy = tmp_path / "priced.json"
    policy.write_text(
        json.dumps(
            {
                "models": {"openai/*": {"usd_per_1m_in": 1_000_000, "usd_per_1m_out": 1_000_000}},
                "caps": {"keys": {vault_key_id: {"daily_usd": 1000}}},
            }
        ),
        encoding="utf-8",
    )
    monkeypatch.setenv("OPENVAULT_ROUTE_POLICY", str(policy))


class TestBudgetShape:
    @pytest.mark.parametrize("calls", [0, -1, MAX_LEASE_CALLS + 1])
    def test_call_limit_bounds(self, calls: int) -> None:
        with pytest.raises(ValueError, match="max_calls"):
            Budget(max_calls=calls)

    @pytest.mark.parametrize("usd", [-0.01, float("nan"), float("inf")])
    def test_usd_limit_bounds(self, usd: float) -> None:
        with pytest.raises(ValueError, match="max_usd"):
            Budget(max_calls=1, max_usd=usd)

    def test_over_budget_is_a_test_failure_not_an_error(self) -> None:
        assert issubclass(BudgetExceededError, AssertionError)


class TestCallLimit:
    def test_within_budget_passes_and_the_ledger_agrees(self, dev: tuple[TestClient, Path]) -> None:
        client, home = dev
        lease = BudgetLease.open(client, Budget(max_calls=3), admin=dev_admin_headers(home))
        with mocked_upstream() as seen:
            for _ in range(3):
                assert lease.chat(CHAT).status_code == 200
        assert len(seen) == 3
        report = lease.close()
        assert (report.calls, report.usd, report.cost_unknown) == (3, 0.0, 0)

    def test_the_call_over_the_limit_is_refused_before_it_is_sent(
        self, dev: tuple[TestClient, Path]
    ) -> None:
        client, home = dev
        lease = BudgetLease.open(client, Budget(max_calls=2), admin=dev_admin_headers(home))
        with mocked_upstream() as seen:
            lease.chat(CHAT)
            lease.chat(CHAT)
            with pytest.raises(BudgetExceededError, match="call 3 was refused before it was sent"):
                lease.chat(CHAT)
        assert len(seen) == 2, "the refused call never reached the upstream"
        assert lease.close().calls == 2

    def test_close_counts_calls_made_outside_the_lease_helper(
        self, dev: tuple[TestClient, Path]
    ) -> None:
        client, home = dev
        lease = BudgetLease.open(client, Budget(max_calls=2), admin=dev_admin_headers(home))
        with mocked_upstream():
            lease.chat(CHAT)
            for _ in range(2):
                client.post("/v1/chat/completions", json=CHAT, headers=lease.headers)
        with pytest.raises(BudgetExceededError, match="ledger shows 3 calls"):
            lease.close()
        # Closed means revoked, even when the close failed the test.
        after = client.post("/v1/chat/completions", json=CHAT, headers=lease.headers)
        assert after.status_code == 401


class TestSpendLimit:
    def test_spend_over_the_usd_limit_fails(
        self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        client, home, vault_key_id = _app(tmp_path, monkeypatch)
        _priced(tmp_path, monkeypatch, vault_key_id)
        lease = BudgetLease.open(
            client, Budget(max_calls=10, max_usd=5.0), admin=dev_admin_headers(home)
        )
        with mocked_upstream():
            first = lease.chat(CHAT)
            assert first.status_code == 200, first.text
            assert first.json()["est_cost_usd"] == pytest.approx(4.0)
            with pytest.raises(BudgetExceededError, match="spend budget"):
                lease.chat(CHAT)
        with pytest.raises(BudgetExceededError, match="ledger shows \\$8"):
            lease.close()

    def test_within_the_usd_limit_passes(
        self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        client, home, vault_key_id = _app(tmp_path, monkeypatch)
        _priced(tmp_path, monkeypatch, vault_key_id)
        lease = BudgetLease.open(
            client, Budget(max_calls=2, max_usd=8.0), admin=dev_admin_headers(home)
        )
        with mocked_upstream():
            lease.chat(CHAT)
            lease.chat(CHAT)
        report = lease.close()
        assert report.usd == pytest.approx(8.0)

    def test_cost_unknown_is_never_counted_as_zero(self) -> None:
        class _Resp:
            status_code = 200
            text = ""

            def json(self) -> dict[str, Any]:
                return {"est_cost_usd": "cost_unknown"}

        class _Client:
            def post(self, url: str, **_kw: Any) -> _Resp:
                return _Resp()

            def get(self, url: str, **_kw: Any) -> _Resp:
                return _Resp()

            def delete(self, url: str, **_kw: Any) -> _Resp:
                return _Resp()

        lease = BudgetLease(
            _Client(), Budget(max_calls=5, max_usd=100.0), key_id="k", token="ov_x", admin={}
        )
        with pytest.raises(BudgetExceededError, match="cost_unknown"):
            lease.chat(CHAT)


def test_parallel_leases_never_share_a_budget(dev: tuple[TestClient, Path]) -> None:
    client, home = dev
    admin = dev_admin_headers(home)
    leases = [BudgetLease.open(client, Budget(max_calls=4), admin=admin) for _ in range(4)]
    assert len({lease.key_id for lease in leases}) == 4

    def _run(lease: BudgetLease) -> int:
        local = TestClient(client.app, client=("127.0.0.1", 5555))
        lease._client = local
        return sum(1 for _ in range(4) if lease.chat(CHAT).status_code == 200)

    with mocked_upstream(), ThreadPoolExecutor(max_workers=4) as pool:
        served = list(pool.map(_run, leases))
    assert served == [4, 4, 4, 4]
    for lease in leases:
        report = lease.close()
        assert report.calls == 4, "each lease sees only its own rows"


_INNER_TESTS = '''
from collections.abc import Iterator
from pathlib import Path

import pytest
from fastapi.testclient import TestClient
from ov_dev_support import CHAT, add_upstream_key, enter_dev_env, mocked_upstream

from openmw.openvault.app import create_app
from openmw.openvault.budget_lease import Budget, BudgetLease, dev_admin_headers
from openmw.openvault.dev_mode import open_dev_vault


@pytest.fixture
def ov(request, tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Iterator[BudgetLease]:
    """Each test: its own dev vault, its own key, its own budget."""
    marker = request.node.get_closest_marker("ov_budget")
    calls = marker.kwargs["calls"] if marker else 1
    home = enter_dev_env(tmp_path, monkeypatch)
    app = create_app(vault=open_dev_vault(), mock_health=True, enable_precheck_loop=False,
                     cortex_url="http://127.0.0.1:9")
    client = TestClient(app, client=("127.0.0.1", 5555))
    add_upstream_key(client)
    lease = BudgetLease.open(client, Budget(max_calls=calls), admin=dev_admin_headers(home))
    with mocked_upstream():
        yield lease
    if not lease.closed:
        lease.close()


@pytest.mark.ov_budget(calls=2)
def test_stays_within_budget(ov: BudgetLease) -> None:
    assert ov.chat(CHAT).status_code == 200
    assert ov.chat(CHAT).status_code == 200


@pytest.mark.ov_budget(calls=2)
def test_goes_over_budget(ov: BudgetLease) -> None:
    for _ in range(3):
        ov.chat(CHAT)
'''


def test_a_test_that_goes_over_its_budget_fails(tmp_path: Path) -> None:
    """Run a real pytest session: the over-budget test fails, its sibling passes."""
    inner = tmp_path / "inner"
    inner.mkdir()
    (inner / "test_inner_budget.py").write_text(textwrap.dedent(_INNER_TESTS), encoding="utf-8")
    (inner / "pytest.ini").write_text(
        "[pytest]\nmarkers =\n    ov_budget: per-test OpenVault budget\n", encoding="utf-8"
    )
    env = {**os.environ, "PYTHONPATH": str(TESTS_DIR)}
    for name in ("OPENVAULT_HOME", "OPENVAULT_DEV_MODE", "OPENVAULT_ROUTE_POLICY"):
        env.pop(name, None)
    done = subprocess.run(
        [
            sys.executable,
            "-m",
            "pytest",
            "-q",
            "-p",
            "no:cacheprovider",
            "-p",
            "no:openmw_numpy_preload",
            "--basetemp",
            str(tmp_path / "inner-tmp"),
            str(inner),
        ],
        cwd=inner,
        env=env,
        capture_output=True,
        text=True,
        check=False,
        timeout=300,
    )
    out = done.stdout + done.stderr
    assert done.returncode == 1, out
    assert "1 failed, 1 passed" in out, out
    assert "test_goes_over_budget" in out
    assert "call 3 was refused before it was sent" in out
