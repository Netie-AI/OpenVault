"""COST-ROUTER-01 (#195): per-ask budget, light-first role tiers, plan/codegen roles.

No network and no real keys: upstream httpx is mocked and every secret is a
placeholder. ``OV_ASK_BUDGET=1`` turns the feature on; without it the ask
headers are ignored and routing is unchanged.
"""

from __future__ import annotations

import json
import sqlite3
from pathlib import Path
from typing import Any
from unittest.mock import AsyncMock, MagicMock, patch

import pytest
from cryptography.fernet import Fernet
from fastapi.testclient import TestClient

from openmw.openvault.app import create_app
from openmw.openvault.route.breaker import reset_all_circuit_breakers
from openmw.openvault.vault.crypto import Seal
from openmw.openvault.vault.route_policy import (
    ASK_BUDGET_ENV,
    ASK_BUDGET_ERROR_TYPE,
    ASK_INVALID_TYPE,
    BUDGET_ERROR_TYPE,
    ESCALATION_USED_TYPE,
    LIGHT_TIERS,
    POLICY_ENV,
    ROUTE_ROLES,
    AskScope,
    ModelPrice,
    SpendCap,
    SpendGuard,
    ask_limit,
    load_route_policy,
    parse_ask_budget,
    parse_ask_id,
    reset_escalations,
    reset_pending,
)
from openmw.openvault.vault.store import KeyRecord, KeyVault
from openmw.openvault.vault.usage_store import UsageEvent, UsageStore

_HOSTS = {
    "groq": "https://api.groq.com/openai/v1",
    "openrouter": "https://openrouter.ai/api/v1",
    "google": "https://generativelanguage.googleapis.com/v1beta/openai",
    "openai": "https://api.openai.com/v1",
}
_PAID = "gpt-4o-mini"
_HEAVY = "gpt-4o"
_CALLER = "dms"
_REPO = Path(__file__).resolve().parents[2]


@pytest.fixture(autouse=True)
def _clean(monkeypatch: pytest.MonkeyPatch) -> None:
    for name in (POLICY_ENV, ASK_BUDGET_ENV, "OPENVAULT_MAX_OUTPUT_TOKENS"):
        monkeypatch.delenv(name, raising=False)
    reset_all_circuit_breakers()
    reset_pending()
    reset_escalations()
    yield
    reset_all_circuit_breakers()
    reset_pending()
    reset_escalations()


@pytest.fixture()
def vault(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> KeyVault:
    monkeypatch.setenv("OPENVAULT_HOME", str(tmp_path / "home"))
    return KeyVault(db_path=tmp_path / "keys.db", seal=Seal(Fernet.generate_key()))


@pytest.fixture()
def flag_on(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv(ASK_BUDGET_ENV, "1")


def _key(vault: KeyVault, provider: str) -> KeyRecord:
    record = vault.create(
        label=f"{provider}-0",
        provider=provider,
        secret=f"placeholder-{provider}-not-a-key",
        role="primary",
        priority=0,
        base_url=_HOSTS[provider],
    )
    vault.set_precheck(record.id, status="ok", latency_ms=5.0, error=None)
    return record


def _policy(tmp_path: Path, monkeypatch: pytest.MonkeyPatch, doc: dict[str, Any]) -> None:
    path = tmp_path / "route_policy.override.json"
    path.write_text(json.dumps(doc), encoding="utf-8")
    monkeypatch.setenv(POLICY_ENV, str(path))


def _tiered(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    *,
    caller_cap: dict[str, Any] | None = None,
    ask_usd: float | None = None,
    free_tail: bool = False,
) -> None:
    """sql_light -> paid light model; sql -> paid heavy model. Both priced."""
    light = [{"provider": "openai", "model": _PAID}]
    heavy = [{"provider": "openai", "model": _HEAVY}]
    if free_tail:
        light.append({"provider": "groq", "model": "qwen/qwen3.8-27b"})
        heavy.append({"provider": "groq", "model": "qwen/qwen3.8-27b"})
    caps: dict[str, Any] = {
        "callers": {_CALLER: caller_cap if caller_cap is not None else {"daily_usd": 5.0}}
    }
    if ask_usd is not None:
        caps["ask_usd"] = ask_usd
    _policy(
        tmp_path,
        monkeypatch,
        {
            "roles": {"sql_light": light, "sql": heavy},
            "models": {
                f"openai/{_PAID}": {"usd_per_1m_in": 0.15, "usd_per_1m_out": 0.6},
                f"openai/{_HEAVY}": {"usd_per_1m_in": 2.5, "usd_per_1m_out": 10.0},
            },
            "caps": caps,
        },
    )


def _ok(model: str, prompt: int = 40, completion: int = 10) -> MagicMock:
    resp = MagicMock()
    resp.status_code = 200
    resp.text = ""
    resp.headers = {}
    resp.json = MagicMock(
        return_value={
            "id": "chatcmpl-mock",
            "model": model,
            "choices": [{"message": {"role": "assistant", "content": "ok"}}],
            "usage": {
                "prompt_tokens": prompt,
                "completion_tokens": completion,
                "total_tokens": prompt + completion,
            },
        }
    )
    return resp


class _Recorder:
    def __init__(self, *responses: MagicMock) -> None:
        self.bodies: list[dict[str, Any]] = []
        self._responses = list(responses)
        mock = MagicMock()
        mock.post = AsyncMock(side_effect=self._post)
        mock.__aenter__ = AsyncMock(return_value=mock)
        mock.__aexit__ = AsyncMock(return_value=None)
        mock.aclose = AsyncMock(return_value=None)
        self.mock = mock

    async def _post(self, url: str, **kwargs: Any) -> MagicMock:
        self.bodies.append(dict(kwargs.get("json") or {}))
        if not self._responses:
            raise AssertionError(f"unexpected upstream call {url}")
        return self._responses.pop(0)

    @property
    def models(self) -> list[str]:
        return [str(b.get("model")) for b in self.bodies]


def _client(vault: KeyVault) -> TestClient:
    app = create_app(
        vault=vault,
        mock_health=True,
        enable_precheck_loop=False,
        cortex_url="http://127.0.0.1:9",
    )
    return TestClient(app, client=("127.0.0.1", 5555))


def _post(
    client: TestClient,
    rec: _Recorder,
    role: str,
    headers: dict[str, str] | None = None,
    service_id: str = _CALLER,
) -> Any:
    payload = {
        "model": "auto",
        "messages": [{"role": "user", "content": "hello"}],
        "role": role,
        "service_id": service_id,
    }
    with patch("openmw.openvault.vault.proxy.httpx.AsyncClient", return_value=rec.mock):
        return client.post("/v1/chat/completions", json=payload, headers=headers or {})


def _spend_rows() -> list[dict[str, Any]]:
    db = UsageStore()._db_path
    with sqlite3.connect(db) as conn:
        conn.row_factory = sqlite3.Row
        return [dict(r) for r in conn.execute("SELECT * FROM route_spend ORDER BY created_at")]


# --- roles and policy ---------------------------------------------------------


def test_new_roles_are_route_roles_with_shipped_free_hops() -> None:
    policy = load_route_policy()
    for role in ("plan", "codegen", "early_clarify", "sql_light", "reason_light"):
        assert role in ROUTE_ROLES
        hops = policy.hops_for(role)
        assert hops, role
        assert all(policy.price_for(h.provider, h.model).free for h in hops), role
    assert LIGHT_TIERS == {"sql_light": "sql", "reason_light": "reason"}
    assert policy.ask_usd is None


@pytest.mark.parametrize("bad", ["sql_heavy", "plan2", "Codegen", "light", "Escalate"])
def test_unknown_roles_stay_a_named_422(vault: KeyVault, bad: str, flag_on: None) -> None:
    _key(vault, "groq")
    rec = _Recorder()
    resp = _post(_client(vault), rec, bad)
    assert resp.status_code == 422, resp.text
    assert resp.json()["error"]["type"] == "openvault_unknown_role"
    assert rec.bodies == []


def test_claude_example_policy_loads_with_cheaper_light_tiers(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv(POLICY_ENV, str(_REPO / "config" / "route_policy.claude.json"))
    policy = load_route_policy()
    for light, heavy in LIGHT_TIERS.items():
        lo, hi = policy.hops_for(light)[0], policy.hops_for(heavy)[0]
        lo_price = policy.price_for(lo.provider, lo.model)
        hi_price = policy.price_for(hi.provider, hi.model)
        assert not lo_price.free and not hi_price.free
        assert lo_price.cost(1000, 1000) < hi_price.cost(1000, 1000), light
    for hops in policy.roles.values():
        for hop in hops:
            if hop.provider == "anthropic":
                price = policy.price_for(hop.provider, hop.model)
                assert price.usd_per_1m_in is not None, hop
    assert policy.caller_caps["dms"].ask_usd == pytest.approx(0.15)
    assert not SpendCap(ask_usd=1.0).has_usd_cap


# --- flag off -----------------------------------------------------------------


def test_flag_off_ignores_every_ask_header(
    vault: KeyVault, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _key(vault, "openai")
    _tiered(tmp_path, monkeypatch)
    rec = _Recorder(_ok(_PAID))
    headers = {
        "X-OV-Ask-Id": "not valid!",
        "X-OV-Ask-Budget-Usd": "nan",
        "X-OV-Escalate": "something-else",
    }
    resp = _post(_client(vault), rec, "sql_light", headers)

    assert resp.status_code == 200, resp.text
    assert rec.models == [_PAID]
    assert "X-OV-Route-Tier" not in resp.headers
    assert "X-OV-Ask-Id" not in resp.headers
    row = _spend_rows()[-1]
    assert row["ask_id"] == ""
    assert row["route_tier"] == ""


@pytest.mark.parametrize("value", ["true", "yes", "01", "on", " 1"])
def test_only_the_digit_one_turns_the_flag_on(
    vault: KeyVault, tmp_path: Path, monkeypatch: pytest.MonkeyPatch, value: str
) -> None:
    monkeypatch.setenv(ASK_BUDGET_ENV, value)
    _key(vault, "openai")
    _tiered(tmp_path, monkeypatch)
    rec = _Recorder(_ok(_PAID))
    resp = _post(_client(vault), rec, "sql_light", {"X-OV-Ask-Id": "bad id!"})
    assert resp.status_code == 200, resp.text


# --- ask ledger ----------------------------------------------------------------


def test_ask_id_and_light_tier_reach_the_ledger_and_headers(
    vault: KeyVault, tmp_path: Path, monkeypatch: pytest.MonkeyPatch, flag_on: None
) -> None:
    _key(vault, "openai")
    _tiered(tmp_path, monkeypatch)
    rec = _Recorder(_ok(_PAID, 1000, 100))
    resp = _post(_client(vault), rec, "sql_light", {"X-OV-Ask-Id": "q-1"})

    assert resp.status_code == 200, resp.text
    assert resp.headers["X-OV-Route-Tier"] == "light"
    assert resp.headers["X-OV-Ask-Id"] == "q-1"
    row = _spend_rows()[-1]
    assert (row["ask_id"], row["route_tier"], row["route_role"]) == ("q-1", "light", "sql_light")
    assert row["est_cost_usd"] == pytest.approx((1000 * 0.15 + 100 * 0.6) / 1e6)
    store = UsageStore()
    assert store.ask_spend_usd(service_id=_CALLER, ask_id="q-1") == pytest.approx(
        row["est_cost_usd"]
    )
    assert store.events()[-1]["status"] == 200


def test_usage_asks_reports_usd_per_ask(
    vault: KeyVault, tmp_path: Path, monkeypatch: pytest.MonkeyPatch, flag_on: None
) -> None:
    _key(vault, "openai")
    _tiered(tmp_path, monkeypatch)
    client = _client(vault)
    for ask in ("a-1", "a-1", "a-2"):
        rec = _Recorder(_ok(_PAID, 1000, 1000))
        assert _post(client, rec, "sql_light", {"X-OV-Ask-Id": ask}).status_code == 200
    rec = _Recorder()
    _post(client, rec, "sql", {"X-OV-Ask-Id": "a-3"}, service_id="other")

    one = (1000 * 0.15 + 1000 * 0.6) / 1e6
    data = client.get("/api/usage/asks", params={"since": 0}).json()
    by_id = {(a["service_id"], a["ask_id"]): a for a in data["asks"]}
    assert by_id[(_CALLER, "a-1")]["hops"] == 2
    assert by_id[(_CALLER, "a-1")]["usd"] == pytest.approx(2 * one)
    assert by_id[(_CALLER, "a-2")]["usd"] == pytest.approx(one)
    assert by_id[(_CALLER, "a-1")]["roles"] == ["sql_light"]
    assert data["usd_total"] == pytest.approx(3 * one)


# --- ask budget -----------------------------------------------------------------


def test_ask_over_budget_is_a_typed_402_with_no_upstream_call(
    vault: KeyVault, tmp_path: Path, monkeypatch: pytest.MonkeyPatch, flag_on: None
) -> None:
    _key(vault, "openai")
    _tiered(tmp_path, monkeypatch)
    rec = _Recorder()
    resp = _post(
        _client(vault), rec, "sql", {"X-OV-Ask-Id": "q-2", "X-OV-Ask-Budget-Usd": "0.0001"}
    )

    assert resp.status_code == 402, resp.text
    assert rec.bodies == []
    err = resp.json()["error"]
    assert err["type"] == ASK_BUDGET_ERROR_TYPE
    assert err["cap"] == "ask.ask_usd"
    assert err["cap_detail"]["scope"] == "ask"
    assert err["cap_detail"]["id"] == "q-2"
    assert err["cap_detail"]["limit"] == pytest.approx(0.0001)
    assert UsageStore().events()[-1]["error_type"] == ASK_BUDGET_ERROR_TYPE


def test_ask_stops_at_the_hop_that_crosses_it(
    vault: KeyVault, tmp_path: Path, monkeypatch: pytest.MonkeyPatch, flag_on: None
) -> None:
    _key(vault, "openai")
    _tiered(tmp_path, monkeypatch, ask_usd=0.05)
    client = _client(vault)
    headers = {"X-OV-Ask-Id": "q-3"}
    first = _post(client, _Recorder(_ok(_HEAVY, 100, 100)), "sql", headers)
    assert first.status_code == 200, first.text
    # Another hop of the same ask already spent nearly all of it.
    UsageStore().record(
        UsageEvent(
            identity="127.0.0.1",
            tier="local",
            service_id=_CALLER,
            est_cost_usd=0.045,
            ask_id="q-3",
        )
    )
    rec = _Recorder()
    second = _post(client, rec, "sql", headers)
    assert second.status_code == 402, second.text
    assert rec.bodies == []
    assert second.json()["error"]["type"] == ASK_BUDGET_ERROR_TYPE
    # A different ask of the same caller is not charged for q-3.
    third = _post(client, _Recorder(_ok(_HEAVY)), "sql", {"X-OV-Ask-Id": "q-4"})
    assert third.status_code == 200, third.text


def test_over_budget_paid_hop_walks_on_to_a_free_hop(
    vault: KeyVault, tmp_path: Path, monkeypatch: pytest.MonkeyPatch, flag_on: None
) -> None:
    _key(vault, "openai")
    _key(vault, "groq")
    _tiered(tmp_path, monkeypatch, free_tail=True)
    rec = _Recorder(_ok("qwen/qwen3.8-27b"))
    resp = _post(
        _client(vault), rec, "sql", {"X-OV-Ask-Id": "q-5", "X-OV-Ask-Budget-Usd": "0.0001"}
    )
    assert resp.status_code == 200, resp.text
    assert rec.models == ["qwen/qwen3.8-27b"]
    data = resp.json()
    assert data["est_cost_usd"] == 0.0
    assert data.get("served_downgraded") is True


def test_ask_budget_never_enables_a_paid_hop_without_a_usd_cap(
    vault: KeyVault, tmp_path: Path, monkeypatch: pytest.MonkeyPatch, flag_on: None
) -> None:
    _key(vault, "openai")
    _tiered(tmp_path, monkeypatch, caller_cap={"ask_usd": 50.0})
    rec = _Recorder()
    resp = _post(_client(vault), rec, "sql", {"X-OV-Ask-Id": "q-6", "X-OV-Ask-Budget-Usd": "50"})
    assert resp.status_code == 402, resp.text
    assert rec.bodies == []
    err = resp.json()["error"]
    assert err["type"] == BUDGET_ERROR_TYPE
    assert err["cap"] == "paid_default"


def test_a_caller_cannot_raise_its_ask_budget_past_the_policy(
    vault: KeyVault, tmp_path: Path, monkeypatch: pytest.MonkeyPatch, flag_on: None
) -> None:
    _key(vault, "openai")
    _tiered(tmp_path, monkeypatch, caller_cap={"daily_usd": 5.0, "ask_usd": 0.0001})
    rec = _Recorder()
    resp = _post(_client(vault), rec, "sql", {"X-OV-Ask-Id": "q-7", "X-OV-Ask-Budget-Usd": "90"})
    assert resp.status_code == 402, resp.text
    assert resp.json()["error"]["cap_detail"]["limit"] == pytest.approx(0.0001)


def test_ask_limit_is_the_smallest_named_value() -> None:
    policy = load_route_policy()
    policy = type(policy)(
        roles=policy.roles,
        models=policy.models,
        key_caps={},
        caller_caps={"a": SpendCap(ask_usd=0.5)},
        max_tokens_per_request=None,
        ask_usd=0.2,
    )
    assert ask_limit(policy, "a", None) == pytest.approx(0.2)
    assert ask_limit(policy, "a", 0.05) == pytest.approx(0.05)
    assert ask_limit(policy, "a", 9.0) == pytest.approx(0.2)
    assert ask_limit(policy, "b", None) == pytest.approx(0.2)


class _AskLedger:
    def __init__(self, spent: float = 0.0) -> None:
        self.spent = spent

    def spend_usd(
        self, *, vault_key_id: str | None = None, service_id: str | None = None, since: float
    ) -> float:
        return 0.0

    def ask_spend_usd(self, *, service_id: str, ask_id: str) -> float:
        return self.spent


def _ask_guard(limit: float, spent: float = 0.0) -> SpendGuard:
    policy = load_route_policy()
    policy = type(policy)(
        roles=policy.roles,
        models=((f"openai/{_PAID}", ModelPrice(False, 1.0, 1.0)), *policy.models),
        key_caps={},
        caller_caps={_CALLER: SpendCap(daily_usd=100.0)},
        max_tokens_per_request=None,
    )
    return SpendGuard(
        policy=policy,
        ledger=_AskLedger(spent),
        caller_id=_CALLER,
        route_role="sql",
        ask=AskScope(ask_id="q", limit_usd=limit),
    )


def test_in_flight_holds_count_against_the_ask() -> None:
    # Each admit holds (1000 + 1000) * 1 USD/M = 0.002 USD.
    first, second = _ask_guard(0.003), _ask_guard(0.003)
    kwargs = {"provider": "openai", "model": _PAID, "key_id": "k1"}
    assert first.admit(prompt_tokens=1000, max_output=1000, **kwargs) is None
    block = second.admit(prompt_tokens=1000, max_output=1000, **kwargs)
    assert block is not None and block.scope == "ask"
    assert block.spent == pytest.approx(0.002)
    first.release()
    assert second.admit(prompt_tokens=1000, max_output=1000, **kwargs) is None
    second.release()


def test_free_hop_is_never_refused_by_an_ask_budget() -> None:
    guard = _ask_guard(0.0, spent=10.0)
    assert (
        guard.admit(
            provider="groq", model="qwen/qwen3.8-27b", key_id="k", prompt_tokens=10, max_output=10
        )
        is None
    )


# --- escalation -------------------------------------------------------------------


def test_retry_heavier_walks_the_heavy_list_once_per_ask(
    vault: KeyVault, tmp_path: Path, monkeypatch: pytest.MonkeyPatch, flag_on: None
) -> None:
    _key(vault, "openai")
    _tiered(tmp_path, monkeypatch)
    client = _client(vault)
    light = _post(client, _Recorder(_ok(_PAID)), "sql_light", {"X-OV-Ask-Id": "q-8"})
    assert light.status_code == 200, light.text

    rec = _Recorder(_ok(_HEAVY))
    headers = {"X-OV-Ask-Id": "q-8", "X-OV-Escalate": "retry_heavier"}
    heavy = _post(client, rec, "sql_light", headers)
    assert heavy.status_code == 200, heavy.text
    assert rec.models == [_HEAVY]
    assert heavy.headers["X-OV-Route-Tier"] == "escalated"
    row = _spend_rows()[-1]
    assert (row["route_role"], row["route_tier"], row["ask_id"]) == ("sql", "escalated", "q-8")

    again = _Recorder()
    second = _post(client, again, "sql_light", headers)
    assert second.status_code == 409, second.text
    assert again.bodies == []
    assert second.json()["error"]["type"] == ESCALATION_USED_TYPE
    # A new ask may escalate again.
    other = _post(
        client,
        _Recorder(_ok(_HEAVY)),
        "sql_light",
        {"X-OV-Ask-Id": "q-9", "X-OV-Escalate": "retry_heavier"},
    )
    assert other.status_code == 200, other.text


def _upstream_error() -> MagicMock:
    resp = MagicMock()
    resp.status_code = 500
    resp.text = '{"error": {"message": "upstream down"}}'
    resp.headers = {}
    resp.json = MagicMock(return_value={"error": {"message": "upstream down"}})
    return resp


def test_an_escalation_that_did_not_serve_is_not_used_up(
    vault: KeyVault, tmp_path: Path, monkeypatch: pytest.MonkeyPatch, flag_on: None
) -> None:
    _key(vault, "openai")
    _tiered(tmp_path, monkeypatch)
    client = _client(vault)
    headers = {"X-OV-Ask-Id": "q-11", "X-OV-Escalate": "retry_heavier"}
    failed = _post(client, _Recorder(*[_upstream_error() for _ in range(8)]), "sql_light", headers)
    assert failed.status_code >= 400, failed.text
    assert UsageStore().ask_escalations(service_id=_CALLER, ask_id="q-11", role="sql") == 0

    retry = _post(client, _Recorder(_ok(_HEAVY)), "sql_light", headers)
    assert retry.status_code == 200, retry.text
    assert retry.headers["X-OV-Route-Tier"] == "escalated"
    assert UsageStore().ask_escalations(service_id=_CALLER, ask_id="q-11", role="sql") == 1
    assert _post(client, _Recorder(), "sql_light", headers).status_code == 409


def test_escalation_is_counted_from_the_ledger_after_a_restart(
    vault: KeyVault, tmp_path: Path, monkeypatch: pytest.MonkeyPatch, flag_on: None
) -> None:
    _key(vault, "openai")
    _tiered(tmp_path, monkeypatch)
    UsageStore().record(
        UsageEvent(
            identity="127.0.0.1",
            tier="local",
            service_id=_CALLER,
            route_role="sql",
            ask_id="q-10",
            route_tier="escalated",
        )
    )
    reset_escalations()
    rec = _Recorder()
    resp = _post(
        _client(vault),
        rec,
        "sql_light",
        {"X-OV-Ask-Id": "q-10", "X-OV-Escalate": "retry_heavier"},
    )
    assert resp.status_code == 409, resp.text
    assert rec.bodies == []


@pytest.mark.parametrize(
    ("role", "headers", "field"),
    [
        ("sql", {"X-OV-Ask-Id": "q", "X-OV-Escalate": "retry_heavier"}, "escalate_role"),
        ("sql_light", {"X-OV-Escalate": "retry_heavier"}, "escalate_role"),
        ("sql_light", {"X-OV-Ask-Id": "q", "X-OV-Escalate": "heavier"}, "escalate_value"),
        ("sql_light", {"X-OV-Ask-Id": "bad id"}, "ask_id"),
        ("sql_light", {"X-OV-Ask-Id": "x" * 65}, "ask_id"),
        ("sql_light", {"X-OV-Ask-Budget-Usd": "0.1"}, "ask_budget_needs_id"),
        ("sql_light", {"X-OV-Ask-Id": "q", "X-OV-Ask-Budget-Usd": "nan"}, "ask_budget"),
        ("sql_light", {"X-OV-Ask-Id": "q", "X-OV-Ask-Budget-Usd": "-1"}, "ask_budget"),
        ("sql_light", {"X-OV-Ask-Id": "q", "X-OV-Ask-Budget-Usd": "0"}, "ask_budget"),
        ("sql_light", {"X-OV-Ask-Id": "q", "X-OV-Ask-Budget-Usd": "101"}, "ask_budget"),
    ],
)
def test_bad_ask_headers_are_a_typed_422_before_any_upstream_call(
    vault: KeyVault,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    flag_on: None,
    role: str,
    headers: dict[str, str],
    field: str,
) -> None:
    _key(vault, "openai")
    _tiered(tmp_path, monkeypatch)
    rec = _Recorder()
    resp = _post(_client(vault), rec, role, headers)
    assert resp.status_code == 422, resp.text
    assert rec.bodies == []
    err = resp.json()["error"]
    assert err["type"] == ASK_INVALID_TYPE
    assert err["field"] == field


def test_parse_helpers() -> None:
    assert parse_ask_id(None) is None
    assert parse_ask_id("  ") is None
    assert parse_ask_id(" ask:1.a_b-c ") == "ask:1.a_b-c"
    for bad in ("a b", "a/b", "é", "x" * 65):
        with pytest.raises(ValueError):
            parse_ask_id(bad)
    assert parse_ask_budget(None) is None
    assert parse_ask_budget("0.03") == pytest.approx(0.03)
    for bad in ("inf", "-0.1", "0", "abc", "100.01"):
        with pytest.raises(ValueError):
            parse_ask_budget(bad)


def test_old_route_spend_table_gains_ask_columns(tmp_path: Path) -> None:
    db = tmp_path / "old.db"
    with sqlite3.connect(db) as conn:
        conn.execute(
            "CREATE TABLE route_spend (event_id TEXT PRIMARY KEY, created_at REAL NOT NULL, "
            "service_id TEXT NOT NULL DEFAULT '', vault_key_id TEXT NOT NULL DEFAULT '', "
            "route_role TEXT NOT NULL DEFAULT '', est_cost_usd REAL)"
        )
        conn.execute("INSERT INTO route_spend VALUES ('e1', 1.0, 'dms', '', 'sql', 0.5)")
    store = UsageStore(db_path=db)
    with sqlite3.connect(db) as conn:
        cols = {r[1] for r in conn.execute("PRAGMA table_info(route_spend)")}
    assert {"ask_id", "route_tier"} <= cols
    assert store.ask_spend_usd(service_id="dms", ask_id="") == 0.0
    assert store.ask_summary(since=0.0)["count"] == 0
