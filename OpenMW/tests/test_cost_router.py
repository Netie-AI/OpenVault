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
    BudgetBlock,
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
    extra: dict[str, Any] | None = None,
) -> Any:
    payload = {
        "model": "auto",
        "messages": [{"role": "user", "content": "hello"}],
        "role": role,
        "service_id": service_id,
        **(extra or {}),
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
    assert {"provider", "model_served", "prompt_tokens", "completion_tokens"} <= cols
    assert store.ask_spend_usd(service_id="dms", ask_id="") == 0.0
    assert store.ask_summary(since=0.0)["count"] == 0
    # A spend row with no usage_events twin (legacy) reads with status None.
    with sqlite3.connect(db) as conn:
        conn.execute("UPDATE route_spend SET ask_id='old' WHERE event_id='e1'")
    hops = store.ask_hops(ask_id="old")["hops"]
    assert [(h["model"], h["prompt_tokens"], h["status"], h["est_usd"]) for h in hops] == [
        ("", 0, None, 0.5)
    ]


# --- #195 follow-up: body budget, refusal shape, caps, bounded state ---------------

_VOLATILE_HEADERS = {"date", "x-request-id", "x-openvault-request-id", "content-length"}


def _exchange(vault: KeyVault, headers: dict[str, str], extra: dict[str, Any] | None) -> Any:
    rec = _Recorder(_ok(_PAID))
    resp = _post(_client(vault), rec, "sql_light", headers, extra=extra)
    assert resp.status_code == 200, resp.text
    kept = {k: v for k, v in resp.headers.items() if k.lower() not in _VOLATILE_HEADERS}
    return rec.bodies, resp.json(), kept


@pytest.mark.parametrize("flag", [None, "0", "true"])
def test_flag_off_is_byte_identical(
    vault: KeyVault, tmp_path: Path, monkeypatch: pytest.MonkeyPatch, flag: str | None
) -> None:
    if flag is not None:
        monkeypatch.setenv(ASK_BUDGET_ENV, flag)
    _key(vault, "openai")
    _tiered(tmp_path, monkeypatch)
    plain = _exchange(vault, {}, None)
    asked = _exchange(
        vault,
        {
            "X-OV-Ask-Id": "q-off",
            "X-OV-Ask-Budget-Usd": "0.0000001",
            "X-OV-Escalate": "retry_heavier",
        },
        None,
    )
    assert asked == plain
    # The body field is not read and not stripped: the upstream body is what it
    # was before the flag existed.
    bodies, data, headers = _exchange(vault, {}, {"ask_budget_usd": 0.0000001})
    assert bodies[0].pop("ask_budget_usd") == 0.0000001
    assert (bodies, data, headers) == plain


def test_body_ask_budget_is_read_and_never_sent_upstream(
    vault: KeyVault, tmp_path: Path, monkeypatch: pytest.MonkeyPatch, flag_on: None
) -> None:
    _key(vault, "openai")
    _tiered(tmp_path, monkeypatch)
    client = _client(vault)
    rec = _Recorder(_ok(_PAID))
    ok = _post(client, rec, "sql_light", {"X-OV-Ask-Id": "b-1"}, extra={"ask_budget_usd": 1})
    assert ok.status_code == 200, ok.text
    assert "ask_budget_usd" not in rec.bodies[0]

    refused = _Recorder()
    resp = _post(
        client, refused, "sql_light", {"X-OV-Ask-Id": "b-2"}, extra={"ask_budget_usd": "1e-7"}
    )
    assert resp.status_code == 402, resp.text
    assert refused.bodies == []
    assert resp.json()["error"]["type"] == ASK_BUDGET_ERROR_TYPE


@pytest.mark.parametrize(
    ("header", "body", "expected"),
    [("0.5", 0.0000001, 0.0000001), ("0.0000001", 0.5, 0.0000001)],
)
def test_header_and_body_budget_the_smaller_wins(
    vault: KeyVault,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    flag_on: None,
    header: str,
    body: float,
    expected: float,
) -> None:
    _key(vault, "openai")
    _tiered(tmp_path, monkeypatch)
    rec = _Recorder()
    resp = _post(
        _client(vault),
        rec,
        "sql",
        {"X-OV-Ask-Id": "b-3", "X-OV-Ask-Budget-Usd": header},
        extra={"ask_budget_usd": body},
    )
    assert resp.status_code == 402, resp.text
    assert resp.json()["error"]["ask_budget_usd"] == pytest.approx(expected)


@pytest.mark.parametrize(
    ("headers", "value", "field"),
    [
        ({"X-OV-Ask-Id": "q"}, True, "ask_budget"),
        ({"X-OV-Ask-Id": "q"}, "nan", "ask_budget"),
        ({"X-OV-Ask-Id": "q"}, -1, "ask_budget"),
        ({"X-OV-Ask-Id": "q"}, 101, "ask_budget"),
        ({"X-OV-Ask-Id": "q"}, [0.1], "ask_budget"),
        ({}, 0.1, "ask_budget_needs_id"),
    ],
)
def test_bad_body_budget_is_a_typed_422_before_any_upstream_call(
    vault: KeyVault,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    flag_on: None,
    headers: dict[str, str],
    value: Any,
    field: str,
) -> None:
    _key(vault, "openai")
    _tiered(tmp_path, monkeypatch)
    rec = _Recorder()
    resp = _post(_client(vault), rec, "sql_light", headers, extra={"ask_budget_usd": value})
    assert resp.status_code == 422, resp.text
    assert rec.bodies == []
    err = resp.json()["error"]
    assert (err["type"], err["field"]) == (ASK_INVALID_TYPE, field)


def test_ask_refusal_names_spent_and_budget_like_the_other_402s(
    vault: KeyVault, tmp_path: Path, monkeypatch: pytest.MonkeyPatch, flag_on: None
) -> None:
    _key(vault, "openai")
    _tiered(tmp_path, monkeypatch, ask_usd=0.05)
    UsageStore().record(
        UsageEvent(
            identity="127.0.0.1",
            tier="local",
            service_id=_CALLER,
            est_cost_usd=0.049,
            ask_id="r-1",
        )
    )
    resp = _post(_client(vault), _Recorder(), "sql", {"X-OV-Ask-Id": "r-1"})
    assert resp.status_code == 402, resp.text
    body = resp.json()
    err = body["error"]
    assert err["type"] == ASK_BUDGET_ERROR_TYPE
    assert err["reason"] == "budget_exceeded"
    assert err["ask_id"] == "r-1"
    assert err["ask_budget_usd"] == pytest.approx(0.05)
    assert err["ask_spent_usd"] == pytest.approx(0.049)
    assert isinstance(err["details"], list) and err["details"]
    assert body["est_cost_usd"] == 0.0
    # The same keys as every other cap 402, plus the three ask fields.
    daily = BudgetBlock(
        scope="caller", limit_name="daily_usd", limit=1.0, spent=1.0, requested=0.1, cap_id="x"
    )
    ask_only = {"ask_id", "ask_budget_usd", "ask_spent_usd"}
    assert set(err) - {"details"} == set(daily.to_body()["error"]) | ask_only
    assert set(body) == set(daily.to_body())


def test_daily_cap_is_unchanged_by_a_large_ask_budget(
    vault: KeyVault, tmp_path: Path, monkeypatch: pytest.MonkeyPatch, flag_on: None
) -> None:
    _key(vault, "openai")
    _tiered(tmp_path, monkeypatch, caller_cap={"daily_usd": 0.0000001, "ask_usd": 100.0})
    rec = _Recorder()
    resp = _post(
        _client(vault),
        rec,
        "sql",
        {"X-OV-Ask-Id": "d-1", "X-OV-Ask-Budget-Usd": "100"},
        extra={"ask_budget_usd": 100},
    )
    assert resp.status_code == 402, resp.text
    assert rec.bodies == []
    err = resp.json()["error"]
    assert err["type"] == BUDGET_ERROR_TYPE
    assert err["cap"] == "caller.daily_usd"
    assert err["cap_detail"]["limit"] == pytest.approx(0.0000001)


def _ok_without_usage(model: str) -> MagicMock:
    resp = _ok(model)
    data = dict(resp.json.return_value)
    data.pop("usage")
    resp.json = MagicMock(return_value=data)
    return resp


def test_a_hop_with_no_usage_counts_its_reserved_estimate_against_the_ask(
    vault: KeyVault, tmp_path: Path, monkeypatch: pytest.MonkeyPatch, flag_on: None
) -> None:
    _key(vault, "openai")
    _tiered(tmp_path, monkeypatch)
    rec = _Recorder(_ok_without_usage(_HEAVY))
    resp = _post(_client(vault), rec, "sql", {"X-OV-Ask-Id": "e-1"})
    assert resp.status_code == 200, resp.text
    spent = UsageStore().ask_spend_usd(service_id=_CALLER, ask_id="e-1")
    assert spent > 0.0
    assert _spend_rows()[-1]["est_cost_usd"] == pytest.approx(spent)


def test_per_ask_memory_holds_only_in_flight_work(
    vault: KeyVault, tmp_path: Path, monkeypatch: pytest.MonkeyPatch, flag_on: None
) -> None:
    from openmw.openvault.vault import route_policy as rp

    _key(vault, "openai")
    _tiered(tmp_path, monkeypatch, ask_usd=1.0)
    client = _client(vault)
    for n in range(5):
        headers = {"X-OV-Ask-Id": f"m-{n}", "X-OV-Escalate": "retry_heavier"}
        assert _post(client, _Recorder(_ok(_HEAVY)), "sql_light", headers).status_code == 200
    assert rp._ESCALATING == {}
    assert not any(k.startswith("ask:") for k in rp._PENDING)
    # The ledger, not process memory, keeps the one escalation used up.
    again = {"X-OV-Ask-Id": "m-0", "X-OV-Escalate": "retry_heavier"}
    assert _post(client, _Recorder(), "sql_light", again).status_code == 409


class _NoEscalations:
    def ask_escalations(self, *, service_id: str, ask_id: str, role: str) -> int:
        return 0


def test_in_process_escalation_state_has_a_ttl_and_a_size_cap(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from openmw.openvault.vault import route_policy as rp

    now = [1000.0]
    monkeypatch.setattr(rp, "_escalation_clock", lambda: now[0])
    monkeypatch.setattr(rp, "_ESCALATING_MAX", 3)

    def _bind(ask: str) -> Any:
        guard = SpendGuard(
            policy=load_route_policy(),
            ledger=_AskLedger(),
            caller_id=_CALLER,
            route_role="sql_light",
        )
        headers = {"X-OV-Ask-Id": ask, "X-OV-Escalate": "retry_heavier"}
        return rp.bind_ask(headers, guard, _NoEscalations())

    for n in range(5):
        assert _bind(f"t-{n}") is None
    assert len(rp._ESCALATING) == 3
    # Still in flight: a second escalation of the same ask is refused.
    refused = _bind("t-4")
    assert refused is not None and refused[0] == 409
    now[0] += rp.ESCALATION_TTL_S + 1
    assert _bind("t-new") is None
    assert list(rp._ESCALATING) == [(_CALLER, "t-new", "sql")]


# --- ledger row per hop ------------------------------------------------------------


def test_each_hop_of_an_ask_is_one_ledger_row_with_role_tier_model_tokens_usd(
    vault: KeyVault, tmp_path: Path, monkeypatch: pytest.MonkeyPatch, flag_on: None
) -> None:
    _key(vault, "openai")
    _tiered(tmp_path, monkeypatch)
    client = _client(vault)
    ask = {"X-OV-Ask-Id": "h-1"}
    assert _post(client, _Recorder(_ok(_PAID, 1000, 100)), "sql_light", ask).status_code == 200
    heavier = {**ask, "X-OV-Escalate": "retry_heavier"}
    assert _post(client, _Recorder(_ok(_HEAVY, 2000, 200)), "sql_light", heavier).status_code == 200
    refused = _post(client, _Recorder(), "sql", {**ask, "X-OV-Ask-Budget-Usd": "0.0000001"})
    assert refused.status_code == 402
    _post(client, _Recorder(_ok(_PAID)), "sql_light", {"X-OV-Ask-Id": "h-other"})

    data = client.get("/api/usage/asks/h-1").json()
    assert data["ok"] is True
    assert data["count"] == 3
    hops = data["hops"]
    picked = [
        (
            h["ask_id"],
            h["role"],
            h["tier"],
            h["model"],
            h["provider"],
            h["prompt_tokens"],
            h["completion_tokens"],
            h["status"],
        )
        for h in hops
    ]
    assert picked == [
        ("h-1", "sql_light", "light", _PAID, "openai", 1000, 100, 200),
        ("h-1", "sql", "escalated", _HEAVY, "openai", 2000, 200, 200),
        ("h-1", "sql", "", "", "", 0, 0, 402),
    ]
    assert hops[0]["est_usd"] == pytest.approx((1000 * 0.15 + 100 * 0.6) / 1e6)
    assert hops[1]["est_usd"] == pytest.approx((2000 * 2.5 + 200 * 10.0) / 1e6)
    assert hops[2]["est_usd"] == 0.0
    assert data["usd"] == pytest.approx(hops[0]["est_usd"] + hops[1]["est_usd"])
    assert all(h["service_id"] == _CALLER for h in hops)
    # The row itself carries model and tokens; no join is needed to read it.
    row = next(r for r in _spend_rows() if r["ask_id"] == "h-1")
    assert (row["provider"], row["model_served"]) == ("openai", _PAID)
    assert (row["prompt_tokens"], row["completion_tokens"]) == (1000, 100)


def test_ask_hops_are_loopback_only_for_an_anonymous_caller(
    vault: KeyVault, tmp_path: Path, monkeypatch: pytest.MonkeyPatch, flag_on: None
) -> None:
    app = create_app(
        vault=vault, mock_health=True, enable_precheck_loop=False, cortex_url="http://127.0.0.1:9"
    )
    remote = TestClient(app, client=("10.1.2.3", 5555))
    summary = remote.get("/api/usage/asks")
    hops = remote.get("/api/usage/asks/h-1")
    assert summary.status_code in (401, 403)
    assert hops.status_code == summary.status_code
    assert "hops" not in hops.text
    bad = _client(vault).get("/api/usage/asks/not%20valid")
    assert bad.status_code == 422
    assert bad.json()["error"]["type"] == ASK_INVALID_TYPE


def test_no_key_value_in_any_ledger_row_log_or_response(
    vault: KeyVault,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    flag_on: None,
    capsys: pytest.CaptureFixture[str],
    caplog: pytest.LogCaptureFixture,
) -> None:
    record = _key(vault, "openai")
    secret = vault.get_secret(record.id)
    assert secret == "placeholder-openai-not-a-key"
    _tiered(tmp_path, monkeypatch, ask_usd=0.0001)
    client = _client(vault)
    texts: list[str] = []
    for headers, role in (
        ({"X-OV-Ask-Id": "k-1"}, "sql_light"),
        ({"X-OV-Ask-Id": "k-1", "X-OV-Escalate": "retry_heavier"}, "sql_light"),
        ({"X-OV-Ask-Id": "k-1", "X-OV-Ask-Budget-Usd": "0.0000001"}, "sql"),
    ):
        resp = _post(client, _Recorder(_ok(_PAID)), role, headers)
        texts.append(resp.text + json.dumps(dict(resp.headers)))
    texts.append(client.get("/api/usage/asks/k-1").text)
    texts.append(client.get("/api/usage/asks", params={"since": 0}).text)
    with sqlite3.connect(UsageStore()._db_path) as conn:
        for (table,) in conn.execute("SELECT name FROM sqlite_master WHERE type='table'"):
            texts.extend(repr(r) for r in conn.execute(f"SELECT * FROM {table}"))
    captured = capsys.readouterr()
    texts.extend([captured.out, captured.err, caplog.text])
    assert not [t for t in texts if secret in t]
