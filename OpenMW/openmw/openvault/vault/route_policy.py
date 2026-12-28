"""FreeRoute role routing, price table, and hard spend caps (ROUTE-ROLE-BUDGET-01).

One policy file, loaded per request so an operator edit applies without a
restart:

* ``route_policy.json`` next to this module holds the shipped defaults.
* ``OPENVAULT_ROUTE_POLICY`` names an operator file layered on top. A role list
  in it replaces that role's list; ``models`` entries are checked before the
  defaults; ``caps.keys`` / ``caps.callers`` entries merge by id.

Three rules the gateway relies on:

* **A model is paid unless the policy marks it free.** There is no third
  state. An unpriced paid model is ``cost_unknown``: never null and never a
  guessed zero, and the hop is not sent upstream.
* **Paid needs a USD cap.** A paid hop is refused unless the vault key that
  would spend, or the caller, has a daily or monthly USD cap. That holds with
  or without ``role``. A missing cap is not an unlimited pool walk.
* **A cap that would be exceeded refuses.** It never walks on to a paid model
  to find room. Spend is the sum of ``usage_events.est_cost_usd`` in keys.db
  plus what other in-flight requests in this process have reserved.
"""

from __future__ import annotations

import json
import math
import os
import re
import threading
import time
from collections.abc import Callable, Mapping
from dataclasses import dataclass, field
from datetime import datetime, timezone
from fnmatch import fnmatchcase
from pathlib import Path
from typing import Any, Protocol

import structlog

log = structlog.get_logger()

ROUTE_ROLES: tuple[str, ...] = (
    "sql",
    "tool",
    "reason",
    "summarize",
    "grain",
    "ontology",
    # COST-ROUTER-01 (#195): roles the analyst loop needs, plus light tiers.
    "plan",
    "codegen",
    "early_clarify",
    "sql_light",
    "reason_light",
)
#: Light tier -> the role a ``retry_heavier`` escalation walks. The policy file
#: names the models for both; the caller never does.
LIGHT_TIERS: dict[str, str] = {"sql_light": "sql", "reason_light": "reason"}
#: ``OV_ASK_BUDGET=1`` turns on the per-ask budget and ``retry_heavier``. Any
#: other value (unset, ``true``, ``01``) leaves routing byte-identical.
ASK_BUDGET_ENV = "OV_ASK_BUDGET"
ASK_ID_HEADER = "X-OV-Ask-Id"
ASK_BUDGET_HEADER = "X-OV-Ask-Budget-Usd"
#: Body twin of ``ASK_BUDGET_HEADER``. Read and stripped only with the flag on;
#: flag off it passes upstream as any other undeclared field always has.
ASK_BUDGET_FIELD = "ask_budget_usd"
#: Body fields the gateway owns only while ``OV_ASK_BUDGET=1``.
ASK_GATEWAY_FIELDS: tuple[str, ...] = (ASK_BUDGET_FIELD,)
ESCALATE_HEADER = "X-OV-Escalate"
RETRY_HEAVIER = "retry_heavier"
ASK_SCOPE = "ask"
ASK_BUDGET_ERROR_TYPE = "openvault_ask_budget_exceeded"
ASK_INVALID_TYPE = "openvault_ask_invalid"
ESCALATION_USED_TYPE = "openvault_escalation_used"
TIER_LIGHT = "light"
TIER_ESCALATED = "escalated"
#: Largest per-ask budget a caller may name. A budget can only lower spend; a
#: number this large is a typo, not a plan.
MAX_ASK_BUDGET_USD = 100.0
_ASK_ID_RE = re.compile(r"^[A-Za-z0-9_.:-]{1,64}$")
#: Roles the shipped policy leaves EMPTY. They accept a request, but serve nothing
#: until an operator's ``OPENVAULT_ROUTE_POLICY`` lists hops for them (BANK-03:
#: outside and paid models are off by default). ``escalate`` is the stronger-model
#: rung (F110); the only hop type it is meant for is a paid Anthropic one.
OPT_IN_ROLES: tuple[str, ...] = ("escalate",)
ALL_ROLES: tuple[str, ...] = ROUTE_ROLES + OPT_IN_ROLES
#: Providers that are paid by nature. A policy may not mark one free.
#: ``deepseek`` (F-TBD-105): a measurement-only vault may route to it, and a free
#: mark there would skip the caller's USD/day cap.
PAID_ONLY_PROVIDERS: tuple[str, ...] = ("anthropic", "deepseek")
POLICY_ENV = "OPENVAULT_ROUTE_POLICY"
DEFAULT_POLICY_PATH = Path(__file__).with_name("route_policy.json")

BUDGET_EXCEEDED = "budget_exceeded"
#: Response and ledger token for a paid model with no price. Not a number.
COST_UNKNOWN = "cost_unknown"
BUDGET_ERROR_TYPE = "openvault_budget_exceeded"
UNKNOWN_ROLE_TYPE = "openvault_unknown_role"
PROVIDER_RESTRICTED_TYPE = "openvault_provider_restricted"
PROVIDER_RESTRICTED = "provider_restricted"
#: ``BudgetBlock.scope`` for a provider this caller may not use at all.
PROVIDER_ACCESS_SCOPE = "provider_access"
ROLE_CONFLICT_TYPE = "openvault_role_conflict"
POLICY_INVALID_TYPE = "openvault_route_policy_invalid"

_SCOPE_KEY = "key"
_SCOPE_CALLER = "caller"

#: Largest ``n`` or ``best_of`` a capped paid hop will reserve for. OpenAI's own
#: ``n`` ceiling; anything above it is refused rather than guessed at.
MAX_COMPLETIONS = 128

#: Input tokens one image part may bill, held on a capped paid hop when the
#: model's policy entry names no ``image_tokens``. It is the largest published
#: per-image count we know of: OpenAI's gpt-4o-mini at high detail bills 2,833
#: base tokens plus 5,667 per 512 px tile, and the largest tiling after its
#: 2048 px / 768 px scaling is 4 x 2 = 8 tiles, so 2,833 + 8 x 5,667 = 48,169
#: (OpenAI vision guide, "Calculating costs"). Other OpenAI models, Anthropic
#: (about 1,600 per image) and Gemini (258 per tile) bill less. An operator who
#: knows a model's own worst case sets ``models[*].image_tokens``.
DEFAULT_IMAGE_TOKENS = 2_833 + 8 * 5_667
_COMPLETION_FIELDS = ("n", "best_of")


class RoutePolicyError(ValueError):
    """The policy file cannot be read. Callers fail closed on this."""


@dataclass(frozen=True)
class RoleHop:
    provider: str
    model: str


@dataclass(frozen=True)
class ModelPrice:
    free: bool
    usd_per_1m_in: float | None = None
    usd_per_1m_out: float | None = None
    usd_per_1m_cache_read: float | None = None
    usd_per_1m_cache_write: float | None = None
    #: Worst-case input tokens for one image part on this model, or None for
    #: ``DEFAULT_IMAGE_TOKENS``. Used only to size the hold on a capped paid hop.
    image_tokens: int | None = None

    @property
    def image_allowance(self) -> int:
        return self.image_tokens if self.image_tokens is not None else DEFAULT_IMAGE_TOKENS

    def cost(
        self,
        tokens_in: int,
        tokens_out: int,
        *,
        cache_read: int = 0,
        cache_write: int = 0,
    ) -> float | None:
        """USD for this many tokens. None when a paid model has no price.

        ``tokens_in`` is the full prompt (uncached + cache write + cache read).
        A missing cache price uses the input rate, so a cache hit never under-
        counts against the cap.
        """
        if self.free:
            return 0.0
        if self.usd_per_1m_in is None or self.usd_per_1m_out is None:
            return None
        in_rate = self.usd_per_1m_in
        out_rate = self.usd_per_1m_out
        read_rate = in_rate if self.usd_per_1m_cache_read is None else self.usd_per_1m_cache_read
        write_rate = in_rate if self.usd_per_1m_cache_write is None else self.usd_per_1m_cache_write
        read = max(0, cache_read)
        write = max(0, cache_write)
        uncached = max(0, tokens_in - read - write)
        usd = (
            uncached * in_rate
            + write * write_rate
            + read * read_rate
            + max(0, tokens_out) * out_rate
        ) / 1_000_000.0
        return round(usd, 8)


PAID_UNPRICED = ModelPrice(free=False)


@dataclass(frozen=True)
class SpendCap:
    daily_usd: float | None = None
    monthly_usd: float | None = None
    max_tokens_per_request: int | None = None
    #: COST-ROUTER-01: most one ask (``X-OV-Ask-Id``) may spend. Never counts
    #: as the USD cap a paid hop needs: ask ids are the caller's to mint.
    ask_usd: float | None = None

    @property
    def has_usd_cap(self) -> bool:
        return self.daily_usd is not None or self.monthly_usd is not None


#: Queue deadline when the policy names none: how long a request waits for a
#: busy upstream key before 429 ``openvault_all_hops_busy`` (OpenVault#201).
DEFAULT_PACE_QUEUE_DEADLINE_MS = 2000


@dataclass(frozen=True)
class PaceLimit:
    """Egress limit for one upstream key (OpenVault#201).

    ``max_in_flight`` caps concurrent sends on the key. ``requests`` per
    ``window_ms`` paces sends over a trailing window. ``None`` means no limit
    from this layer. Every entry that sets a number names its ``source``: the
    provider console or docs page it came from, or the decision that set a
    gateway default. Same rule as ``ProviderSpec.context_window``.
    """

    max_in_flight: int | None = None
    requests: int | None = None
    window_ms: int | None = None
    source: str = ""

    def over(self, base: PaceLimit) -> PaceLimit:
        """This layer on top of ``base``: each field this layer sets wins."""
        paced = self.requests is not None
        return PaceLimit(
            max_in_flight=(
                self.max_in_flight if self.max_in_flight is not None else base.max_in_flight
            ),
            requests=self.requests if paced else base.requests,
            window_ms=self.window_ms if paced else base.window_ms,
            source=self.source or base.source,
        )


@dataclass(frozen=True)
class PacePolicy:
    """``pace`` block: default, then provider, then key id. Off unless the flag is set."""

    queue_deadline_ms: int = DEFAULT_PACE_QUEUE_DEADLINE_MS
    default: PaceLimit = field(default_factory=PaceLimit)
    providers: dict[str, PaceLimit] = field(default_factory=dict)
    keys: dict[str, PaceLimit] = field(default_factory=dict)

    def limit_for(self, provider: str, key_id: str) -> PaceLimit:
        limit = self.default
        by_provider = self.providers.get(provider)
        if by_provider is not None:
            limit = by_provider.over(limit)
        by_key = self.keys.get(key_id)
        if by_key is not None:
            limit = by_key.over(limit)
        return limit


@dataclass(frozen=True)
class RoutePolicy:
    roles: dict[str, tuple[RoleHop, ...]]
    #: Ordered ``(pattern, price)``; operator entries first. Exact beats glob.
    models: tuple[tuple[str, ModelPrice], ...]
    key_caps: dict[str, SpendCap]
    caller_caps: dict[str, SpendCap]
    max_tokens_per_request: int | None
    sources: tuple[str, ...] = ()
    #: ``caps.ask_usd``: per-ask ceiling for every caller (COST-ROUTER-01).
    ask_usd: float | None = None
    #: ``provider_access``: provider -> issued OpenVault key ids that may use it.
    #: A provider listed here is closed to every other caller, loopback
    #: services included. A provider not listed is open, as before.
    provider_access: dict[str, frozenset[str]] = field(default_factory=dict)
    #: ``pace``: per upstream key egress limits (OpenVault#201). Read only
    #: when ``OPENVAULT_EGRESS_PACE=1``.
    pace: PacePolicy = field(default_factory=PacePolicy)

    def provider_allowed(self, provider: str, api_key_id: str) -> bool:
        """True unless ``provider`` is restricted and this key is not on its list.

        Only an issued key id counts. A loopback ``service_id`` is the caller's
        own claim, so it never unlocks a restricted provider.
        """
        allowed = self.provider_access.get(provider)
        if allowed is None:
            return True
        return bool(api_key_id) and api_key_id in allowed

    def price_for(self, provider: str, model: str) -> ModelPrice:
        name = f"{provider}/{model}"
        for pattern, price in self.models:
            if pattern == name:
                return price
        for pattern, price in self.models:
            if fnmatchcase(name, pattern):
                return price
        return PAID_UNPRICED

    def hops_for(self, role: str) -> tuple[RoleHop, ...]:
        return self.roles.get(role, ())


def _non_negative(value: Any, where: str) -> float | None:
    if value is None:
        return None
    if isinstance(value, bool) or not isinstance(value, int | float):
        raise RoutePolicyError(f"{where} must be a number or null")
    number = float(value)
    if not math.isfinite(number) or number < 0:
        raise RoutePolicyError(f"{where} must be finite and >= 0")
    return number


def _positive_int(value: Any, where: str) -> int | None:
    if value is None:
        return None
    if isinstance(value, bool) or not isinstance(value, int) or value <= 0:
        raise RoutePolicyError(f"{where} must be a positive integer or null")
    return value


def _parse_roles(raw: Any, where: str) -> dict[str, tuple[RoleHop, ...]]:
    if raw is None:
        return {}
    if not isinstance(raw, dict):
        raise RoutePolicyError(f"{where}.roles must be an object")
    out: dict[str, tuple[RoleHop, ...]] = {}
    for role, hops in raw.items():
        if role not in ALL_ROLES:
            raise RoutePolicyError(f"{where}.roles.{role} is not one of {list(ALL_ROLES)}")
        if not isinstance(hops, list):
            raise RoutePolicyError(f"{where}.roles.{role} must be a list")
        parsed: list[RoleHop] = []
        for hop in hops:
            provider = hop.get("provider") if isinstance(hop, dict) else None
            model = hop.get("model") if isinstance(hop, dict) else None
            if not isinstance(provider, str) or not isinstance(model, str):
                raise RoutePolicyError(f"{where}.roles.{role} entries need provider and model")
            if not provider.strip() or not model.strip():
                raise RoutePolicyError(f"{where}.roles.{role} entries need provider and model")
            parsed.append(RoleHop(provider=provider.strip(), model=model.strip()))
        out[role] = tuple(parsed)
    return out


def _parse_models(raw: Any, where: str) -> list[tuple[str, ModelPrice]]:
    if raw is None:
        return []
    if not isinstance(raw, dict):
        raise RoutePolicyError(f"{where}.models must be an object")
    out: list[tuple[str, ModelPrice]] = []
    for pattern, entry in raw.items():
        if not isinstance(entry, dict):
            raise RoutePolicyError(f"{where}.models.{pattern} must be an object")
        free = entry.get("free", False)
        if not isinstance(free, bool):
            raise RoutePolicyError(f"{where}.models.{pattern}.free must be true or false")
        out.append(
            (
                str(pattern),
                ModelPrice(
                    free=free,
                    usd_per_1m_in=_non_negative(
                        entry.get("usd_per_1m_in"), f"{where}.models.{pattern}.usd_per_1m_in"
                    ),
                    usd_per_1m_out=_non_negative(
                        entry.get("usd_per_1m_out"), f"{where}.models.{pattern}.usd_per_1m_out"
                    ),
                    usd_per_1m_cache_read=_non_negative(
                        entry.get("usd_per_1m_cache_read"),
                        f"{where}.models.{pattern}.usd_per_1m_cache_read",
                    ),
                    usd_per_1m_cache_write=_non_negative(
                        entry.get("usd_per_1m_cache_write"),
                        f"{where}.models.{pattern}.usd_per_1m_cache_write",
                    ),
                    image_tokens=_positive_int(
                        entry.get("image_tokens"), f"{where}.models.{pattern}.image_tokens"
                    ),
                ),
            )
        )
    return out


def _parse_cap(raw: Any, where: str) -> SpendCap:
    if not isinstance(raw, dict):
        raise RoutePolicyError(f"{where} must be an object")
    return SpendCap(
        daily_usd=_non_negative(raw.get("daily_usd"), f"{where}.daily_usd"),
        monthly_usd=_non_negative(raw.get("monthly_usd"), f"{where}.monthly_usd"),
        max_tokens_per_request=_positive_int(
            raw.get("max_tokens_per_request"), f"{where}.max_tokens_per_request"
        ),
        ask_usd=_non_negative(raw.get("ask_usd"), f"{where}.ask_usd"),
    )


def _parse_cap_map(raw: Any, where: str) -> dict[str, SpendCap]:
    if raw is None:
        return {}
    if not isinstance(raw, dict):
        raise RoutePolicyError(f"{where} must be an object")
    return {str(ident): _parse_cap(cap, f"{where}.{ident}") for ident, cap in raw.items()}


def _parse_provider_access(raw: Any, where: str) -> dict[str, frozenset[str]]:
    """``{"anthropic": ["<key id>", ...]}``. An empty list closes the provider to all."""
    if raw is None:
        return {}
    if not isinstance(raw, dict):
        raise RoutePolicyError(f"{where} must be an object")
    out: dict[str, frozenset[str]] = {}
    for provider, ids in raw.items():
        if not isinstance(ids, list) or not all(isinstance(i, str) and i.strip() for i in ids):
            raise RoutePolicyError(f"{where}.{provider} must be a list of OpenVault key ids")
        out[str(provider).strip().lower()] = frozenset(i.strip() for i in ids)
    return out


def _parse_pace_limit(raw: Any, where: str) -> PaceLimit:
    """One pace entry. A number with no ``source`` is refused, not guessed at."""
    if not isinstance(raw, dict):
        raise RoutePolicyError(f"{where} must be an object")
    max_in_flight = _positive_int(raw.get("max_in_flight"), f"{where}.max_in_flight")
    requests = _positive_int(raw.get("requests"), f"{where}.requests")
    window_ms = _positive_int(raw.get("window_ms"), f"{where}.window_ms")
    if (requests is None) != (window_ms is None):
        raise RoutePolicyError(f"{where}: requests and window_ms are set together")
    source = raw.get("source")
    if source is not None and not isinstance(source, str):
        raise RoutePolicyError(f"{where}.source must be a string")
    source = (source or "").strip()
    if (max_in_flight is not None or requests is not None) and not source:
        raise RoutePolicyError(f"{where}.source must name where the limit comes from")
    return PaceLimit(
        max_in_flight=max_in_flight, requests=requests, window_ms=window_ms, source=source
    )


def _parse_pace_map(raw: Any, where: str) -> dict[str, PaceLimit]:
    if raw is None:
        return {}
    if not isinstance(raw, dict):
        raise RoutePolicyError(f"{where} must be an object")
    return {
        str(ident).strip(): _parse_pace_limit(entry, f"{where}.{ident}")
        for ident, entry in raw.items()
    }


def _merge_pace(base: PacePolicy, raw: Any, where: str) -> PacePolicy:
    """Layer one file's ``pace`` block. ``providers`` and ``keys`` merge by id."""
    if raw is None:
        return base
    if not isinstance(raw, dict):
        raise RoutePolicyError(f"{where} must be an object")
    deadline = base.queue_deadline_ms
    if "queue_deadline_ms" in raw:
        value = raw.get("queue_deadline_ms")
        if isinstance(value, bool) or not isinstance(value, int) or value < 0:
            raise RoutePolicyError(f"{where}.queue_deadline_ms must be an integer >= 0")
        deadline = value
    default = base.default
    if raw.get("default") is not None:
        default = _parse_pace_limit(raw.get("default"), f"{where}.default")
    providers = {**base.providers, **_parse_pace_map(raw.get("providers"), f"{where}.providers")}
    keys = {**base.keys, **_parse_pace_map(raw.get("keys"), f"{where}.keys")}
    return PacePolicy(queue_deadline_ms=deadline, default=default, providers=providers, keys=keys)


def _read_layer(path: Path) -> dict[str, Any]:
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError) as exc:
        # The caller sees only the file name. An OSError string carries the full
        # path, which is nobody's business but the operator's log.
        log.error("route_policy_unreadable", path=str(path), error=str(exc))
        raise RoutePolicyError(f"cannot read route policy {path.name}") from exc
    if not isinstance(raw, dict):
        raise RoutePolicyError(f"route policy {path.name} must be a JSON object")
    return raw


def load_route_policy() -> RoutePolicy:
    """Shipped defaults plus the ``OPENVAULT_ROUTE_POLICY`` file, if set."""
    paths = [DEFAULT_POLICY_PATH]
    override = (os.environ.get(POLICY_ENV) or "").strip()
    if override:
        paths.append(Path(override))
    roles: dict[str, tuple[RoleHop, ...]] = {}
    models: list[tuple[str, ModelPrice]] = []
    key_caps: dict[str, SpendCap] = {}
    caller_caps: dict[str, SpendCap] = {}
    max_tokens: int | None = None
    ask_usd: float | None = None
    provider_access: dict[str, frozenset[str]] = {}
    pace = PacePolicy()
    for path in paths:
        layer = _read_layer(path)
        where = path.name
        roles.update(_parse_roles(layer.get("roles"), where))
        pace = _merge_pace(pace, layer.get("pace"), f"{where}.pace")
        provider_access.update(
            _parse_provider_access(layer.get("provider_access"), f"{where}.provider_access")
        )
        models = _parse_models(layer.get("models"), where) + models
        caps = layer.get("caps")
        if caps is None:
            caps = {}
        if not isinstance(caps, dict):
            raise RoutePolicyError(f"{where}.caps must be an object")
        key_caps.update(_parse_cap_map(caps.get("keys"), f"{where}.caps.keys"))
        caller_caps.update(_parse_cap_map(caps.get("callers"), f"{where}.caps.callers"))
        if "max_tokens_per_request" in caps:
            max_tokens = _positive_int(
                caps.get("max_tokens_per_request"), f"{where}.caps.max_tokens_per_request"
            )
        if "ask_usd" in caps:
            ask_usd = _non_negative(caps.get("ask_usd"), f"{where}.caps.ask_usd")
    policy = RoutePolicy(
        roles=roles,
        models=tuple(models),
        key_caps=key_caps,
        caller_caps=caller_caps,
        max_tokens_per_request=max_tokens,
        sources=tuple(str(p) for p in paths),
        ask_usd=ask_usd,
        provider_access=provider_access,
        pace=pace,
    )
    _refuse_free_paid_providers(policy)
    return policy


def _refuse_free_paid_providers(policy: RoutePolicy) -> None:
    """A hop on a paid-only provider that the price table calls free is a lie.

    Free skips every cap check, so ``anthropic/*`` marked ``"free": true`` (or a
    ``*`` glob that happens to match) would spend with no cap and no price.
    Refuse the file instead of trusting it.
    """
    for role, hops in policy.roles.items():
        for hop in hops:
            if hop.provider not in PAID_ONLY_PROVIDERS:
                continue
            if policy.price_for(hop.provider, hop.model).free:
                raise RoutePolicyError(
                    f"roles.{role}: {hop.provider}/{hop.model} is a paid model and "
                    "cannot be marked free in the route policy"
                )


def ask_budget_enabled() -> bool:
    """True only when ``OV_ASK_BUDGET`` is exactly ``1``."""
    return os.environ.get(ASK_BUDGET_ENV, "") == "1"


def parse_ask_id(value: str | None) -> str | None:
    """``None`` when absent. A present id must match ``[A-Za-z0-9_.:-]{1,64}``."""
    if value is None:
        return None
    text = value.strip()
    if not text:
        return None
    if not _ASK_ID_RE.fullmatch(text):
        raise ValueError("ask id")
    return text


def parse_ask_budget(value: str | None) -> float | None:
    """A finite USD amount above 0 and at most ``MAX_ASK_BUDGET_USD``."""
    if value is None or not value.strip():
        return None
    try:
        number = float(value.strip())
    except ValueError as exc:
        raise ValueError("ask budget") from exc
    if not math.isfinite(number) or number <= 0 or number > MAX_ASK_BUDGET_USD:
        raise ValueError("ask budget")
    return number


def parse_ask_budget_field(value: object) -> float | None:
    """The ``ask_budget_usd`` body field: a JSON number or a numeric string.

    Same bounds as the header. ``true`` is not 1 USD, and a list is not a number.
    """
    if value is None:
        return None
    if isinstance(value, bool) or not isinstance(value, int | float | str):
        raise ValueError("ask budget")
    if isinstance(value, str):
        return parse_ask_budget(value)
    try:
        number = float(value)
    except OverflowError as exc:
        raise ValueError("ask budget") from exc
    if not math.isfinite(number) or number <= 0 or number > MAX_ASK_BUDGET_USD:
        raise ValueError("ask budget")
    return number


@dataclass(frozen=True)
class AskScope:
    """One analyst question. Every hop that names it shares ``limit_usd``."""

    ask_id: str
    #: None when no budget applies; the ask is still written to the ledger.
    limit_usd: float | None = None


def ask_limit(policy: RoutePolicy, caller_id: str, requested: float | None) -> float | None:
    """The smallest of the caller's request, its policy cap, and the global cap.

    A caller can lower its ask budget, never raise it past the policy.
    """
    caller = policy.caller_caps.get(caller_id)
    found = [
        v for v in (requested, caller.ask_usd if caller else None, policy.ask_usd) if v is not None
    ]
    return min(found) if found else None


def ask_invalid_body(what: str) -> dict[str, Any]:
    messages = {
        "ask_id": f"{ASK_ID_HEADER} must be 1-64 characters from A-Z a-z 0-9 _ . : -",
        "ask_budget": (
            f"{ASK_BUDGET_HEADER} and the {ASK_BUDGET_FIELD} body field must be a USD "
            f"amount above 0 and at most {MAX_ASK_BUDGET_USD:g}"
        ),
        "escalate_value": f"{ESCALATE_HEADER} must be {RETRY_HEAVIER}",
        "ask_budget_needs_id": (
            f"{ASK_BUDGET_HEADER} or {ASK_BUDGET_FIELD} needs an {ASK_ID_HEADER}"
        ),
        "escalate_role": (
            f"{RETRY_HEAVIER} needs a light role ({', '.join(LIGHT_TIERS)}) and an {ASK_ID_HEADER}"
        ),
    }
    return {
        "error": {"message": messages[what], "type": ASK_INVALID_TYPE, "field": what},
        **empty_stamps(),
    }


class EscalationLedger(Protocol):
    def ask_escalations(self, *, service_id: str, ask_id: str, role: str) -> int: ...


_ESCALATING_LOCK = threading.Lock()
#: ``(caller, ask_id, heavy_role)`` -> admit time, for escalations admitted in
#: this process and not yet written to the ledger. The ledger is the record;
#: this only stops two concurrent requests both passing the ledger check
#: before either row is written. The entry goes when the request's ledger row
#: is written (or it did not serve). ``ESCALATION_TTL_S`` and
#: ``_ESCALATING_MAX`` bound what is left, so no caller can grow it without
#: limit by minting ask ids.
_ESCALATING: dict[tuple[str, str, str], float] = {}
_ESCALATING_MAX = 10_000
#: Longer than any request may run (the stream idle and total timeouts are
#: minutes), so an entry is not dropped while its request is still in flight.
ESCALATION_TTL_S = 3600.0
_escalation_clock: Callable[[], float] = time.monotonic


def _prune_escalations(now: float) -> None:
    """Drop expired entries, then the oldest past the size cap. Lock held."""
    for key in [k for k, at in _ESCALATING.items() if now - at > ESCALATION_TTL_S]:
        del _ESCALATING[key]
    while len(_ESCALATING) > _ESCALATING_MAX:
        _ESCALATING.pop(next(iter(_ESCALATING)))


def release_escalation(caller_id: str, ask_id: str, role: str) -> None:
    """Forget the in-flight escalation.

    Call when the request did not serve (the escalation stays unused) or when
    its ledger row is written (the ledger now counts it).
    """
    with _ESCALATING_LOCK:
        _ESCALATING.pop((caller_id, ask_id, role), None)


def reset_escalations() -> None:
    with _ESCALATING_LOCK:
        _ESCALATING.clear()


def bind_ask(
    headers: Mapping[str, str],
    spend: SpendGuard,
    ledger: EscalationLedger,
    body_budget: object = None,
) -> tuple[int, dict[str, Any]] | None:
    """Read the COST-ROUTER-01 headers onto ``spend``. Call only with the flag on.

    ``body_budget`` is the request's ``ask_budget_usd`` field. With both it and
    the header, the smaller applies. Returns a refusal ``(status, body)``, or
    None when the request may go on. ``retry_heavier`` swaps a light role for
    its heavy role once per ask.
    """
    try:
        ask_id = parse_ask_id(headers.get(ASK_ID_HEADER))
    except ValueError:
        return 422, ask_invalid_body("ask_id")
    try:
        named = [
            b
            for b in (
                parse_ask_budget(headers.get(ASK_BUDGET_HEADER)),
                parse_ask_budget_field(body_budget),
            )
            if b is not None
        ]
    except ValueError:
        return 422, ask_invalid_body("ask_budget")
    budget = min(named) if named else None
    if budget is not None and ask_id is None:
        return 422, ask_invalid_body("ask_budget_needs_id")
    escalate = (headers.get(ESCALATE_HEADER) or "").strip()
    role = spend.route_role
    if escalate:
        if escalate != RETRY_HEAVIER:
            return 422, ask_invalid_body("escalate_value")
        if role not in LIGHT_TIERS or ask_id is None:
            return 422, ask_invalid_body("escalate_role")
        heavy = LIGHT_TIERS[role]
        key = (spend.caller_id, ask_id, heavy)
        with _ESCALATING_LOCK:
            now = _escalation_clock()
            _prune_escalations(now)
            used = key in _ESCALATING or (
                ledger.ask_escalations(service_id=spend.caller_id, ask_id=ask_id, role=heavy) > 0
            )
            if used:
                return 409, escalation_used_body(ask_id, heavy)
            _ESCALATING[key] = now
            _prune_escalations(now)
        spend.route_role = heavy
        spend.route_tier = TIER_ESCALATED
    elif role in LIGHT_TIERS:
        spend.route_tier = TIER_LIGHT
    if ask_id is not None:
        spend.ask = AskScope(
            ask_id=ask_id, limit_usd=ask_limit(spend.policy, spend.caller_id, budget)
        )
    return None


def escalation_used_body(ask_id: str, role: str) -> dict[str, Any]:
    return {
        "error": {
            "message": (
                f"ask {ask_id} already escalated {role} once; send the light role or "
                "start a new ask"
            ),
            "type": ESCALATION_USED_TYPE,
            "role": role,
        },
        **empty_stamps(),
    }


def parse_route_role(value: object) -> str | None:
    """``None`` keeps today's routing. Anything outside ROUTE_ROLES raises."""
    if value is None:
        return None
    if isinstance(value, str) and value in ALL_ROLES:
        return value
    raise ValueError(value)


def unknown_role_body(value: object) -> dict[str, Any]:
    return {
        "error": {
            "message": f"role must be one of {', '.join(ALL_ROLES)}, or omitted",
            "type": UNKNOWN_ROLE_TYPE,
            "role": value if isinstance(value, str | int | float | bool) else str(value),
            "allowed": list(ALL_ROLES),
        },
        **empty_stamps(),
    }


def role_conflict_body(flag: str) -> dict[str, Any]:
    return {
        "error": {
            "message": f"role picks the model list; it cannot be combined with {flag}",
            "type": ROLE_CONFLICT_TYPE,
            "conflicts_with": flag,
        },
        **empty_stamps(),
    }


def policy_invalid_body(exc: RoutePolicyError) -> dict[str, Any]:
    return {
        "error": {"message": str(exc), "type": POLICY_INVALID_TYPE},
        **empty_stamps(),
    }


def empty_stamps() -> dict[str, Any]:
    """Nothing served, nothing spent."""
    return {
        "model": None,
        "provider": None,
        "tokens_in": 0,
        "tokens_out": 0,
        "est_cost_usd": 0.0,
    }


@dataclass(frozen=True)
class BudgetBlock:
    """Which cap refused the request, and by how much."""

    #: ``key`` | ``caller`` | ``ask`` | ``request`` (tokens or completions) |
    #: ``paid_default``
    scope: str
    #: ``daily_usd`` | ``monthly_usd`` | ``ask_usd`` | ``max_tokens_per_request`` |
    #: ``completions`` | ``paid_requires_cap``
    limit_name: str
    limit: float | int
    spent: float | int | None
    requested: float | int | None
    #: Caller id, or the first 8 characters of a vault key id. Never a secret.
    cap_id: str = ""
    provider: str = ""
    model: str = ""

    @property
    def cap(self) -> str:
        if self.scope in ("paid_default", PROVIDER_ACCESS_SCOPE):
            return self.scope
        return f"{self.scope}.{self.limit_name}"

    def message(self) -> str:
        if self.scope == PROVIDER_ACCESS_SCOPE:
            return (
                f"{self.provider} is restricted by the route policy to listed OpenVault "
                "keys, and this caller is not one of them"
            )
        if self.scope == "paid_default":
            return (
                f"{self.provider}/{self.model} is a paid model and no USD cap is set for "
                "this key or caller; paid models stay off until one is"
            )
        if self.scope == "request" and self.limit_name == "completions":
            return (
                f"{self.provider}/{self.model} is a capped paid model; n and best_of must each "
                f"be a whole number from 1 to {self.limit} so the reservation can cover them"
            )
        if self.scope == "request":
            return f"request asks for {self.requested} output tokens; the cap is {self.limit}"
        if self.scope == ASK_SCOPE and self.requested is not None:
            return (
                f"ask {self.cap_id} has a {self.limit} USD budget; {self.spent} spent, "
                f"{self.provider}/{self.model} needs up to ~{self.requested}"
            )
        if self.requested is None:
            return (
                f"{self.provider}/{self.model} has no price in the route policy, so "
                f"{self.cap} cannot be checked"
            )
        return (
            f"{self.cap} is {self.limit} USD; {self.spent} spent, "
            f"this request needs ~{self.requested}"
        )

    @property
    def error_type(self) -> str:
        if self.scope == PROVIDER_ACCESS_SCOPE:
            return PROVIDER_RESTRICTED_TYPE
        return ASK_BUDGET_ERROR_TYPE if self.scope == ASK_SCOPE else BUDGET_ERROR_TYPE

    def to_body(self) -> dict[str, Any]:
        body = self._body()
        if self.scope == ASK_SCOPE:
            # Flat copies of cap_detail so a caller can write an honest partial
            # ("stopped at 0.049 of 0.05 USD") without reading the generic shape.
            body["error"]["ask_id"] = self.cap_id
            body["error"]["ask_budget_usd"] = self.limit
            body["error"]["ask_spent_usd"] = self.spent
        return body

    def _body(self) -> dict[str, Any]:
        return {
            "error": {
                "message": self.message(),
                "type": self.error_type,
                "reason": (
                    PROVIDER_RESTRICTED if self.scope == PROVIDER_ACCESS_SCOPE else BUDGET_EXCEEDED
                ),
                "cap": self.cap,
                "cap_detail": {
                    "scope": self.scope,
                    "id": self.cap_id,
                    "limit_name": self.limit_name,
                    "limit": self.limit,
                    "spent": self.spent,
                    "requested": self.requested,
                    "unit": (
                        "completions"
                        if self.limit_name == "completions"
                        else "tokens"
                        if self.scope == "request"
                        else "usd"
                    ),
                    "provider": self.provider or None,
                    "model": self.model or None,
                },
            },
            **empty_stamps(),
            "served_provider": None,
            "served_model": None,
            "served_local": False,
        }


def block_is_unpriced(block: BudgetBlock) -> bool:
    """True when the refusal is a missing price, not a token or completion count."""
    return block.requested is None and block.scope not in ("request", PROVIDER_ACCESS_SCOPE)


def hop_label(provider: str, model: str) -> str:
    """``provider/model`` safe for a response header and the ledger."""
    text = f"{provider}/{model}".replace("\r", "").replace("\n", "")
    return text[:200]


def downgrade_of(blocks: list[BudgetBlock], *, provider: str, model: str) -> dict[str, Any]:
    """Fields for a response that served only after a budget refusal.

    Empty when nothing was refused or nothing served. ``from`` is the first
    refused hop. ``to`` is the hop that served.
    """
    if not blocks or not provider:
        return {}
    first = blocks[0]
    if not first.provider and not first.model:
        return {}
    return {
        "served_downgraded": True,
        "downgraded_from": hop_label(first.provider, first.model),
        "downgraded_to": hop_label(provider, model),
    }


class SpendLedger(Protocol):
    def spend_usd(
        self, *, vault_key_id: str | None = None, service_id: str | None = None, since: float
    ) -> float: ...

    def ask_spend_usd(self, *, service_id: str, ask_id: str) -> float: ...


def day_start(now: float) -> float:
    current = datetime.fromtimestamp(now, timezone.utc)
    return current.replace(hour=0, minute=0, second=0, microsecond=0).timestamp()


def month_start(now: float) -> float:
    current = datetime.fromtimestamp(now, timezone.utc)
    return current.replace(day=1, hour=0, minute=0, second=0, microsecond=0).timestamp()


def requested_completions(body: Mapping[str, object]) -> int | None:
    """How many completions one call bills for: ``n`` times ``best_of``.

    Each defaults to 1 when absent or null. ``None`` means the count cannot be
    bounded: a field that is present but is not a whole number from 1 to
    ``MAX_COMPLETIONS`` (a bool, string, float, zero, negative, or oversized
    value). Callers refuse a capped paid hop on ``None`` rather than guess.
    """
    total = 1
    for name in _COMPLETION_FIELDS:
        value = body.get(name)
        if value is None:
            continue
        if isinstance(value, bool) or not isinstance(value, int):
            return None
        if not 1 <= value <= MAX_COMPLETIONS:
            return None
        total *= value
    return total


_PENDING_LOCK = threading.Lock()
#: USD reserved by in-flight hops in this process, by ``scope:id``.
_PENDING: dict[str, float] = {}


def reset_pending() -> None:
    with _PENDING_LOCK:
        _PENDING.clear()


@dataclass(frozen=True)
class FailedHop:
    """A paid hop that failed after the service may have started work.

    One ledger row of its own (OpenVault#230). ``est_cost_usd`` is the measured
    cost when the hop reported its final usage, else the held worst case with
    ``estimated`` set. Counts and ids only, never request or answer text.
    """

    provider: str
    model: str
    vault_key_id: str
    status: int
    error_type: str
    est_cost_usd: float | None
    estimated: bool
    total_tokens: int
    prompt_tokens: int = 0
    completion_tokens: int = 0
    input_tokens_uncached: int = 0
    cache_read_tokens: int = 0
    cache_write_tokens: int = 0


@dataclass
class SpendGuard:
    """Per-request budget state: which caps apply, and what this hop holds."""

    policy: RoutePolicy
    ledger: SpendLedger
    #: Credential-bound for issued keys (the key id); ``service_id`` for loopback.
    caller_id: str
    route_role: str | None = None
    #: The issued key that authenticated this request, or "" for loopback. Only
    #: this unlocks a ``provider_access`` provider; ``caller_id`` can be claimed.
    api_key_id: str = ""
    clock: Callable[[], float] = time.time
    #: COST-ROUTER-01. Set only when ``OV_ASK_BUDGET=1`` and the caller named an ask.
    ask: AskScope | None = None
    #: ``light`` | ``escalated`` | "". Set by ``bind_ask``; written to the ledger.
    route_tier: str = ""
    blocks: list[BudgetBlock] = field(default_factory=list)
    #: Writes the row of a paid hop that failed mid-walk. Set by the gateway,
    #: which knows the caller; without it a failed hop's hold is kept, not dropped.
    failed_hop_recorder: Callable[[FailedHop], None] | None = None
    _held_scopes: tuple[str, ...] = ()
    _held_usd: float = 0.0
    _held_tokens: int = 0
    _held: bool = False

    @property
    def max_tokens_cap(self) -> int | None:
        caps = [self.policy.max_tokens_per_request]
        caller = self.policy.caller_caps.get(self.caller_id)
        if caller is not None:
            caps.append(caller.max_tokens_per_request)
        found = [c for c in caps if c is not None]
        return min(found) if found else None

    def check_request_tokens(self, requested: int | None) -> BudgetBlock | None:
        cap = self.max_tokens_cap
        if cap is None or requested is None or requested <= cap:
            return None
        caller = self.policy.caller_caps.get(self.caller_id)
        per_caller = caller is not None and caller.max_tokens_per_request == cap
        return BudgetBlock(
            scope="request",
            limit_name="max_tokens_per_request",
            limit=cap,
            spent=None,
            requested=requested,
            cap_id=self.caller_id if per_caller else "",
        )

    def _applicable(self, key_id: str) -> list[tuple[str, str, str, SpendCap]]:
        found: list[tuple[str, str, str, SpendCap]] = []
        key_cap = self.policy.key_caps.get(key_id) if key_id else None
        if key_cap is not None and key_cap.has_usd_cap:
            found.append((_SCOPE_KEY, key_id, key_id[:8], key_cap))
        caller_cap = self.policy.caller_caps.get(self.caller_id)
        if caller_cap is not None and caller_cap.has_usd_cap:
            found.append((_SCOPE_CALLER, self.caller_id, self.caller_id, caller_cap))
        return found

    def _spent(self, scope: str, ident: str, since: float) -> float:
        if scope == _SCOPE_KEY:
            return self.ledger.spend_usd(vault_key_id=ident, since=since)
        return self.ledger.spend_usd(service_id=ident, since=since)

    def provider_block(self, provider: str, model: str = "") -> BudgetBlock | None:
        """Refuse a provider this caller may not use, before any key or hold.

        Recorded once per provider, so the 402 names it when nothing else serves.
        """
        if self.policy.provider_allowed(provider, self.api_key_id):
            return None
        for block in self.blocks:
            if block.scope == PROVIDER_ACCESS_SCOPE and block.provider == provider:
                return block
        block = BudgetBlock(
            scope=PROVIDER_ACCESS_SCOPE,
            limit_name="caller_not_listed",
            limit=0,
            spent=None,
            requested=None,
            cap_id=self.caller_id,
            provider=provider,
            model=model,
        )
        self.blocks.append(block)
        return block

    @property
    def holding(self) -> bool:
        """True while this guard holds a reservation for a capped paid hop."""
        return self._held

    @property
    def held_usd(self) -> float:
        return self._held_usd

    def admit(
        self,
        *,
        provider: str,
        model: str,
        key_id: str,
        prompt_tokens: int,
        max_output: int,
        completions: int | None = 1,
        images: int = 0,
    ) -> BudgetBlock | None:
        """Reserve this hop's worst-case cost, or say which cap refuses it.

        ``max_output`` is per completion. The reservation covers ``completions``
        of them (``requested_completions``); ``None`` is refused on a capped
        paid hop because the spend could not be bounded.

        ``images`` is the number of image parts in the request. Each adds the
        model's ``image_allowance`` to the prompt, because a character count of
        an image part (about 26 tokens for a URL) is far below what a provider
        bills for it (OpenVault#190).
        """
        self.release()
        denied = self.provider_block(provider, model)
        if denied is not None:
            return denied
        price = self.policy.price_for(provider, model)
        if price.free:
            return None
        prompt_tokens = prompt_tokens + max(0, images) * price.image_allowance
        caps = self._applicable(key_id)
        if not caps:
            # Fail closed. Omitting role used to take the pool walk and serve
            # this hop with no ceiling. A missing cap is not an unlimited cap.
            block = BudgetBlock(
                scope="paid_default",
                limit_name="paid_requires_cap",
                limit=0.0,
                spent=None,
                requested=price.cost(prompt_tokens, max_output),
                provider=provider,
                model=model,
            )
            self.blocks.append(block)
            return block
        if completions is None:
            block = BudgetBlock(
                scope="request",
                limit_name="completions",
                limit=MAX_COMPLETIONS,
                spent=None,
                requested=None,
                provider=provider,
                model=model,
            )
            self.blocks.append(block)
            return block
        estimate = price.cost(prompt_tokens, max_output * completions)
        if estimate is None:
            # Do not reserve $0 for a price the policy does not name.
            block = self._unpriced_block(caps[0], provider=provider, model=model)
            self.blocks.append(block)
            return block
        now = self.clock()
        with _PENDING_LOCK:
            for scope, ident, shown, cap in caps:
                pending = _PENDING.get(f"{scope}:{ident}", 0.0)
                for limit_name, limit, since in (
                    ("daily_usd", cap.daily_usd, day_start(now)),
                    ("monthly_usd", cap.monthly_usd, month_start(now)),
                ):
                    if limit is None:
                        continue
                    spent = round(self._spent(scope, ident, since) + pending, 8)
                    if spent + estimate > limit:
                        block = BudgetBlock(
                            scope=scope,
                            limit_name=limit_name,
                            limit=limit,
                            spent=spent,
                            requested=estimate,
                            cap_id=shown,
                            provider=provider,
                            model=model,
                        )
                        self.blocks.append(block)
                        return block
            ask_block = self._ask_block(estimate, provider=provider, model=model)
            if ask_block is not None:
                self.blocks.append(ask_block)
                return ask_block
            held = tuple(f"{scope}:{ident}" for scope, ident, _shown, _cap in caps)
            if self._ask_key is not None:
                held = (*held, self._ask_key)
            for name in held:
                _PENDING[name] = _PENDING.get(name, 0.0) + float(estimate)
        self._held_scopes = held
        self._held_usd = float(estimate)
        self._held_tokens = prompt_tokens + max_output * completions
        self._held = True
        return None

    @property
    def _ask_key(self) -> str | None:
        """Pending-hold key for this ask, scoped by caller so ids cannot collide."""
        if self.ask is None or self.ask.limit_usd is None:
            return None
        return f"{ASK_SCOPE}:{self.caller_id}:{self.ask.ask_id}"

    def ask_spent_usd(self) -> float:
        """USD this ask has spent so far: ledger rows plus in-flight holds."""
        if self.ask is None:
            return 0.0
        spent = self.ledger.ask_spend_usd(service_id=self.caller_id, ask_id=self.ask.ask_id)
        key = f"{ASK_SCOPE}:{self.caller_id}:{self.ask.ask_id}"
        return round(spent + _PENDING.get(key, 0.0), 8)

    def _ask_block(self, estimate: float, *, provider: str, model: str) -> BudgetBlock | None:
        """Refuse a hop that would push this ask past its budget. Lock held."""
        key = self._ask_key
        if key is None or self.ask is None or self.ask.limit_usd is None:
            return None
        spent = self.ask_spent_usd()
        if spent + estimate <= self.ask.limit_usd:
            return None
        return BudgetBlock(
            scope=ASK_SCOPE,
            limit_name="ask_usd",
            limit=self.ask.limit_usd,
            spent=spent,
            requested=estimate,
            cap_id=self.ask.ask_id,
            provider=provider,
            model=model,
        )

    def _unpriced_block(
        self,
        cap_row: tuple[str, str, str, SpendCap],
        *,
        provider: str,
        model: str,
    ) -> BudgetBlock:
        """The first applicable cap, named, with no reservation behind it."""
        scope, ident, shown, cap = cap_row
        now = self.clock()
        if cap.daily_usd is not None:
            limit_name = "daily_usd"
            limit_value: float = cap.daily_usd
            since = day_start(now)
        else:
            limit_name = "monthly_usd"
            limit_value = float(cap.monthly_usd if cap.monthly_usd is not None else 0.0)
            since = month_start(now)
        with _PENDING_LOCK:
            pending = _PENDING.get(f"{scope}:{ident}", 0.0)
            spent = round(self._spent(scope, ident, since) + pending, 8)
        return BudgetBlock(
            scope=scope,
            limit_name=limit_name,
            limit=limit_value,
            spent=spent,
            requested=None,
            cap_id=shown,
            provider=provider,
            model=model,
        )

    def release(self) -> None:
        """Drop this request's reservation. Call after the ledger row is written."""
        if not self._held:
            return
        with _PENDING_LOCK:
            for name in self._held_scopes:
                left = _PENDING.get(name, 0.0) - self._held_usd
                if left <= 1e-12:
                    _PENDING.pop(name, None)
                else:
                    _PENDING[name] = left
        self._held_scopes = ()
        self._held_usd = 0.0
        self._held_tokens = 0
        self._held = False

    def _keep_hold(self) -> None:
        """Leave the reservation in the pending total for this process lifetime.

        The guard forgets it, so the next ``admit`` cannot drop it: spend that
        has no ledger row stays counted against the caps until a restart.
        """
        self._held_scopes = ()
        self._held_usd = 0.0
        self._held_tokens = 0
        self._held = False

    def charge_failed_hop(
        self,
        *,
        provider: str,
        model: str,
        vault_key_id: str,
        status: int,
        error_type: str,
        usage: dict[str, Any] | None,
    ) -> FailedHop | None:
        """Write the row of a held hop that failed after work may have started.

        Call before the walk goes on: the next ``admit`` drops this hold. The
        row is the measured cost when ``usage`` is the hop's final usage, else
        the held worst case, ``estimated``. Not billing a broken stream is not
        documented, so the count stays on the safe side. Returns None when this
        hop held nothing (free hop). When no row can be written the hold is kept.
        """
        if not self._held:
            return None
        tokens_in, tokens_out = usage_pair(usage)
        uncached, cache_read, cache_write = usage_cache_counts(usage)
        measured = None
        if tokens_in is not None and tokens_out is not None:
            price = self.policy.price_for(provider, model)
            measured = price.cost(
                tokens_in, tokens_out, cache_read=cache_read, cache_write=cache_write
            )
        estimated = measured is None
        hop = FailedHop(
            provider=provider,
            model=model,
            vault_key_id=vault_key_id,
            status=status,
            error_type=error_type,
            est_cost_usd=self._held_usd if measured is None else measured,
            estimated=estimated,
            total_tokens=self._held_tokens if estimated else (tokens_in or 0) + (tokens_out or 0),
            prompt_tokens=0 if estimated else tokens_in or 0,
            completion_tokens=0 if estimated else tokens_out or 0,
            input_tokens_uncached=0 if estimated else uncached,
            cache_read_tokens=0 if estimated else cache_read,
            cache_write_tokens=0 if estimated else cache_write,
        )
        recorder = self.failed_hop_recorder
        try:
            if recorder is None:
                raise LookupError("no failed-hop recorder")
            recorder(hop)
        except Exception as exc:
            log.error(
                "failed_hop_row_not_written_hold_kept",
                provider=provider,
                model=model,
                held_usd=self._held_usd,
                error_type=type(exc).__name__,
            )
            self._keep_hold()
            return hop
        self.release()
        return hop

    def cost_for(
        self,
        provider: str,
        model: str,
        tokens_in: int | None,
        tokens_out: int | None,
        cache_read: int = 0,
        cache_write: int = 0,
    ) -> float | None:
        """What the hop that served cost. 0.0 when nothing served or it is free.

        A paid model with no price does not return 0. ``cost_status_for`` maps
        that case to ``cost_unknown`` so callers do not store null or zero.
        """
        if not provider:
            return 0.0
        price = self.policy.price_for(provider, model)
        if price.free:
            return 0.0
        if tokens_in is not None and tokens_out is not None:
            measured = price.cost(
                tokens_in, tokens_out, cache_read=cache_read, cache_write=cache_write
            )
            if measured is not None:
                return measured
        # No usage frame: bill the worst case that was reserved, never less.
        # An unknown price is not a reservation of 0.
        if price.usd_per_1m_in is None or price.usd_per_1m_out is None:
            return None
        return self._held_usd if self._held else None

    def cost_status_for(self, provider: str, model: str) -> str:
        """``cost_unknown`` when a numeric cost would hide a missing price."""
        if provider:
            price = self.policy.price_for(provider, model)
            if (not price.free) and (price.usd_per_1m_in is None or price.usd_per_1m_out is None):
                return COST_UNKNOWN
            return ""
        if self.blocks and block_is_unpriced(self.blocks[0]):
            return COST_UNKNOWN
        return ""

    def stamps(
        self,
        *,
        provider: str,
        model: str,
        tokens_in: int | None,
        tokens_out: int | None,
        cache_read: int = 0,
        cache_write: int = 0,
    ) -> dict[str, Any]:
        if not provider:
            body = empty_stamps()
            if self.cost_status_for("", "") == COST_UNKNOWN:
                body["est_cost_usd"] = COST_UNKNOWN
            return body
        if self.cost_status_for(provider, model) == COST_UNKNOWN:
            shown: Any = COST_UNKNOWN
        else:
            shown = self.cost_for(
                provider,
                model,
                tokens_in,
                tokens_out,
                cache_read=cache_read,
                cache_write=cache_write,
            )
        return {
            "model": model or None,
            "provider": provider,
            "tokens_in": tokens_in,
            "tokens_out": tokens_out,
            "est_cost_usd": shown,
        }


def usage_pair(usage: object) -> tuple[int | None, int | None]:
    """``(prompt_tokens, completion_tokens)`` from an upstream usage block."""
    if not isinstance(usage, dict):
        return None, None
    prompt = usage.get("prompt_tokens")
    completion = usage.get("completion_tokens")
    if isinstance(prompt, bool) or isinstance(completion, bool):
        return None, None
    if isinstance(prompt, int | float) and isinstance(completion, int | float):
        return int(prompt), int(completion)
    return None, None


def usage_cache_counts(usage: object) -> tuple[int, int, int]:
    """``(uncached, cache_read, cache_write)`` from an OpenAI-shaped usage block.

    Zeros when the hop did not report a split. Counts only, never prompt text.
    """
    if not isinstance(usage, dict):
        return 0, 0, 0

    def _count(name: str) -> int:
        raw = usage.get(name)
        if isinstance(raw, bool) or not isinstance(raw, int | float):
            return 0
        return max(0, int(raw))

    return (
        _count("input_tokens_uncached"),
        _count("cache_read_input_tokens"),
        _count("cache_creation_input_tokens"),
    )


__all__ = [
    "ALL_ROLES",
    "ASK_BUDGET_ENV",
    "ASK_BUDGET_ERROR_TYPE",
    "ASK_BUDGET_FIELD",
    "ASK_BUDGET_HEADER",
    "ASK_GATEWAY_FIELDS",
    "ASK_ID_HEADER",
    "ASK_INVALID_TYPE",
    "BUDGET_ERROR_TYPE",
    "BUDGET_EXCEEDED",
    "COST_UNKNOWN",
    "DEFAULT_POLICY_PATH",
    "ESCALATE_HEADER",
    "ESCALATION_TTL_S",
    "ESCALATION_USED_TYPE",
    "LIGHT_TIERS",
    "MAX_ASK_BUDGET_USD",
    "MAX_COMPLETIONS",
    "OPT_IN_ROLES",
    "PAID_ONLY_PROVIDERS",
    "POLICY_ENV",
    "POLICY_INVALID_TYPE",
    "PROVIDER_ACCESS_SCOPE",
    "PROVIDER_RESTRICTED_TYPE",
    "RETRY_HEAVIER",
    "ROLE_CONFLICT_TYPE",
    "ROUTE_ROLES",
    "TIER_ESCALATED",
    "TIER_LIGHT",
    "UNKNOWN_ROLE_TYPE",
    "AskScope",
    "BudgetBlock",
    "EscalationLedger",
    "FailedHop",
    "ModelPrice",
    "RoleHop",
    "RoutePolicy",
    "RoutePolicyError",
    "SpendCap",
    "SpendGuard",
    "SpendLedger",
    "ask_budget_enabled",
    "ask_invalid_body",
    "ask_limit",
    "bind_ask",
    "block_is_unpriced",
    "downgrade_of",
    "empty_stamps",
    "escalation_used_body",
    "hop_label",
    "load_route_policy",
    "parse_ask_budget",
    "parse_ask_budget_field",
    "parse_ask_id",
    "parse_route_role",
    "policy_invalid_body",
    "release_escalation",
    "requested_completions",
    "reset_escalations",
    "reset_pending",
    "role_conflict_body",
    "unknown_role_body",
    "usage_cache_counts",
    "usage_pair",
]
