"""F-TBD-105: DeepSeek is paid-only, and the shipped policy never routes to it.

A measurement-only OpenVault may list DeepSeek hops through
``OPENVAULT_ROUTE_POLICY`` under a USD/day cap. Free skips every cap check, so a
policy that marks a DeepSeek model free is refused, never trusted.
"""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import pytest

from openmw.openvault.vault.route_policy import (
    DEFAULT_POLICY_PATH,
    PAID_ONLY_PROVIDERS,
    POLICY_ENV,
    RoutePolicyError,
    load_route_policy,
)

_MODEL = "deepseek-v4-pro"


@pytest.fixture(autouse=True)
def _clean(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv(POLICY_ENV, raising=False)


def _policy(tmp_path: Path, monkeypatch: pytest.MonkeyPatch, models: dict[str, Any]) -> None:
    doc = {"roles": {"sql": [{"provider": "deepseek", "model": _MODEL}]}, "models": models}
    path = tmp_path / "route_policy.measure.json"
    path.write_text(json.dumps(doc), encoding="utf-8")
    monkeypatch.setenv(POLICY_ENV, str(path))


def test_deepseek_is_paid_only() -> None:
    assert "deepseek" in PAID_ONLY_PROVIDERS
    assert "anthropic" in PAID_ONLY_PROVIDERS


@pytest.mark.parametrize("key", ["deepseek/*", f"deepseek/{_MODEL}", "*"])
def test_a_policy_cannot_mark_deepseek_free(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, key: str
) -> None:
    _policy(tmp_path, monkeypatch, {key: {"free": True}})
    with pytest.raises(RoutePolicyError, match=f"deepseek/{_MODEL} is a paid model"):
        load_route_policy()


def test_a_priced_deepseek_hop_loads(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    _policy(
        tmp_path,
        monkeypatch,
        {f"deepseek/{_MODEL}": {"usd_per_1m_in": 0.5, "usd_per_1m_out": 2.0}},
    )
    policy = load_route_policy()
    assert policy.hops_for("sql")[0].provider == "deepseek"
    assert policy.price_for("deepseek", _MODEL).free is False


def test_shipped_policy_has_no_deepseek_hop_in_any_role() -> None:
    raw = json.loads(DEFAULT_POLICY_PATH.read_text(encoding="utf-8"))
    for role, hops in raw["roles"].items():
        for hop in hops:
            assert hop["provider"] != "deepseek", role
            assert "deepseek" not in hop["model"].lower(), role
    policy = load_route_policy()
    for role, hops in policy.roles.items():
        assert all(hop.provider != "deepseek" for hop in hops), role
