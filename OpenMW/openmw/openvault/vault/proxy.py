"""OpenAI-compatible chat proxy with OpenVault fallback chain."""

from __future__ import annotations

import asyncio
import hashlib
import json
import math
import sqlite3
import time
import uuid
import weakref
from collections.abc import AsyncIterator, Awaitable, Callable
from dataclasses import dataclass
from typing import Any, Literal

import httpx
import structlog

from openmw.openvault.dev_mode import dev_hop_refusal
from openmw.openvault.route.attempt import AttemptOutcome, classify_attempt
from openmw.openvault.route.breaker import STATE_HALF_OPEN, CircuitBreaker, get_circuit_breaker
from openmw.openvault.vault import anthropic_messages
from openmw.openvault.vault.anthropic_stream import (
    FAILURE_INTERNAL,
    AnthropicStreamBrokenError,
    AnthropicStreamTranslator,
    error_status_for,
)
from openmw.openvault.vault.budget import (
    IMAGE_PART_TYPES,
    BudgetDecision,
    count_image_parts,
    estimate_tokens_for_body,
    prepare_hop_body,
    resolve_requested_budget,
)
from openmw.openvault.vault.chat_probe import mark_chat_refused
from openmw.openvault.vault.crypto import VaultCryptoError, VaultSealedError
from openmw.openvault.vault.egress import (
    EgressGate,
    ReleasingStream,
    open_gate,
    reset_trace_for_retry,
)
from openmw.openvault.vault.fallback import FallbackManager, note_key_used
from openmw.openvault.vault.free_keys_onboard import looks_like_site_password_key
from openmw.openvault.vault.hop_attempts import record_hop_attempt
from openmw.openvault.vault.local_hop import (
    LOCAL_HOP_KEY_ID,
    LOCAL_PLACEHOLDER_SECRET,
    REASON_MODEL_NOT_LOADED,
    REASON_UNREACHABLE,
    attach_served_fields,
    chat_error_is_model_missing,
    inject_served_into_sse_chunk,
    local_only_refusal,
    pop_local_only,
    probe_local,
    walkable_local_base,
)
from openmw.openvault.vault.parks import provider_error_text
from openmw.openvault.vault.precheck import _default_base_url
from openmw.openvault.vault.providers import (
    LOCAL_QWEN_ID,
    catalog_contains_model,
    get_provider,
    models_for,
    resolve_model,
)
from openmw.openvault.vault.quota import iso_utc, key_quota_blocks, quota_retry_after_s
from openmw.openvault.vault.ratelimit import DEFAULT_MAX_OUTPUT_TOKENS
from openmw.openvault.vault.route_policy import (
    ASK_GATEWAY_FIELDS,
    BudgetBlock,
    SpendGuard,
    downgrade_of,
    requested_completions,
    usage_cache_counts,
    usage_pair,
)
from openmw.openvault.vault.store import KeyRecord, KeyVault
from openmw.openvault.vault.usage_store import HopTrace

log = structlog.get_logger()

_SEALED_MESSAGE = "vault is sealed; POST /api/vault/unseal with the passphrase first"


def _sealed_refusal() -> tuple[int, dict[str, Any]]:
    """Typed FreeRoute refusal when decrypt is impossible (never HTTP 500)."""
    return 403, {
        "error": {
            "message": _SEALED_MESSAGE,
            "type": "openvault_vault_sealed",
        }
    }


ANTHROPIC = "anthropic"
ANTHROPIC_UNSUPPORTED = "openvault_anthropic_unsupported"
_ANTHROPIC_STREAM_UNSUPPORTED = "stream is not supported by the Anthropic adapter yet"


def _policy_enables_anthropic(provider: str, role_models: tuple[str, ...] | None) -> bool:
    """True when this step is an explicit route_policy hop for anthropic.

    A pool walk passes ``role_models is None`` and stays on the historical
    skip, even if a vault key for anthropic exists. The key is the other half
    of the gate: ``_vault_candidates`` never builds a hop without one.
    """
    return provider == "anthropic" and role_models is not None


def _compat_skip(
    label: str, provider: str, *, anthropic_enabled: bool = False, base_url: str = ""
) -> str | None:
    """Why this hop cannot go through the OpenAI-compat /v1 spend path.

    Dev mode (``OPENVAULT_DEV_MODE=1``) refuses an Anthropic API hop first,
    policy or not: tests reach Claude Code only through the loopback CLI shim.

    ``anthropic_enabled`` is set only for an explicit policy hop. The adapter
    then serves ``/v1/chat/completions``. Every other anthropic candidate keeps
    the historical skip so a vault key alone does not change the walk. The
    shipped policy names no anthropic hop, and a pool walk (no ``role``), a
    strict pin or a local-only request never carries a role step, so none of
    them can reach it (BANK-03).
    """
    dev_refusal = dev_hop_refusal(provider, base_url)
    if dev_refusal is not None:
        return f"{label}: {dev_refusal}"
    if provider == ANTHROPIC:
        if anthropic_enabled:
            return None
        return f"{label}: anthropic chat not via /v1 proxy yet"
    spec = get_provider(provider)
    if spec is not None and not spec.openai_compatible:
        return f"{label}: {spec.name} is not on the OpenAI-compat /v1 spend path"
    return None


class _HopResponse:
    """Status and body after a non-OpenAI hop, with the same reads as ``httpx.Response``."""

    def __init__(self, status_code: int, body: dict[str, Any], headers: dict[str, str]) -> None:
        self.status_code = status_code
        self.headers = headers
        self._body = body
        self.text = json.dumps(body) if status_code >= 400 else ""

    def json(self) -> dict[str, Any]:
        return self._body


async def _anthropic_hop_response(
    client: httpx.AsyncClient,
    secret: str,
    hop_body: dict[str, Any],
    model: str,
    trace: HopTrace | None = None,
) -> _HopResponse:
    """One Messages call. The key is revealed only inside the adapter header.

    The URL is the adapter's fixed ``api.anthropic.com``: the key is never sent
    to a base_url stored on a record.
    """

    def _key(bound: str = secret) -> str:
        return bound

    status, body = await anthropic_messages.call(
        client, _key, hop_body, default_model=model, trace=trace
    )
    headers: dict[str, str] = {}
    err = body.get("error") if isinstance(body, dict) else None
    if isinstance(err, dict):
        retry = err.get("retry_after_s")
        if isinstance(retry, int):
            headers["retry-after"] = str(retry)
    return _HopResponse(status, body, headers)


def _key_handle(secret: str) -> anthropic_messages.KeyHandle:
    """A zero-argument key handle for the adapter. The key stays in the closure."""

    def _key() -> str:
        return secret

    return _key


async def _anthropic_first_word(
    resp: httpx.Response, translator: AnthropicStreamTranslator
) -> tuple[AsyncIterator[bytes], bytes]:
    """Read the Messages stream until the caller has something to see.

    Returns the upstream byte iterator (to go on reading from) and the frames
    translated so far. Stops at the first text piece or tool call, at the end
    of the answer, or at a failure; the caller of this function judges which.
    Nothing past the first word is read here, so later words reach the caller
    as they arrive. On any exception the upstream body is closed.
    """
    upstream = resp.aiter_bytes()
    pending = bytearray()
    try:
        while not translator.visible and translator.failure is None:
            try:
                chunk = await upstream.__anext__()
            except StopAsyncIteration:
                pending += translator.finish()
                break
            pending += translator.feed(chunk)
    except BaseException:
        await resp.aclose()
        raise
    return upstream, bytes(pending)


#: The total time a plain (not streamed) chat request may take: the default
#: ``timeout_s`` of ``chat_completions``. A streamed Claude hop gets the same
#: total before its first word; httpx's own timeout is per read, so pings alone
#: kept a hop waiting with no end (OpenVault#230).
_PLAIN_CHAT_TIMEOUT_S = 60.0
#: How often, before the first word, the walk checks that the caller is still there.
_CALLER_POLL_S = 0.25
#: ``error_type`` of a Claude stream hop given up on before its first word.
FIRST_WORD_TIMEOUT = "openvault_first_word_timeout"
CALLER_GONE = "openvault_caller_gone"
#: ``error_type`` of a hop row when the walk itself raised with the hop open.
STREAM_GATEWAY_ERROR = "openvault_stream_gateway_error"
#: Not a standard status: the caller closed the connection before an answer.
_CALLER_GONE_STATUS = 499

#: ``await caller_gone()`` is True once the caller has closed the connection.
CallerGone = Callable[[], Awaitable[bool]]


async def _until_caller_gone(caller_gone: CallerGone) -> None:
    """Return once the caller is gone. A check that cannot run never returns."""
    try:
        while not await caller_gone():
            await asyncio.sleep(_CALLER_POLL_S)
    except Exception as exc:
        log.warning("openvault_caller_check_failed", error_type=type(exc).__name__)
        await asyncio.Event().wait()


async def _anthropic_open(
    client: httpx.AsyncClient,
    req: httpx.Request,
    translator: AnthropicStreamTranslator,
    *,
    deadline_s: float,
    caller_gone: CallerGone | None,
) -> tuple[httpx.Response | None, AsyncIterator[bytes] | None, bytes, str]:
    """Send the Messages request and read up to the first word, in ``deadline_s`` total.

    Returns ``(resp, upstream, frames, stop)``. ``stop`` is "" when the read
    ended by itself; an HTTP error status then comes back unread, with no
    ``upstream``. ``stop`` is ``FIRST_WORD_TIMEOUT`` when the time ran out and
    ``CALLER_GONE`` when the caller left first: the read is cancelled, the
    upstream body closed, and ``resp`` is None. Transport errors raise as before.
    """

    async def _read() -> tuple[httpx.Response, AsyncIterator[bytes] | None, bytes]:
        resp = await client.send(req, stream=True)
        if resp.status_code >= 400:
            return resp, None, b""
        upstream, frames = await _anthropic_first_word(resp, translator)
        return resp, upstream, frames

    read = asyncio.ensure_future(_read())
    watch = (
        asyncio.ensure_future(_until_caller_gone(caller_gone)) if caller_gone is not None else None
    )
    waiting: set[asyncio.Future[Any]] = {read} if watch is None else {read, watch}
    try:
        done, _not_done = await asyncio.wait(
            waiting, timeout=deadline_s, return_when=asyncio.FIRST_COMPLETED
        )
    finally:
        if watch is not None:
            watch.cancel()
        if not read.done():
            # Cancelling the read closes the upstream body (``_anthropic_first_word``).
            read.cancel()
            await asyncio.gather(read, return_exceptions=True)
    if read in done:
        resp, upstream, frames = read.result()
        return resp, upstream, frames, ""
    stop = CALLER_GONE if watch is not None and watch in done else FIRST_WORD_TIMEOUT
    return None, None, b"", stop


def _caller_gone_body(errors: list[str]) -> dict[str, Any]:
    """What a walk stopped for a caller gone returns. Nobody reads it; the row does."""
    error = {
        "message": "the caller left before the first word",
        "type": CALLER_GONE,
        "details": errors,
    }
    return {"error": error}


#: Raised before the request left: the service did no work for it.
_NOT_SENT_ERRORS = (httpx.ConnectError, httpx.ConnectTimeout, httpx.PoolTimeout)


def _charge_stream_hop(
    spend: SpendGuard | None,
    cand: ProxyCandidate,
    model: str,
    translator: AnthropicStreamTranslator | None,
    *,
    status: int,
    error_type: str,
) -> None:
    """Bill a Claude stream hop that failed before its first word, on a row of its own.

    The usage the stream reported in full, else the held worst case flagged
    estimated. Runs before the walk goes on, whose next hold drops this one.
    """
    if spend is None:
        return
    hop = spend.charge_failed_hop(
        provider=cand.provider,
        model=model,
        vault_key_id="" if cand.served_local else cand.key_id,
        status=status,
        error_type=error_type,
        usage=translator.final_usage() if translator is not None else None,
    )
    if hop is not None:
        log.info(
            "openvault_stream_hop_charged",
            key_ref=cand.key_id[:8],
            provider=cand.provider,
            model=model,
            status=status,
            error_type=error_type,
            est_cost_usd=hop.est_cost_usd,
            estimated=hop.estimated,
        )


async def _anthropic_frames(
    upstream: AsyncIterator[bytes], translator: AnthropicStreamTranslator, pending: bytes
) -> AsyncIterator[bytes]:
    """The caller's frames: what the first-word read held, then the rest as it comes.

    Raises ``AnthropicStreamBrokenError`` when the upstream fails after frames went
    out, so the proxy ends the stream with its broken-stream frame. Any error
    nobody named here ends it the same way, so the hold is always settled.
    """
    if pending:
        yield pending
    try:
        if not translator.completed and translator.failure is None:
            async for chunk in upstream:
                out = translator.feed(chunk)
                if out:
                    yield out
                if translator.completed or translator.failure is not None:
                    break
            else:
                out = translator.finish()
                if out:
                    yield out
    except (httpx.HTTPError, OSError):
        raise
    except Exception as exc:
        raise AnthropicStreamBrokenError(FAILURE_INTERNAL) from exc
    if not translator.completed:
        raise AnthropicStreamBrokenError(translator.failure or "stream_cut")


def _is_multimodal(body: dict[str, Any]) -> bool:
    """True when any message carries an image part.

    OpenAI-shaped multimodal messages use a list of parts with `type: image_url`
    instead of a plain string. Routing one of those to a text-only model does not
    error - the image is simply ignored and the model answers about nothing, which
    is worse than refusing the hop.
    """
    for msg in body.get("messages") or ():
        content = msg.get("content") if isinstance(msg, dict) else None
        if not isinstance(content, list):
            continue
        for part in content:
            if isinstance(part, dict) and part.get("type") in IMAGE_PART_TYPES:
                return True
    return False


@dataclass(frozen=True)
class ProxyCandidate:
    """One hop the proxy may contact. Local hops have no vault KeyRecord."""

    label: str
    provider: str
    base_url: str
    role: str
    key_id: str
    served_local: bool
    record: KeyRecord | None
    secret: str | None = None


def _local_candidate(base: str) -> ProxyCandidate:
    spec = get_provider(LOCAL_QWEN_ID)
    return ProxyCandidate(
        label=spec.name if spec is not None else "Local Qwen (loopback)",
        provider=LOCAL_QWEN_ID,
        base_url=base,
        role="free",
        key_id=LOCAL_HOP_KEY_ID,
        served_local=True,
        record=None,
        secret=LOCAL_PLACEHOLDER_SECRET,
    )


def _vault_candidates(
    fallback: FallbackManager, body: dict[str, Any], *, tenant: str
) -> list[ProxyCandidate]:
    hops: list[ProxyCandidate] = []
    for record in fallback.ordered_candidates(affinity_key=affinity_key_for(body, tenant=tenant)):
        if looks_like_site_password_key(
            label=record.label, provider=record.provider, base_url=record.base_url
        ):
            continue
        hops.append(
            ProxyCandidate(
                label=record.label,
                provider=record.provider,
                base_url=record.base_url,
                role=record.role,
                key_id=record.id,
                served_local=False,
                record=record,
            )
        )
    return hops


def _all_hops_parked_body(until: float) -> dict[str, Any]:
    return {
        "error": {
            "message": f"all hops parked, retry at {iso_utc(until)}",
            "type": "openvault_all_hops_parked",
        }
    }


def _parked_pool_refusal(
    vault: KeyVault, fallback: FallbackManager
) -> tuple[int, dict[str, Any], int] | None:
    """503 when every pooled hop is inside a park window."""
    pooled = list(vault.pooled_ordered())
    if not pooled or any(not fallback.key_is_parked(record.id) for record in pooled):
        return None
    until = fallback.soonest_key_park_until([record.id for record in pooled])
    if until is None:
        return None
    retry = max(1, math.ceil(until - time.time()))
    return 503, _all_hops_parked_body(until), retry


def _collect_candidates(
    vault: KeyVault,
    fallback: FallbackManager,
    body: dict[str, Any],
    *,
    tenant: str,
    local_only: bool,
) -> tuple[list[ProxyCandidate], tuple[int, dict[str, Any], int | None] | None]:
    """Build the hop list. local_only never returns a cloud hop."""
    base, leftover = walkable_local_base()
    if local_only:
        if base is None:
            status, body_out = local_only_refusal(leftover)
            return [], (status, body_out, None)
        return [_local_candidate(base)], None

    hops: list[ProxyCandidate] = []
    if base is not None and probe_local().ok:
        hops.append(_local_candidate(base))
    hops.extend(_vault_candidates(fallback, body, tenant=tenant))
    if not hops:
        parked = _parked_pool_refusal(vault, fallback)
        if parked is not None:
            return [], parked
        return [], (503, _no_candidates_refusal(vault), None)
    return hops, None


def _secret_for_candidate(vault: KeyVault, cand: ProxyCandidate, errors: list[str]) -> str | None:
    if cand.secret is not None:
        return cand.secret
    if cand.record is None:
        return None
    return _secret_for_hop(vault, cand.record, errors)


def _hop_breaker(cand: ProxyCandidate) -> CircuitBreaker:
    """Per-key breaker. A local hop has no vault key, so it keeps its provider name."""
    name = cand.provider if cand.served_local else cand.key_id
    return get_circuit_breaker(name)


class _ProbeHold:
    """A HALF_OPEN probe slot this walk took, given back at most once.

    Released when the walk leaves the hop. A hop that recorded a verdict has
    moved its breaker off HALF_OPEN, so the release is then a no-op.
    """

    def __init__(self, breaker: CircuitBreaker) -> None:
        self._breaker: CircuitBreaker | None = breaker

    @classmethod
    def taken(cls, breaker: CircuitBreaker) -> _ProbeHold | None:
        """Call right after ``acquire_probe_slot`` succeeded. None when no slot was used."""
        return cls(breaker) if breaker.state == STATE_HALF_OPEN else None

    def release(self) -> None:
        breaker, self._breaker = self._breaker, None
        if breaker is not None:
            breaker.release_probe_slot()


def _release_probe(hold: _ProbeHold | None) -> None:
    if hold is not None:
        hold.release()


def _remember_key_use(cand: ProxyCandidate) -> None:
    """Single-turn spread reads this. Memory only, including on a multi-turn send."""
    if not cand.served_local:
        note_key_used(cand.key_id)


def _apply_candidate_outcome(
    vault: KeyVault,
    fallback: FallbackManager,
    cand: ProxyCandidate,
    outcome: AttemptOutcome,
    error: str,
    *,
    error_text: str = "",
) -> None:
    if cand.served_local:
        breaker = _hop_breaker(cand)
        if outcome.attempt_class == "success":
            breaker.record_success()
            return
        if outcome.counts_as_hard_fail and outcome.trip_provider_breaker:
            status: int | None = None
            if error.startswith("HTTP "):
                try:
                    status = int(error.split()[1])
                except (IndexError, ValueError):
                    status = None
            breaker.record_failure(status=status)
        return
    _apply_outcome(
        vault,
        fallback,
        key_id=cand.key_id,
        outcome=outcome,
        error=error,
        error_text=error_text,
    )


def _stamp_served(
    payload: dict[str, Any] | str,
    cand: ProxyCandidate,
    model: str,
) -> dict[str, Any]:
    body = payload if isinstance(payload, dict) else {"raw": payload}
    return attach_served_fields(
        body, provider=cand.provider, model=model, served_local=cand.served_local
    )


def _with_downgrade(
    trace: HopTrace,
    spend: SpendGuard | None,
    payload: dict[str, Any],
    *,
    provider: str,
    model: str,
) -> dict[str, Any]:
    """Mark a 200 that served only after a budget refusal. No-op otherwise."""
    if spend is None:
        return payload
    fields = downgrade_of(spend.blocks, provider=provider, model=model)
    if not fields:
        return payload
    trace.note_downgrade(
        downgraded_from=str(fields["downgraded_from"]),
        downgraded_to=str(fields["downgraded_to"]),
    )
    return {**payload, **fields}


def _local_fail_reason(status: int | None, body_text: str, model: str) -> str:
    if status is not None and chat_error_is_model_missing(status, body_text, model):
        return REASON_MODEL_NOT_LOADED
    return REASON_UNREACHABLE


_ModelStep = Literal["served", "dead", "next_model", "next_hop"]


def _models_for_hop(provider: str, requested: str | None, *, multimodal: bool) -> tuple[str, ...]:
    """Model ids this hop may send, strongest first.

    A pinned id the provider serves is the only id. ``auto``, or an id this
    provider does not serve, walks the catalog. That is the only in-provider
    fallback: a pinned model must never be swapped for a sibling here.
    """
    pool = models_for(provider, multimodal=multimodal)
    want = (requested or "").strip()
    resolved = resolve_model(provider, want or None, multimodal=multimodal)
    if resolved is None:
        return ()
    if pool and want == resolved and want in pool:
        return (want,)
    if pool:
        return pool
    return (resolved,)


def _log_budget(
    provider: str,
    model: str,
    requested: object,
    decision: BudgetDecision,
) -> None:
    if decision.raised_to is not None:
        log.info(
            "openvault_reasoning_budget_raised",
            provider=provider,
            model=model,
            requested=requested,
            sent=decision.raised_to,
        )
    if decision.clamped_to is not None:
        log.info(
            "openvault_output_budget_clamped",
            provider=provider,
            model=model,
            requested=requested,
            sent=decision.clamped_to,
        )


def _on_model_outcome(
    vault: KeyVault,
    fallback: FallbackManager,
    cand: ProxyCandidate,
    outcome: AttemptOutcome,
    error: str,
    model: str,
    *,
    error_text: str = "",
) -> _ModelStep:
    """Apply one model's health effects and say which way the walk goes.

    A 429 parks ``(key, model)`` only. The caller parks the whole key once
    every model on this hop has returned 429. A dead model is ejected for
    this job. A provider 402 parks the key and leaves this hop so the walk
    can try the next one. The request itself is 402 only when every hop is
    exhausted by a cap. Auth quarantine still applies to the key and leaves
    the hop.
    """
    if outcome.attempt_class == "success":
        _apply_candidate_outcome(vault, fallback, cand, outcome, "")
        return "served"
    if outcome.job == "dead":
        return "dead"
    # Only an HTTP 429 walks the next catalog model. Rate-limit text on any
    # other status still parks the whole key, same as before this change.
    if outcome.attempt_class == "rate_limit" and error.startswith("HTTP 429"):
        if not cand.served_local:
            fallback.record_model_park(
                cand.key_id,
                model,
                outcome.cooldown_ms,
                outcome.reason or "rate_limited",
                error_text=error_text,
                honor_cooldown=outcome.honor_cooldown,
            )
        return "next_model"
    if outcome.attempt_class in ("model_unavailable", "output_failed"):
        # A dead model, or a model whose tool call or JSON failed to validate:
        # another model may answer, and the key's health is unchanged.
        return "next_model"
    _apply_candidate_outcome(vault, fallback, cand, outcome, error, error_text=error_text)
    return "next_hop"


def _park_key_if_every_model_limited(
    fallback: FallbackManager,
    cand: ProxyCandidate,
    models: tuple[str, ...],
    *,
    limited: int,
    already_parked: int,
    cooldown_ms: int,
    reason: str,
    error_text: str = "",
    honor_cooldown: bool = False,
) -> None:
    """Park the key only when every model on this hop came back 429."""
    if cand.served_local or not models or limited <= 0:
        return
    if limited + already_parked != len(models):
        return
    fallback.record_park(
        cand.key_id,
        cooldown_ms,
        reason,
        error_text=error_text,
        honor_cooldown=honor_cooldown,
    )


#: Request flags the walk reads (``pop_local_only``, ``pop_strict``) and then drops.
GATEWAY_FLAG_FIELDS: tuple[str, ...] = ("local_only", "strict")

#: Every top-level request field the gateway owns. No upstream chat API defines
#: them, and a strict OpenAI-compatible upstream (Groq, Google, NVIDIA) answers an
#: unknown top-level property with HTTP 400, so none of them may leave the gateway.
#:
#: * ``role``, ``service_id``: the route role and the caller id; both arrive on the
#:   SpendGuard.
#: * ``schema``: a caller's name for its response schema (DMS sends
#:   ``"schema": "GrainReading"`` next to ``response_format``). The real JSON schema
#:   travels in ``response_format`` and is forwarded unchanged.
#: * ``reading``: the DMS grain reading number (dms grain_ai.py). A client-side
#:   label, never a model parameter.
#: * ``local_only``, ``strict``: the walk flags above.
#:
#: Any other undeclared field still goes upstream as sent (``ChatBody`` is
#: ``extra="allow"`` on purpose). Add a field here only when the gateway owns it.
#:
#: ``ask_budget_usd`` (COST-ROUTER-01, #195) is gateway-owned only with
#: ``OV_ASK_BUDGET=1``: ``drop_gateway_fields(..., ask_fields=True)`` strips
#: ``ASK_GATEWAY_FIELDS`` too. Flag off it is not read, so it is not stripped,
#: and the upstream body stays byte-identical to the one before the flag.
GATEWAY_ONLY_FIELDS: tuple[str, ...] = (
    "role",
    "service_id",
    "schema",
    "reading",
    *GATEWAY_FLAG_FIELDS,
)


def drop_gateway_fields(
    body: dict[str, Any], *, keep_flags: bool = False, ask_fields: bool = False
) -> None:
    """Remove gateway-only fields in place before any upstream call.

    ``keep_flags`` leaves ``local_only`` and ``strict`` for the walk to read.
    ``ask_fields`` also drops ``ASK_GATEWAY_FIELDS`` (pass ``ask_budget_enabled()``).
    """
    for name in GATEWAY_ONLY_FIELDS:
        if keep_flags and name in GATEWAY_FLAG_FIELDS:
            continue
        body.pop(name, None)
    if ask_fields:
        for name in ASK_GATEWAY_FIELDS:
            body.pop(name, None)


def _gateway_written_fields(caller: dict[str, Any], hop_body: dict[str, Any]) -> tuple[str, ...]:
    """Top-level fields OpenVault wrote into this hop that the caller did not send as-is.

    ``model`` is left out: an upstream answer about the model is classified as a
    dead model already, and the word is in too many unrelated error bodies.
    """
    return tuple(
        sorted(
            name
            for name, value in hop_body.items()
            if name != "model" and (name not in caller or caller[name] != value)
        )
    )


def _non_retryable(
    trace: HopTrace,
    outcome: AttemptOutcome,
    errors: list[str],
    *,
    local_only: bool,
    local_fail_reason: str,
) -> tuple[int, dict[str, Any]]:
    if local_only:
        trace.error_type = "openvault_local_only_unavailable"
        return local_only_refusal(local_fail_reason)
    trace.error_type = "openvault_non_retryable"
    return 400, {
        "error": {
            "message": "request rejected by upstream (non-retryable)",
            "type": "openvault_non_retryable",
            "reason": outcome.reason,
            "details": errors,
        }
    }


def _no_candidates_refusal(vault: KeyVault) -> dict[str, Any]:
    """Say which kind of empty pool this is.

    "no healthy API keys" is a lie when the vault is holding keys it simply may
    not spend: since #36 the gateway walks pooled keys only, so an operator who
    has uploaded nothing but tenant-custody keys would otherwise be told their
    vault was empty and go looking in the wrong place (R-0011).
    """
    try:
        held = [k for k in vault.enabled_ordered() if k.custody != "pooled"]
    except Exception:  # pragma: no cover - a sealed or unreadable vault
        held = []
    if held:
        return {
            "error": {
                "message": (
                    "no pooled OpenVault key is available to serve this request; "
                    f"{len(held)} enabled key(s) are tenant-custody and are never "
                    "spent by the metered gateway"
                ),
                "type": "openvault_no_pooled_keys",
            }
        }
    return {
        "error": {
            "message": "no healthy API keys in OpenVault fallback pool",
            "type": "openvault_no_keys",
        }
    }


def _secret_for_hop(vault: KeyVault, record: KeyRecord, errors: list[str]) -> str | None:
    """Decrypt one hop secret. None means skip (never raise into a gateway 500)."""
    try:
        return vault.get_secret(record.id)
    except VaultSealedError:
        raise
    except VaultCryptoError:
        log.warning(
            "openvault_hop_decrypt_failed",
            key_ref=record.id[:8],
            provider=record.provider,
        )
        errors.append(f"{record.label}: decrypt failed")
        return None


def affinity_key_for(body: dict[str, Any], *, tenant: str = "") -> str:
    """Stable identifier for this conversation, or "" when there is nothing to pin.

    Upstream prompt caches key on an exact prefix, so keeping a conversation on
    one account is worth real money — cached input runs about a tenth of list
    price.

    The key is the **fixed head** of the conversation: the leading system
    messages plus the first user turn. An earlier version hashed
    ``messages[:-1]``, which grows by two messages every turn — so turn 3 and
    turn 4 produced different keys and the conversation hopped accounts anyway,
    which is the exact thing this is supposed to prevent. The head is the part
    that is byte-identical on every turn, which is also the part the upstream
    cache actually matches on.

    Returns "" for a single-turn request: pinning one-shot traffic would
    concentrate unrelated calls onto one key and trade a cache we would have
    missed for a rate limit we would hit.
    """
    explicit = body.get("prompt_cache_key")
    if isinstance(explicit, str) and explicit.strip():
        # Namespaced by tenant: two callers who both send "default" must not
        # land on the same vault key just because they picked the same string.
        return f"{tenant}\x00{explicit.strip()[:4096]}"

    messages = body.get("messages")
    if not isinstance(messages, list) or len(messages) < 2:
        return ""

    head: list[Any] = []
    for message in messages:
        role = message.get("role") if isinstance(message, dict) else None
        head.append(message)
        if role not in ("system", "developer"):
            # Stop at the first non-system turn: system prompt + first user
            # message is the stable prefix every later turn repeats.
            break

    # json.dumps rather than an f-string join: "user:a\nuser:b" from two
    # messages and a single message whose content is "a\nuser:b" produced
    # byte-identical input before, so different conversations shared a hop.
    payload = json.dumps(head, sort_keys=True, default=str)
    if not _has_content(head):
        return ""
    return hashlib.sha256(f"{tenant}\x00{payload}".encode()).hexdigest()


def _has_content(messages: list[Any]) -> bool:
    """True when any message carries actual content, not just a role label."""
    for message in messages:
        if not isinstance(message, dict):
            return True
        content = message.get("content")
        if isinstance(content, str) and content.strip():
            return True
        if isinstance(content, list) and content:
            return True
        if content not in (None, "", [], {}):
            return True
    return False


def _context_refusal(errors: list[str]) -> tuple[int, dict[str, Any]]:
    """No hop could fit this prompt — say so without spending a single call."""
    return 400, {
        "error": {
            "message": (
                "prompt is longer than the context window of every model OpenVault "
                "could route it to"
            ),
            "type": "openvault_context_length_exceeded",
            "details": errors,
        }
    }


def _apply_outcome(
    vault: KeyVault,
    fallback: FallbackManager,
    *,
    key_id: str,
    outcome: AttemptOutcome,
    error: str,
    error_text: str = "",
) -> None:
    """Mutate hop health. The route breaker is this key, not the provider."""
    if outcome.attempt_class == "success":
        fallback.record_success(key_id)
        get_circuit_breaker(key_id).record_success()
        return

    if outcome.candidate == "park":
        fallback.record_park(
            key_id,
            outcome.cooldown_ms,
            outcome.reason or error,
            error_text=error_text,
            honor_cooldown=outcome.honor_cooldown,
        )
        return

    if outcome.candidate == "quarantine_key":
        vault.set_precheck(key_id, status="auth_fail", latency_ms=None, error=error)
        # Sticky (OpenVault#201): a models-list precheck 200 cannot clear a
        # chat refusal. Only a chat probe 2xx does.
        try:
            mark_chat_refused(vault.db_path, key_id, error_text=error_text or error)
        except sqlite3.Error:
            log.warning("openvault_chat_refusal_not_recorded", key_ref=key_id[:8])
        return

    if outcome.candidate == "eject_for_job":
        # Skip this key for this request only — no health mutation.
        return

    if outcome.counts_as_hard_fail:
        fallback.record_failure(key_id, error)
        if outcome.trip_provider_breaker:
            # Prefer status-aware trip when the error encodes HTTP NNN.
            status: int | None = None
            if error.startswith("HTTP "):
                try:
                    status = int(error.split()[1])
                except (IndexError, ValueError):
                    status = None
            get_circuit_breaker(key_id).record_failure(status=status)


PIN_UNAVAILABLE = "pin_unavailable"
STRICT_PIN_HEADER = "X-OpenVault-Strict"
_STRICT_HEADER_TRUTHY = frozenset({"1", "true", "yes"})
_PIN_PARKED = "parked"
_PIN_QUOTA = "quota_exhausted"
_PIN_CIRCUIT = "circuit_open"
_PIN_NO_HOP = "no_hop"
_PIN_NOT_IN_CATALOG = "not_in_catalog"
_PIN_PARK_REASONS = frozenset({_PIN_PARKED, _PIN_QUOTA})
# Pin-site provider bind. A strict id is served only by its bound provider,
# even when another catalog row lists the same id (together also has
# openai/gpt-oss-120b).
_STRICT_PIN_PROVIDER: dict[str, str] = {
    "openai/gpt-oss-120b": "groq",
    "gemini-3.5-flash": "google",
    "google/gemma-4-31b-it:free": "openrouter",
}


def strict_header_on(value: str | None) -> bool:
    """True when ``X-OpenVault-Strict`` opts this request into a strict pin."""
    return (value or "").strip().lower() in _STRICT_HEADER_TRUTHY


def pop_strict(body: dict[str, Any]) -> bool:
    """Remove ``strict`` so it never reaches upstream. True only for JSON true."""
    if "strict" not in body:
        return False
    value = body.pop("strict")
    return value is True


def _hop_serves(provider: str, model: str, *, multimodal: bool) -> bool:
    return model in models_for(provider, multimodal=multimodal)


def _strict_hop_serves(provider: str, pin: str, *, multimodal: bool) -> bool:
    """Exact catalog id, and the bound provider when the pin names one."""
    bound = _STRICT_PIN_PROVIDER.get(pin)
    if bound is not None and provider != bound:
        return False
    return _hop_serves(provider, pin, multimodal=multimodal)


def _pin_unavailable_body(
    model: str,
    reason: str,
    *,
    provider: str | None = None,
    park_reason: str | None = None,
    retry_after_s: int | None = None,
) -> dict[str, Any]:
    """Nothing served. ``model`` is the pin that failed, not a served id.

    ``provider`` is the pinned provider. ``park_reason`` and ``retry_after_s``
    are set only for a park. No key id and no secret.
    """
    return {
        "error": {
            "message": "pinned model has no healthy hop",
            "type": PIN_UNAVAILABLE,
            "model": model,
            "reason": reason,
            "provider": provider,
            "park_reason": park_reason,
            "retry_after_s": retry_after_s,
        },
        "served_provider": None,
        "served_model": None,
        "served_local": False,
    }


@dataclass
class _PinFail:
    reason: str = _PIN_NO_HOP
    retry_after_s: int | None = None
    park_reason: str | None = None
    provider: str | None = None


@dataclass
class _PinBlock:
    reason: str
    retry_after_s: int | None = None
    park_reason: str | None = None
    provider: str | None = None


def _bound_provider(pin: str) -> str | None:
    return _STRICT_PIN_PROVIDER.get(pin)


def _remember_circuit(pin_fail: _PinFail | None, provider: str | None = None) -> None:
    if pin_fail is None or pin_fail.reason in _PIN_PARK_REASONS:
        return
    pin_fail.reason = _PIN_CIRCUIT
    if provider is not None and pin_fail.provider is None:
        pin_fail.provider = provider


def _remember_pin_failure(pin_fail: _PinFail | None, outcome: AttemptOutcome) -> None:
    if pin_fail is None or outcome.attempt_class == "success":
        return
    if outcome.attempt_class == "quota_exhausted":
        pin_fail.reason = _PIN_QUOTA
        pin_fail.park_reason = outcome.reason or "credits_exhausted"
        return
    if outcome.candidate == "park":
        pin_fail.reason = _PIN_PARKED
        pin_fail.park_reason = outcome.reason or "rate_limited"


def _stamp_pin_wait(
    pin_fail: _PinFail | None,
    fallback: FallbackManager,
    *,
    key_id: str,
    model: str,
    provider: str,
) -> None:
    """Copy the park that was just stored. The wait is the real park, not the raw cooldown."""
    if pin_fail is None or pin_fail.reason not in _PIN_PARK_REASONS:
        return
    pin_fail.provider = provider
    pin_fail.retry_after_s = fallback.park_retry_after_s(key_id, model)


def _finish_pin(trace: HopTrace, pin: str, pin_fail: _PinFail) -> tuple[int, dict[str, Any]]:
    parked = pin_fail.reason in _PIN_PARK_REASONS
    retry = pin_fail.retry_after_s if parked else None
    trace.error_type = PIN_UNAVAILABLE
    trace.retry_after_s = retry
    return 503, _pin_unavailable_body(
        pin,
        pin_fail.reason,
        provider=pin_fail.provider or _bound_provider(pin),
        park_reason=pin_fail.park_reason if parked else None,
        retry_after_s=retry,
    )


def _sooner(
    current: tuple[int | None, str, str] | None,
    retry: int | None,
    park_reason: str,
    provider: str,
) -> tuple[int | None, str, str]:
    """Keep the hop whose wait is shortest. ``retry`` None does not replace one."""
    if current is None:
        return (retry, park_reason, provider)
    if retry is None:
        return current
    old = current[0]
    if old is None or retry < old:
        return (retry, park_reason, provider)
    return current


def _why_pin_blocked(
    vault: KeyVault,
    fallback: FallbackManager,
    pin: str,
    *,
    multimodal: bool,
) -> _PinBlock:
    """Why no healthy hop can serve ``pin``. Retry seconds only for a park."""
    saw_park = False
    saw_quota = False
    saw_circuit = False
    saw_hop = False
    retries: list[int] = []
    park: tuple[int | None, str, str] | None = None
    quota: tuple[int | None, str, str] | None = None
    circuit_provider: str | None = None
    bound = _bound_provider(pin)
    for record in vault.pooled_ordered():
        if record.custody != "pooled" or not record.enabled:
            continue
        if not _strict_hop_serves(record.provider, pin, multimodal=multimodal):
            continue
        if record.precheck_status == "auth_fail":
            continue
        saw_hop = True
        retry = fallback.park_retry_after_s(record.id, pin)
        key_reason = fallback.key_park_reason(record.id)
        if key_reason == "credits_exhausted":
            saw_quota = True
            if retry is not None:
                retries.append(retry)
            quota = _sooner(quota, retry, "credits_exhausted", record.provider)
            continue
        model_parked = fallback.model_is_parked(record.id, pin)
        model_reason = fallback.model_park_reason(record.id, pin) if model_parked else None
        if fallback.key_is_parked(record.id) or model_parked:
            saw_park = True
            if retry is not None:
                retries.append(retry)
            park = _sooner(
                park,
                retry,
                key_reason or model_reason or "rate_limited",
                record.provider,
            )
            continue
        if key_quota_blocks(vault, record):
            saw_quota = True
            quota_retry = quota_retry_after_s(record.provider)
            if quota_retry is not None:
                retries.append(quota_retry)
            quota = _sooner(quota, quota_retry, "quota_exhausted", record.provider)
            continue
        breaker_open = not get_circuit_breaker(record.id).can_execute()
        if fallback.hop_circuit_is_open(record.id) or breaker_open:
            saw_circuit = True
            if circuit_provider is None:
                circuit_provider = record.provider
    if not saw_hop:
        return _PinBlock(_PIN_NO_HOP, provider=bound)
    retry_after = min(retries) if retries else None
    if saw_park and park is not None:
        return _PinBlock(_PIN_PARKED, retry_after, park[1], park[2])
    if saw_quota and quota is not None:
        return _PinBlock(_PIN_QUOTA, retry_after, quota[1], quota[2])
    if saw_circuit:
        return _PinBlock(_PIN_CIRCUIT, provider=circuit_provider or bound)
    return _PinBlock(_PIN_NO_HOP, provider=bound)


def _strict_candidates(
    vault: KeyVault,
    fallback: FallbackManager,
    candidates: list[ProxyCandidate],
    pin: str,
    *,
    multimodal: bool,
) -> tuple[list[ProxyCandidate], tuple[int, dict[str, Any]] | None, int | None]:
    """Hops that serve ``pin`` exactly, or a fast ``pin_unavailable`` refusal."""
    if not catalog_contains_model(pin, multimodal=multimodal):
        return (
            [],
            (
                503,
                _pin_unavailable_body(pin, _PIN_NOT_IN_CATALOG, provider=_bound_provider(pin)),
            ),
            None,
        )
    healthy: list[ProxyCandidate] = []
    for cand in candidates:
        if not _strict_hop_serves(cand.provider, pin, multimodal=multimodal):
            continue
        if not _hop_breaker(cand).can_execute():
            continue
        if not cand.served_local and fallback.model_is_parked(cand.key_id, pin):
            continue
        healthy.append(cand)
    if healthy:
        return healthy, None, None
    block = _why_pin_blocked(vault, fallback, pin, multimodal=multimodal)
    parked = block.reason in _PIN_PARK_REASONS
    retry = block.retry_after_s if parked else None
    body = _pin_unavailable_body(
        pin,
        block.reason,
        provider=block.provider or _bound_provider(pin),
        park_reason=block.park_reason if parked else None,
        retry_after_s=retry,
    )
    return [], (503, body), retry


def _models_to_send(
    provider: str,
    requested: str | None,
    *,
    multimodal: bool,
    strict_pin: str | None,
) -> tuple[str, ...]:
    """Strict sends the pin only. Otherwise the existing per-hop catalog walk."""
    if strict_pin is not None:
        if _strict_hop_serves(provider, strict_pin, multimodal=multimodal):
            return (strict_pin,)
        return ()
    return _models_for_hop(provider, requested, multimodal=multimodal)


#: ``(hop, models)``. ``None`` means the existing per-hop catalog walk.
_PlanStep = tuple[ProxyCandidate, tuple[str, ...] | None]


def _role_walk_notes(candidates: list[ProxyCandidate], spend: SpendGuard | None) -> list[str]:
    """Name why a role's listed hops cannot run at all, so the 502 says so.

    An empty list is the shipped state of the opt-in ``escalate`` role. An
    Anthropic hop with no healthy pooled key would otherwise vanish from the walk
    without a trace, because the plan only visits hops that have a key.
    """
    if spend is None or spend.route_role is None:
        return []
    role = spend.route_role
    hops = spend.policy.hops_for(role)
    if not hops:
        return [f"role {role}: the route policy lists no hops for it (opt-in tier is off)"]
    keyed = {cand.provider for cand in candidates}
    return [
        f"{hop.provider}/{hop.model}: no healthy vault key for provider {hop.provider}"
        for hop in hops
        if hop.provider == ANTHROPIC and hop.provider not in keyed
    ]


def _walk_plan(candidates: list[ProxyCandidate], spend: SpendGuard | None) -> list[_PlanStep]:
    """Role order when the caller sent ``role``; otherwise today's pool order.

    A role walks its configured model list in order. Each entry is tried on
    every healthy hop of that provider, in the pool's own key order, before
    the walk moves down to the next entry.
    """
    if spend is None or spend.route_role is None:
        return [(cand, None) for cand in candidates]
    plan: list[_PlanStep] = []
    for hop in spend.policy.hops_for(spend.route_role):
        for cand in candidates:
            if cand.provider == hop.provider:
                plan.append((cand, (hop.model,)))
    return plan


def _role_models(
    provider: str, role_models: tuple[str, ...], *, multimodal: bool
) -> tuple[str, ...]:
    if not multimodal:
        return role_models
    return tuple(m for m in role_models if _hop_serves(provider, m, multimodal=True))


def _bound_to_reservation(hop_body: dict[str, Any], reserved: int, *, stream: bool) -> None:
    """Make a reserved hop unable to bill more than its hold covers.

    The reservation assumed ``reserved`` output tokens per completion, but a
    caller who named none sent nothing upstream, so the provider was free to
    emit more. Name it. The field is the one ``prepare_hop_body`` writes: the
    ones the caller sent, else ``max_tokens``. A stream also asks for the usage
    frame, so the ledger records what was served instead of the hold. Other
    ``stream_options`` keys survive, and the caller's own dict is not mutated.
    """
    named = [f for f in ("max_tokens", "max_completion_tokens") if f in hop_body]
    for name in named or ["max_tokens"]:
        hop_body[name] = reserved
    if stream:
        options = hop_body.get("stream_options")
        hop_body["stream_options"] = {
            **(options if isinstance(options, dict) else {}),
            "include_usage": True,
        }


def _admit_hop(
    spend: SpendGuard | None,
    cand: ProxyCandidate,
    model: str,
    hop_body: dict[str, Any],
    prompt_tokens: int,
    *,
    stream: bool = False,
) -> BudgetBlock | None:
    if spend is None:
        return None
    sent, _present, _invalid = resolve_requested_budget(hop_body)
    reserved = sent if sent is not None else DEFAULT_MAX_OUTPUT_TOKENS
    blocked = spend.admit(
        provider=cand.provider,
        model=model,
        key_id="" if cand.served_local else cand.key_id,
        prompt_tokens=prompt_tokens,
        max_output=reserved,
        completions=requested_completions(hop_body),
        images=count_image_parts(hop_body),
    )
    # Only a hop that took a hold is bounded. A free hop goes upstream exactly
    # as the caller sent it. A paid hop with no cap is refused in admit and
    # never reaches this send.
    if blocked is None and spend.holding:
        _bound_to_reservation(hop_body, reserved, stream=stream)
    return blocked


def _output_cap_written(
    caller: dict[str, Any],
    before_admit: int | None,
    hop_body: dict[str, Any],
    decision: BudgetDecision,
    provider: str,
) -> dict[str, Any] | None:
    """The output cap OpenVault wrote into this hop, or None (OV-CAP-STAMP-01).

    A reply cut at OpenVault's cap ends ``finish_reason=length`` exactly like
    a model limit. The stamp names the budget so the caller can tell them
    apart. None when the caller sent its own cap, or nothing bounds the hop.
    """
    if resolve_requested_budget(caller)[0] is not None:
        return None
    tokens = resolve_requested_budget(hop_body)[0]
    if tokens is None:
        if provider != ANTHROPIC:
            return None
        # The Messages API needs max_tokens; the translation writes its default.
        return {"tokens": anthropic_messages.DEFAULT_MAX_TOKENS, "source": "default"}
    if before_admit is None:
        source = "default"  # the spend hold's DEFAULT_MAX_OUTPUT_TOKENS
    elif decision.raised_to is not None:
        source = "reasoning_floor"
    else:
        source = "operator"  # OPENVAULT_MAX_OUTPUT_TOKENS or the route policy cap
    return {"tokens": tokens, "source": source}


def _with_output_cap(payload: dict[str, Any], cap: dict[str, Any] | None) -> dict[str, Any]:
    if cap is None:
        return payload
    ov = payload.get("openvault")
    return {**payload, "openvault": {**(ov if isinstance(ov, dict) else {}), "output_cap": cap}}


def _sse_stamp(
    spend: SpendGuard | None,
    provider: str,
    model: str,
    extra: dict[str, Any] | None = None,
    output_cap: dict[str, Any] | None = None,
) -> Callable[[dict[str, Any]], dict[str, Any]] | None:
    """Model and provider on every chunk; tokens and cost on the usage chunk.

    ``extra`` is the downgrade stamp, present on every chunk when this response
    served only after a budget refusal. ``output_cap`` goes on the usage chunk
    when OpenVault wrote the hop's output cap.
    """
    if spend is None:
        if output_cap is None:
            return None
        return lambda obj: (
            _with_output_cap({}, output_cap) if isinstance(obj.get("usage"), dict) else {}
        )
    added = dict(extra or {})

    def stamp(obj: dict[str, Any]) -> dict[str, Any]:
        out: dict[str, Any] = {"model": model, "provider": provider, **added}
        usage = obj.get("usage")
        if isinstance(usage, dict):
            tokens_in, tokens_out = usage_pair(usage)
            _uncached, cache_read, cache_write = usage_cache_counts(usage)
            out.update(
                spend.stamps(
                    provider=provider,
                    model=model,
                    tokens_in=tokens_in,
                    tokens_out=tokens_out,
                    cache_read=cache_read,
                    cache_write=cache_write,
                )
            )
            out = _with_output_cap(out, output_cap)
        return out

    return stamp


def _budget_refusal(
    trace: HopTrace, spend: SpendGuard, errors: list[str]
) -> tuple[int, dict[str, Any]]:
    """Nothing served, and a cap refused at least one hop. Name the first.

    A single refusal does not end the walk. Callers reach this only after
    every hop has been considered.
    """
    trace.error_type = spend.blocks[0].error_type
    body = spend.blocks[0].to_body()
    body["error"]["details"] = errors
    return 402, body


@dataclass
class _Walk:
    candidates: list[ProxyCandidate]
    early: tuple[int, dict[str, Any]] | None
    local_only: bool
    strict_pin: str | None
    pin_fail: _PinFail | None
    #: The vault is sealed, so only the local hop (no decrypt) is on this walk.
    sealed: bool = False


def _note_early(trace: HopTrace, early: tuple[int, dict[str, Any]]) -> None:
    err = early[1].get("error")
    if isinstance(err, dict) and err.get("type"):
        trace.error_type = str(err["type"])


def _sealed_walk(trace: HopTrace, path: str, *, local_only: bool) -> _Walk:
    log.warning("freeroute_refused", reason="vault_sealed", path=path)
    trace.error_type = "openvault_vault_sealed"
    trace.retry_after_s = None
    return _Walk(
        candidates=[],
        early=_sealed_refusal(),
        local_only=local_only,
        strict_pin=None,
        pin_fail=None,
    )


def _open_walk(
    vault: KeyVault,
    fallback: FallbackManager,
    work: dict[str, Any],
    *,
    tenant: str,
    trace: HopTrace,
    path: str,
) -> _Walk:
    """Pop request flags, then either a hop list or an early refusal.

    Strict mode keeps only hops whose catalog contains the requested id.
    A parked, quota-exhausted, or open circuit on that id returns
    ``pin_unavailable`` before any upstream call.
    """
    local_only = pop_local_only(work)
    strict = pop_strict(work)
    # Gateway fields. The role arrives on the SpendGuard; none goes upstream.
    drop_gateway_fields(work)
    # The seal first: a sealed vault must not answer "all hops parked" (a wait
    # that ends in 403) or "no keys" (a hunt for keys instead of an unseal).
    sealed = vault.seal.is_sealed
    candidates, early = _collect_candidates(
        vault, fallback, work, tenant=tenant, local_only=local_only
    )
    if sealed:
        # The local hop uses a placeholder secret and decrypts nothing, so it
        # still serves. Every vault hop needs a decrypt and is dropped.
        candidates = [cand for cand in candidates if cand.served_local]
        if candidates:
            early = None
        elif not (local_only and early is not None):
            # A local_only refusal (local hop not configured) stays as it is:
            # the seal is not why that request cannot be served.
            return _sealed_walk(trace, path, local_only=local_only)
    if early is not None:
        status, body, retry = early
        if retry is not None:
            trace.retry_after_s = retry
        noted = (status, body)
        _note_early(trace, noted)
        return _Walk(
            candidates=[],
            early=noted,
            local_only=local_only,
            strict_pin=None,
            pin_fail=None,
        )
    if not strict:
        return _Walk(
            candidates=candidates,
            early=None,
            local_only=local_only,
            strict_pin=None,
            pin_fail=None,
            sealed=sealed,
        )
    raw_model = work.get("model")
    pin = raw_model.strip() if isinstance(raw_model, str) else ""
    multimodal = _is_multimodal(work)
    narrowed, refusal, retry = _strict_candidates(
        vault, fallback, candidates, pin, multimodal=multimodal
    )
    if refusal is not None:
        if sealed:
            return _sealed_walk(trace, path, local_only=local_only)
        trace.error_type = PIN_UNAVAILABLE
        trace.retry_after_s = retry
        return _Walk(
            candidates=[],
            early=refusal,
            local_only=local_only,
            strict_pin=pin,
            pin_fail=None,
        )
    return _Walk(
        candidates=narrowed,
        early=None,
        local_only=local_only,
        strict_pin=pin,
        pin_fail=_PinFail(),
        sealed=sealed,
    )


def _ledger_attempt(
    vault: KeyVault,
    *,
    request_id: str,
    key_id: str,
    model: str,
    status: str,
    started: float,
    reason: str,
) -> None:
    """One hop_attempts row. ``reason`` is a short code, never a body or a key."""
    latency_ms = max(0, int((time.perf_counter() - started) * 1000.0))
    try:
        record_hop_attempt(
            vault.db_path,
            request_id=request_id,
            key_id=key_id,
            model=model,
            status=status,
            latency_ms=latency_ms,
            reason=reason,
        )
    except Exception:
        log.warning("openvault_hop_attempt_ledger_failed", key_ref=key_id[:8])


#: Error type of a stream whose upstream body broke after the 200 headers went out.
UPSTREAM_STREAM_BROKEN = "openvault_upstream_stream_broken"


def _stream_broken_frame(provider: str, model: str) -> bytes:
    """Terminal SSE event for a body that broke mid-way. No upstream text, no key."""
    body = {
        "error": {
            "message": "upstream stream ended before the response was complete",
            "type": UPSTREAM_STREAM_BROKEN,
            "provider": provider,
            "model": model,
        }
    }
    return f"data: {json.dumps(body)}\n\n".encode()


def _note_stream_broken(
    vault: KeyVault,
    fallback: FallbackManager,
    cand: ProxyCandidate,
    model: str,
    *,
    request_id: str,
    started: float,
    trace: HopTrace,
) -> None:
    """Count a mid-body break against the key, like a transport error before headers."""
    outcome = classify_attempt(None, "stream_broken")
    _ledger_attempt(
        vault,
        request_id=request_id,
        key_id=cand.key_id,
        model=model,
        status="stream_broken",
        started=started,
        reason="upstream_stream_broken",
    )
    _apply_candidate_outcome(vault, fallback, cand, outcome, "stream_broken")
    trace.error_type = UPSTREAM_STREAM_BROKEN
    log.warning(
        "openvault_proxy_stream_broken",
        key_ref=cand.key_id[:8],
        provider=cand.provider,
    )


def _completion_body(resp: httpx.Response | _HopResponse) -> dict[str, Any] | None:
    """The parsed chat completion, or None when a 2xx body is not one.

    Truncated JSON, a proxy page served as 200, or a dict without ``choices``
    cannot be what an OpenAI-compatible client expects, so it is never served.
    """
    try:
        body = resp.json()
    except (ValueError, UnicodeDecodeError):
        return None
    if not isinstance(body, dict) or not isinstance(body.get("choices"), list):
        return None
    return body


def _note_bad_body(
    vault: KeyVault,
    fallback: FallbackManager,
    cand: ProxyCandidate,
    model: str,
    *,
    request_id: str,
    started: float,
) -> None:
    """Count a 2xx with no readable completion as a hard failure on the key."""
    outcome = classify_attempt(None, "bad_upstream_body")
    _ledger_attempt(
        vault,
        request_id=request_id,
        key_id=cand.key_id,
        model=model,
        status="bad_body",
        started=started,
        reason="bad_upstream_body",
    )
    _apply_candidate_outcome(vault, fallback, cand, outcome, "bad_upstream_body")
    log.warning(
        "openvault_proxy_bad_upstream_body",
        key_ref=cand.key_id[:8],
        provider=cand.provider,
    )


def _provider_denied(spend: SpendGuard | None, cand: ProxyCandidate, errors: list[str]) -> bool:
    """True when the route policy closes this hop's provider to this caller.

    Checked first: no breaker probe, no key read, no hold, no upstream call.
    """
    if spend is None:
        return False
    denied = spend.provider_block(cand.provider)
    if denied is None:
        return False
    errors.append(f"{cand.label}: {denied.cap} refuses {cand.provider} for this caller")
    return True


def _note_budget_skip(
    vault: KeyVault,
    *,
    request_id: str,
    cand: ProxyCandidate,
    model: str,
    blocked: BudgetBlock,
    errors: list[str],
) -> None:
    """One hop refused by a cap. Record it and let the walk try the next hop.

    The detail line is the same text the 402 body already carries. The ledger
    row keeps the cap name only, so a later hop can still serve.
    """
    errors.append(f"{cand.label}: {blocked.cap} refuses {model}")
    _ledger_attempt(
        vault,
        request_id=request_id,
        key_id=cand.key_id,
        model=model,
        status="402",
        started=time.perf_counter(),
        reason=blocked.cap,
    )


#: Every role-ladder step ended rate limited: a 429, or the model already parked.
ALL_HOPS_RATE_LIMITED = "openvault_all_hops_rate_limited"
#: A role ladder that had no step to try, or whose steps were all skipped.
ROLE_NO_HOPS = "openvault_role_no_hops"
_ALL_HOPS_PARKED = "openvault_all_hops_parked"


@dataclass
class _LadderTally:
    """How each role-ladder step ended in one pass. Read only for a role walk."""

    steps: int = 0
    sent: int = 0
    limited: int = 0
    retries: list[int] | None = None

    def note_step(
        self,
        fallback: FallbackManager,
        cand: ProxyCandidate,
        models: tuple[str, ...],
        *,
        sent_any: bool,
        limited: int,
        already_parked: int,
        leave_hop: bool,
    ) -> None:
        """Count one step that reached its model loop."""
        if sent_any:
            self.sent += 1
        if leave_hop or not models or limited + already_parked != len(models):
            return
        self.limited += 1
        if self.retries is None:
            self.retries = []
        if cand.served_local:
            return
        for model in models:
            retry = fallback.park_retry_after_s(cand.key_id, model)
            if retry is not None:
                self.retries.append(retry)


def _ladder_providers(spend: SpendGuard) -> list[str]:
    role = spend.route_role
    if role is None:
        return []
    seen: list[str] = []
    for hop in spend.policy.hops_for(role):
        if hop.provider not in seen:
            seen.append(hop.provider)
    return seen


def _ladder_exhausted(
    trace: HopTrace,
    vault: KeyVault,
    fallback: FallbackManager,
    spend: SpendGuard | None,
    tally: _LadderTally,
    errors: list[str],
) -> tuple[int, dict[str, Any]] | None:
    """Say why a role ladder served nothing, when it is not a plain 502.

    * Every step rate limited: 429 with ``Retry-After`` from the soonest park,
      so a caller can back off instead of retrying into the same limits.
    * No step at all: no ladder provider had a usable key. A 503 that names the
      ladder, with the soonest key park as ``Retry-After`` when one is parked.
    * Steps, but none sent (circuit open, no secret, no model): a 503 that says
      no hop was tried.

    None keeps the generic 502: at least one hop was tried and failed for a
    reason other than a rate limit.
    """
    if spend is None or spend.route_role is None:
        return None
    role = spend.route_role
    if tally.steps and tally.limited == tally.steps:
        retry = min(tally.retries) if tally.retries else 1
        trace.error_type = ALL_HOPS_RATE_LIMITED
        trace.retry_after_s = retry
        return 429, {
            "error": {
                "message": f"every hop on role {role} is rate limited; retry in {retry}s",
                "type": ALL_HOPS_RATE_LIMITED,
                "retry_after_s": retry,
                "details": errors,
            }
        }
    if tally.steps and tally.sent:
        return None
    providers = _ladder_providers(spend)
    named = ", ".join(providers) or "none"
    if not tally.steps:
        keyed = [
            r for r in vault.pooled_ordered() if r.provider in providers and r.custody == "pooled"
        ]
        until = fallback.soonest_key_park_until([r.id for r in keyed])
        if until is not None:
            trace.error_type = _ALL_HOPS_PARKED
            trace.retry_after_s = max(1, math.ceil(until - time.time()))
            body = _all_hops_parked_body(until)
            body["error"]["details"] = errors
            return 503, body
        have = {r.provider for r in keyed}
        for provider in providers:
            if provider in have:
                errors.append(f"{provider}: no usable key (quota, auth or circuit)")
            else:
                errors.append(f"{provider}: no pooled key in the vault")
        message = f"no usable key for any provider on role {role} ({named})"
    else:
        message = f"no hop on role {role} ({named}) could be tried"
    trace.error_type = ROLE_NO_HOPS
    return 503, {"error": {"message": message, "type": ROLE_NO_HOPS, "details": errors}}


async def chat_completions(
    vault: KeyVault,
    fallback: FallbackManager,
    body: dict[str, Any],
    *,
    timeout_s: float = _PLAIN_CHAT_TIMEOUT_S,
    trace: HopTrace | None = None,
    tenant: str = "",
    spend: SpendGuard | None = None,
) -> tuple[int, dict[str, Any] | str]:
    """Try each healthy hop until one succeeds.

    With ``OPENVAULT_EGRESS_PACE=1`` a busy upstream key is skipped, not waited
    on. A walk that served nothing because keys were busy waits for a slot up
    to the pace queue deadline, then returns 429 ``openvault_all_hops_busy``
    (OpenVault#201). Flag off, this is one walk, as before.
    """
    trace = trace if trace is not None else HopTrace()
    gate = open_gate(spend.policy if spend is not None else None)
    if gate is None:
        return await _chat_completions_pass(
            vault, fallback, body, timeout_s=timeout_s, trace=trace, tenant=tenant, spend=spend
        )
    while True:
        gate.begin_pass()
        try:
            status, payload = await _chat_completions_pass(
                vault,
                fallback,
                body,
                timeout_s=timeout_s,
                trace=trace,
                tenant=tenant,
                spend=spend,
                gate=gate,
            )
        finally:
            gate.release_held()
        if not gate.should_wait(trace, status):
            return status, payload
        if not await gate.wait():
            return gate.refusal(trace, _error_details(payload))
        reset_trace_for_retry(trace)


def _error_details(payload: object) -> list[str]:
    err = payload.get("error") if isinstance(payload, dict) else None
    details = err.get("details") if isinstance(err, dict) else None
    return [str(d) for d in details] if isinstance(details, list) else []


async def _chat_completions_pass(
    vault: KeyVault,
    fallback: FallbackManager,
    body: dict[str, Any],
    *,
    timeout_s: float = _PLAIN_CHAT_TIMEOUT_S,
    trace: HopTrace | None = None,
    tenant: str = "",
    spend: SpendGuard | None = None,
    gate: EgressGate | None = None,
) -> tuple[int, dict[str, Any] | str]:
    """One walk over the hops. ``gate`` is None when egress pacing is off.

    Returns ``(status_code, payload)``. Pass ``trace`` to learn which hop
    actually served — the usage ledger cannot attribute spend without it, and
    the return tuple is unpacked by four test modules that do not want it.

    ``spend`` carries the route role and the hard caps. Without it the walk
    is exactly the pre-policy pool walk.
    """
    trace = trace if trace is not None else HopTrace()
    request_id = uuid.uuid4().hex
    work = dict(body)
    walk = _open_walk(vault, fallback, work, tenant=tenant, trace=trace, path="chat_completions")
    if walk.early is not None:
        return walk.early
    local_only = walk.local_only
    candidates = walk.candidates
    strict_pin = walk.strict_pin
    pin_fail = walk.pin_fail

    errors: list[str] = []
    prompt_estimate = estimate_tokens_for_body(work)
    context_blocked = 0
    considered = 0
    anthropic_skips: list[tuple[int, dict[str, Any]]] = []
    local_fail_reason = REASON_UNREACHABLE
    tally = _LadderTally()
    errors.extend(_role_walk_notes(candidates, spend))
    async with httpx.AsyncClient(timeout=timeout_s) as client:
        probe: _ProbeHold | None = None
        try:
            for cand, role_models in _walk_plan(candidates, spend):
                # The previous hop is done; an unjudged probe slot goes back now.
                _release_probe(probe)
                probe = None
                if gate is not None:
                    # The previous hop is done; its key slot goes back now.
                    gate.release_held()
                considered += 1
                if _provider_denied(spend, cand, errors):
                    continue
                if (
                    gate is not None
                    and not cand.served_local
                    and gate.enter_hop(cand.provider, cand.key_id) is None
                ):
                    # A full or held key is skipped, not waited on (OpenVault#201).
                    # Before the breaker, so a busy skip never spends a probe slot.
                    errors.append(f"{cand.label}: key busy")
                    continue
                breaker = _hop_breaker(cand)
                if not breaker.acquire_probe_slot():
                    errors.append(f"{cand.label}: key circuit open")
                    _remember_circuit(pin_fail, cand.provider)
                    continue
                probe = _ProbeHold.taken(breaker)

                try:
                    secret = _secret_for_candidate(vault, cand, errors)
                except VaultSealedError:
                    trace.error_type = "openvault_vault_sealed"
                    return _sealed_refusal()
                if secret is None:
                    continue
                base = (
                    cand.base_url.rstrip("/")
                    if cand.served_local
                    else _default_base_url(cand.provider, cand.base_url)
                )
                if not base:
                    if not cand.served_local:
                        fallback.record_failure(cand.key_id, "missing base_url")
                    errors.append(f"{cand.label}: missing base_url")
                    continue

                url = f"{base}/chat/completions"
                headers = {"Authorization": f"Bearer {secret}", "Content-Type": "application/json"}
                anthropic_enabled = _policy_enables_anthropic(cand.provider, role_models)
                skip = _compat_skip(
                    cand.label, cand.provider, anthropic_enabled=anthropic_enabled, base_url=base
                )
                if skip is not None:
                    errors.append(skip)
                    continue

                # Translate the model per hop. Forwarding the caller's value verbatim sent
                # "auto" upstream as a model name, and every provider answered 404.
                wants_images = _is_multimodal(work)
                raw_model = work.get("model")
                requested = raw_model if isinstance(raw_model, str) else None
                models = (
                    _role_models(cand.provider, role_models, multimodal=wants_images)
                    if role_models is not None
                    else _models_to_send(
                        cand.provider,
                        requested,
                        multimodal=wants_images,
                        strict_pin=strict_pin,
                    )
                )
                if not models:
                    why = "no vision model" if wants_images else "no catalogued model"
                    errors.append(f"{cand.label}: {why} for provider {cand.provider}")
                    continue
                if cand.provider == ANTHROPIC:
                    # A shape the adapter cannot map (forced tool_choice, n > 1) skips
                    # this hop before any hold, key use or upstream call, and the walk
                    # goes on (OpenVault#230). Images were skipped above (no vision
                    # model) and stream takes prepare_chat_stream, which also skips.
                    refused = anthropic_messages.refusal_for(work)
                    if refused is not None:
                        reason = refused[1]["error"]["message"]
                        errors.append(f"{cand.label}: unsupported ({reason})")
                        anthropic_skips.append(refused)
                        continue

                limited = 0
                already_parked = 0
                limit_cooldown = 0
                limit_reason = "rate_limited"
                limit_error = ""
                limit_honor = False
                sent_any = False
                context_skips = 0
                other_skips = 0
                leave_hop = False
                for model in models:
                    if not cand.served_local and fallback.model_is_parked(cand.key_id, model):
                        already_parked += 1
                        errors.append(f"{cand.label}: {model} parked")
                        continue
                    decision = prepare_hop_body(
                        work,
                        provider=cand.provider,
                        model=model,
                        prompt_tokens=prompt_estimate,
                        request_cap=spend.max_tokens_cap if spend is not None else None,
                    )
                    if decision.body is None:
                        # Not a hop failure. This model cannot hold the prompt, so
                        # it must not count against the key's health.
                        if decision.context_exceeded:
                            context_skips += 1
                        else:
                            other_skips += 1
                        errors.append(f"{cand.label}: {decision.refusal}")
                        continue
                    hop_body = decision.body
                    if (
                        gate is not None
                        and not cand.served_local
                        and not gate.may_send(cand.provider, cand.key_id)
                    ):
                        # Paced or held by a 429 hint. Checked before the spend hold.
                        errors.append(f"{cand.label}: key paced")
                        leave_hop = True
                        break
                    before_admit = resolve_requested_budget(hop_body)[0]
                    blocked = _admit_hop(spend, cand, model, hop_body, prompt_estimate)
                    if blocked is not None:
                        other_skips += 1
                        _note_budget_skip(
                            vault,
                            request_id=request_id,
                            cand=cand,
                            model=model,
                            blocked=blocked,
                            errors=errors,
                        )
                        continue
                    _log_budget(cand.provider, model, work.get("max_tokens"), decision)

                    trace.note_attempt()
                    sent_any = True
                    _remember_key_use(cand)
                    started = time.perf_counter()
                    if gate is not None:
                        # The window counts arrivals: stamp at hand-off, not at admit.
                        gate.sending(cand.key_id)
                    try:
                        if cand.provider == ANTHROPIC:
                            resp = await _anthropic_hop_response(
                                client, secret, hop_body, model, trace=trace
                            )
                        else:
                            resp = await client.post(url, headers=headers, json=hop_body)
                    except httpx.TimeoutException:
                        outcome = classify_attempt(None, "timeout")
                        _ledger_attempt(
                            vault,
                            request_id=request_id,
                            key_id=cand.key_id,
                            model=model,
                            status="timeout",
                            started=started,
                            reason="timeout",
                        )
                        _apply_candidate_outcome(vault, fallback, cand, outcome, "timeout")
                        errors.append(f"{cand.label}: timeout")
                        if cand.served_local:
                            local_fail_reason = REASON_UNREACHABLE
                        leave_hop = True
                        break
                    except (httpx.HTTPError, OSError) as exc:
                        outcome = classify_attempt(None, str(exc))
                        _ledger_attempt(
                            vault,
                            request_id=request_id,
                            key_id=cand.key_id,
                            model=model,
                            status="error",
                            started=started,
                            reason="transport_error",
                        )
                        _apply_candidate_outcome(vault, fallback, cand, outcome, str(exc))
                        errors.append(f"{cand.label}: {exc}")
                        if cand.served_local:
                            local_fail_reason = REASON_UNREACHABLE
                        leave_hop = True
                        break

                    # Upstream body is for classification only. Do not log it or
                    # copy it into errors, the trace, a usage row, or hop_attempts.
                    # A park may keep a scrubbed message of at most 200 characters.
                    status_code = resp.status_code
                    completion: dict[str, Any] | None = None
                    if 200 <= status_code < 300:
                        completion = _completion_body(resp)
                        if completion is None:
                            # A 2xx with no readable completion is a failed hop, not
                            # a served one. The body is never forwarded or logged.
                            _note_bad_body(
                                vault,
                                fallback,
                                cand,
                                model,
                                request_id=request_id,
                                started=started,
                            )
                            errors.append(
                                f"{cand.label}: HTTP {status_code} without a readable completion"
                            )
                            if cand.served_local:
                                local_fail_reason = REASON_UNREACHABLE
                            leave_hop = True
                            break
                    body_text = resp.text if status_code >= 400 else ""
                    outcome = classify_attempt(
                        status_code,
                        body_text if status_code >= 400 else None,
                        headers=dict(resp.headers),
                        gateway_fields=_gateway_written_fields(work, hop_body),
                    )
                    _ledger_attempt(
                        vault,
                        request_id=request_id,
                        key_id=cand.key_id,
                        model=model,
                        status=str(status_code),
                        started=started,
                        reason=outcome.reason or "",
                    )
                    err = f"HTTP {status_code}"
                    if gate is not None and status_code == 429 and not cand.served_local:
                        gate.note_upstream_429(cand.key_id, dict(resp.headers))
                    snippet = provider_error_text(body_text, status=status_code)
                    step = _on_model_outcome(
                        vault, fallback, cand, outcome, err, model, error_text=snippet
                    )
                    _remember_pin_failure(pin_fail, outcome)
                    _stamp_pin_wait(
                        pin_fail,
                        fallback,
                        key_id=cand.key_id,
                        model=model,
                        provider=cand.provider,
                    )
                    if cand.served_local and status_code >= 400:
                        local_fail_reason = _local_fail_reason(status_code, body_text, model)
                    # ``completion`` is set for every 2xx that reaches this point.
                    if step == "served" and completion is not None:
                        log.info(
                            "openvault_proxy_ok",
                            key_ref=cand.key_id[:8],
                            provider=cand.provider,
                            role=cand.role,
                        )
                        trace.note_served(
                            provider=cand.provider,
                            model=model,
                            vault_key_id="" if cand.served_local else cand.key_id,
                            served_local=cand.served_local,
                        )
                        cap = _output_cap_written(
                            work, before_admit, hop_body, decision, cand.provider
                        )
                        trace.note_output_cap(cap)
                        trace.tool_choice_asked = (
                            cand.provider == ANTHROPIC
                            and anthropic_messages.forced_tool_asked(work)
                        )
                        stamped = _with_output_cap(_stamp_served(completion, cand, model), cap)
                        return status_code, _with_downgrade(
                            trace, spend, stamped, provider=cand.provider, model=model
                        )
                    if step == "dead":
                        errors.append(f"{cand.label}: {err} ({outcome.attempt_class})")
                        return _non_retryable(
                            trace,
                            outcome,
                            errors,
                            local_only=local_only,
                            local_fail_reason=local_fail_reason,
                        )
                    errors.append(f"{cand.label}: {err} ({outcome.attempt_class})")
                    if step == "next_model":
                        if outcome.attempt_class == "rate_limit":
                            limited += 1
                            limit_cooldown = outcome.cooldown_ms
                            limit_reason = outcome.reason or "rate_limited"
                            limit_error = snippet
                            limit_honor = outcome.honor_cooldown
                        continue
                    leave_hop = True
                    break

                tally.note_step(
                    fallback,
                    cand,
                    models,
                    sent_any=sent_any,
                    limited=limited,
                    already_parked=already_parked,
                    leave_hop=leave_hop,
                )
                if (
                    not sent_any
                    and context_skips
                    and not other_skips
                    and not already_parked
                    and not limited
                ):
                    context_blocked += 1
                if not leave_hop and role_models is None:
                    # A role step tries one model on this key. Its 429 is a model
                    # park, not proof that every model on the key is limited.
                    _park_key_if_every_model_limited(
                        fallback,
                        cand,
                        models,
                        limited=limited,
                        already_parked=already_parked,
                        cooldown_ms=limit_cooldown,
                        reason=limit_reason,
                        error_text=limit_error,
                        honor_cooldown=limit_honor,
                    )
        finally:
            # A hop left without a verdict must not keep the only probe slot.
            _release_probe(probe)

    if local_only:
        trace.error_type = "openvault_local_only_unavailable"
        return local_only_refusal(local_fail_reason)
    if walk.sealed:
        # Only the local hop could run, and it did not serve. Every other hop
        # needs a decrypt, so the honest answer is the seal.
        trace.error_type = "openvault_vault_sealed"
        return _sealed_refusal()

    if context_blocked and context_blocked == considered:
        # Every candidate was refused for size and nothing was spent. Saying
        # "all hops failed" here would blame the pool for the caller's prompt.
        trace.error_type = "openvault_context_length_exceeded"
        return _context_refusal(errors)

    if anthropic_skips and considered == len(anthropic_skips):
        # Only the anthropic hop could take this request and it cannot map the
        # shape. That is the caller's request, so it stays the typed 400.
        trace.error_type = ANTHROPIC_UNSUPPORTED
        status, refusal = anthropic_skips[0]
        refusal["error"]["details"] = errors
        return status, refusal

    if spend is not None and spend.blocks:
        return _budget_refusal(trace, spend, errors)

    if strict_pin is not None and pin_fail is not None:
        return _finish_pin(trace, strict_pin, pin_fail)

    tally.steps = considered
    exhausted = _ladder_exhausted(trace, vault, fallback, spend, tally, errors)
    if exhausted is not None:
        return exhausted

    trace.error_type = "openvault_fallback_exhausted"
    return 502, {
        "error": {
            "message": "all OpenVault fallback hops failed",
            "type": "openvault_fallback_exhausted",
            "details": errors,
        }
    }


async def prepare_chat_stream(
    vault: KeyVault,
    fallback: FallbackManager,
    body: dict[str, Any],
    *,
    timeout_s: float = 120.0,
    trace: HopTrace | None = None,
    tenant: str = "",
    spend: SpendGuard | None = None,
    caller_gone: CallerGone | None = None,
) -> tuple[int, dict[str, Any] | AsyncIterator[bytes]]:
    """Open a streaming upstream hop before returning bytes to the client.

    On success returns ``(status, async_iterator[bytes])``. On failure returns
    ``(status, error_payload)`` so the gateway can still emit a JSON error
    with the correct HTTP status (streaming cannot change status mid-flight).

    With ``OPENVAULT_EGRESS_PACE=1`` the served key's slot travels with the
    iterator and is freed at stream end, on a client disconnect, on
    ``CancelledError``, or when an unread stream is collected (OpenVault#201).

    ``caller_gone`` is checked while a Claude hop waits for its first word: a
    caller gone stops that call, which is billed, and ends the walk (499).
    """
    trace = trace if trace is not None else HopTrace()
    gate = open_gate(spend.policy if spend is not None else None)
    if gate is None:
        return await _prepare_chat_stream_pass(
            vault,
            fallback,
            body,
            timeout_s=timeout_s,
            trace=trace,
            tenant=tenant,
            spend=spend,
            caller_gone=caller_gone,
        )
    while True:
        gate.begin_pass()
        try:
            status, result = await _prepare_chat_stream_pass(
                vault,
                fallback,
                body,
                timeout_s=timeout_s,
                trace=trace,
                tenant=tenant,
                spend=spend,
                gate=gate,
                caller_gone=caller_gone,
            )
        finally:
            gate.release_held()
        if not isinstance(result, dict) or not gate.should_wait(trace, status):
            return status, result
        if not await gate.wait():
            return gate.refusal(trace, _error_details(result))
        reset_trace_for_retry(trace)


async def _prepare_chat_stream_pass(
    vault: KeyVault,
    fallback: FallbackManager,
    body: dict[str, Any],
    *,
    timeout_s: float = 120.0,
    trace: HopTrace | None = None,
    tenant: str = "",
    spend: SpendGuard | None = None,
    gate: EgressGate | None = None,
    caller_gone: CallerGone | None = None,
) -> tuple[int, dict[str, Any] | AsyncIterator[bytes]]:
    """One streaming walk. ``gate`` is None when egress pacing is off."""
    trace = trace if trace is not None else HopTrace()
    request_id = uuid.uuid4().hex
    work = dict(body)
    walk = _open_walk(vault, fallback, work, tenant=tenant, trace=trace, path="prepare_chat_stream")
    if walk.early is not None:
        return walk.early
    local_only = walk.local_only
    candidates = walk.candidates
    strict_pin = walk.strict_pin
    pin_fail = walk.pin_fail

    payload = dict(work)
    payload["stream"] = True
    errors: list[str] = []
    prompt_estimate = estimate_tokens_for_body(work)
    context_blocked = 0
    considered = 0
    anthropic_stream_skips: list[tuple[int, dict[str, Any]]] = []
    local_fail_reason = REASON_UNREACHABLE
    tally = _LadderTally()
    client = httpx.AsyncClient(timeout=timeout_s)

    async def _close_client() -> None:
        await client.aclose()

    errors.extend(_role_walk_notes(candidates, spend))
    probe: _ProbeHold | None = None
    #: A Claude stream hop sent and not yet billed or handed to the body.
    open_hop: tuple[ProxyCandidate, str, AnthropicStreamTranslator] | None = None
    try:
        for cand, role_models in _walk_plan(candidates, spend):
            # The previous hop is done; an unjudged probe slot goes back now.
            _release_probe(probe)
            probe = None
            if gate is not None:
                gate.release_held()
            considered += 1
            if _provider_denied(spend, cand, errors):
                continue
            if (
                gate is not None
                and not cand.served_local
                and gate.enter_hop(cand.provider, cand.key_id) is None
            ):
                # A full or held key is skipped, not waited on (OpenVault#201).
                # Before the breaker, so a busy skip never spends a probe slot.
                errors.append(f"{cand.label}: key busy")
                continue
            breaker = _hop_breaker(cand)
            if not breaker.acquire_probe_slot():
                errors.append(f"{cand.label}: key circuit open")
                _remember_circuit(pin_fail, cand.provider)
                continue
            probe = _ProbeHold.taken(breaker)

            try:
                secret = _secret_for_candidate(vault, cand, errors)
            except VaultSealedError:
                await _close_client()
                trace.error_type = "openvault_vault_sealed"
                return _sealed_refusal()
            if secret is None:
                continue
            base = (
                cand.base_url.rstrip("/")
                if cand.served_local
                else _default_base_url(cand.provider, cand.base_url)
            )
            if not base:
                if not cand.served_local:
                    fallback.record_failure(cand.key_id, "missing base_url")
                errors.append(f"{cand.label}: missing base_url")
                continue

            anthropic_enabled = _policy_enables_anthropic(cand.provider, role_models)
            skip = _compat_skip(
                cand.label, cand.provider, anthropic_enabled=anthropic_enabled, base_url=base
            )
            if skip is not None:
                errors.append(skip)
                continue

            url = f"{base}/chat/completions"
            headers = {
                "Authorization": f"Bearer {secret}",
                "Content-Type": "application/json",
                "Accept": "text/event-stream",
            }

            # Same per-hop translation as the non-streaming path. Fixing only one of
            # the two left streaming answering 404 while plain chat worked.
            wants_images = _is_multimodal(payload)
            raw_model = payload.get("model")
            requested = raw_model if isinstance(raw_model, str) else None
            models = (
                _role_models(cand.provider, role_models, multimodal=wants_images)
                if role_models is not None
                else _models_to_send(
                    cand.provider,
                    requested,
                    multimodal=wants_images,
                    strict_pin=strict_pin,
                )
            )
            if not models:
                why = "no vision model" if wants_images else "no catalogued model"
                errors.append(f"{cand.label}: {why} for provider {cand.provider}")
                continue
            if cand.provider == ANTHROPIC:
                # Flag off: no SSE translation, today's skip. Flag on: only a shape
                # the adapter cannot map (n > 1, ...) skips. Either way before any
                # hold or key use, and a walk that can only offer this hop is a 400.
                stream_refused = anthropic_messages.stream_refusal_for(payload)
                if stream_refused is not None:
                    reason = stream_refused[1]["error"]["message"]
                    if reason == _ANTHROPIC_STREAM_UNSUPPORTED:
                        errors.append(f"{cand.label}: {_ANTHROPIC_STREAM_UNSUPPORTED}")
                    else:
                        errors.append(f"{cand.label}: unsupported ({reason})")
                    anthropic_stream_skips.append(stream_refused)
                    continue

            limited = 0
            already_parked = 0
            limit_cooldown = 0
            limit_reason = "rate_limited"
            limit_error = ""
            limit_honor = False
            sent_any = False
            context_skips = 0
            other_skips = 0
            leave_hop = False
            for model in models:
                if not cand.served_local and fallback.model_is_parked(cand.key_id, model):
                    already_parked += 1
                    errors.append(f"{cand.label}: {model} parked")
                    continue
                decision = prepare_hop_body(
                    payload,
                    provider=cand.provider,
                    model=model,
                    prompt_tokens=prompt_estimate,
                    request_cap=spend.max_tokens_cap if spend is not None else None,
                )
                if decision.body is None:
                    if decision.context_exceeded:
                        context_skips += 1
                    else:
                        other_skips += 1
                    errors.append(f"{cand.label}: {decision.refusal}")
                    continue
                hop_payload = decision.body
                hop_payload["stream"] = True
                if (
                    gate is not None
                    and not cand.served_local
                    and not gate.may_send(cand.provider, cand.key_id)
                ):
                    # Paced or held by a 429 hint. Checked before the spend hold.
                    errors.append(f"{cand.label}: key paced")
                    leave_hop = True
                    break
                before_admit = resolve_requested_budget(hop_payload)[0]
                blocked = _admit_hop(spend, cand, model, hop_payload, prompt_estimate, stream=True)
                if blocked is not None:
                    other_skips += 1
                    _note_budget_skip(
                        vault,
                        request_id=request_id,
                        cand=cand,
                        model=model,
                        blocked=blocked,
                        errors=errors,
                    )
                    continue
                _log_budget(cand.provider, model, work.get("max_tokens"), decision)

                trace.note_attempt()
                sent_any = True
                _remember_key_use(cand)
                started = time.perf_counter()
                translator: AnthropicStreamTranslator | None = None
                anthropic_upstream: AsyncIterator[bytes] | None = None
                first_frames = b""
                anthropic_stop = ""
                try:
                    if cand.provider == ANTHROPIC:
                        # The adapter's fixed URL: the key never goes to a stored base_url.
                        req = anthropic_messages.stream_request(
                            client,
                            _key_handle(secret),
                            hop_payload,
                            default_model=model,
                            trace=trace,
                        )
                        options = hop_payload.get("stream_options")
                        translator = AnthropicStreamTranslator(
                            model=model,
                            include_usage=isinstance(options, dict)
                            and options.get("include_usage") is True,
                        )
                        if gate is not None:
                            # The window counts arrivals: stamp at hand-off, not at admit.
                            gate.sending(cand.key_id)
                        # From here this hop's money is open: each way out bills it
                        # or hands it to the body. The walk's ``finally`` is the net.
                        open_hop = (cand, model, translator)
                        # Before the first word a failure still walks on, so read up
                        # to it here, within the plain request's total time and only
                        # while the caller is there. The rest streams as it comes.
                        (
                            opened,
                            anthropic_upstream,
                            first_frames,
                            anthropic_stop,
                        ) = await _anthropic_open(
                            client,
                            req,
                            translator,
                            deadline_s=_PLAIN_CHAT_TIMEOUT_S,
                            caller_gone=caller_gone,
                        )
                        if opened is not None:
                            resp = opened
                    else:
                        req = client.build_request("POST", url, headers=headers, json=hop_payload)
                        if gate is not None:
                            # The window counts arrivals: stamp at hand-off, not at admit.
                            gate.sending(cand.key_id)
                        resp = await client.send(req, stream=True)
                except httpx.TimeoutException as exc:
                    if open_hop is not None and not isinstance(exc, _NOT_SENT_ERRORS):
                        _charge_stream_hop(
                            spend, cand, model, translator, status=504, error_type="timeout"
                        )
                    open_hop = None
                    outcome = classify_attempt(None, "timeout")
                    _ledger_attempt(
                        vault,
                        request_id=request_id,
                        key_id=cand.key_id,
                        model=model,
                        status="timeout",
                        started=started,
                        reason="timeout",
                    )
                    _apply_candidate_outcome(vault, fallback, cand, outcome, "timeout")
                    errors.append(f"{cand.label}: timeout")
                    if cand.served_local:
                        local_fail_reason = REASON_UNREACHABLE
                    leave_hop = True
                    break
                except (httpx.HTTPError, OSError) as exc:
                    if open_hop is not None and not isinstance(exc, _NOT_SENT_ERRORS):
                        _charge_stream_hop(
                            spend,
                            cand,
                            model,
                            translator,
                            status=502,
                            error_type=UPSTREAM_STREAM_BROKEN,
                        )
                    open_hop = None
                    outcome = classify_attempt(None, str(exc))
                    _ledger_attempt(
                        vault,
                        request_id=request_id,
                        key_id=cand.key_id,
                        model=model,
                        status="error",
                        started=started,
                        reason="transport_error",
                    )
                    _apply_candidate_outcome(vault, fallback, cand, outcome, str(exc))
                    errors.append(f"{cand.label}: {exc}")
                    if cand.served_local:
                        local_fail_reason = REASON_UNREACHABLE
                    leave_hop = True
                    break

                if anthropic_stop:
                    # No first word in time, or nobody left to read it. The read was
                    # cancelled and the upstream closed; the call may still cost.
                    open_hop = None
                    gone = anthropic_stop == CALLER_GONE
                    _charge_stream_hop(
                        spend,
                        cand,
                        model,
                        translator,
                        status=_CALLER_GONE_STATUS if gone else 504,
                        error_type=anthropic_stop,
                    )
                    _ledger_attempt(
                        vault,
                        request_id=request_id,
                        key_id=cand.key_id,
                        model=model,
                        status="caller_gone" if gone else "timeout",
                        started=started,
                        reason="caller_gone" if gone else "first_word_timeout",
                    )
                    if gone:
                        # Not the key's fault: no verdict on it, and no other hop.
                        trace.error_type = CALLER_GONE
                        await _close_client()
                        return _CALLER_GONE_STATUS, _caller_gone_body(errors)
                    outcome = classify_attempt(None, "timeout")
                    _apply_candidate_outcome(vault, fallback, cand, outcome, "timeout")
                    errors.append(f"{cand.label}: no first word in {_PLAIN_CHAT_TIMEOUT_S:g}s")
                    leave_hop = True
                    break

                fail: tuple[int, str, dict[str, str]] | None = None
                if resp.status_code >= 400:
                    # A plain refusal before any work: nothing to bill.
                    open_hop = None
                    err_bytes = await resp.aread()
                    await resp.aclose()
                    fail = (
                        resp.status_code,
                        err_bytes.decode("utf-8", errors="replace"),
                        dict(resp.headers),
                    )
                    if cand.provider == ANTHROPIC:
                        # Same status mapping as the answer not streamed (529 -> 503).
                        mapped, mapped_body = anthropic_messages.map_error(
                            fail[0], fail[1], resp.headers
                        )
                        fail = (mapped, json.dumps(mapped_body), fail[2])
                elif translator is not None and not translator.visible:
                    # The stream failed before the caller saw a word: a hop failure.
                    await resp.aclose()
                    open_hop = None
                    if translator.error_event:
                        kind = translator.failure or "api_error"
                        mapped, mapped_body = anthropic_messages.map_error(
                            error_status_for(kind),
                            f"anthropic stream error event: {kind}",
                            resp.headers,
                        )
                        fail = (mapped, json.dumps(mapped_body), dict(resp.headers))
                        if translator.started:
                            # Refused after ``message_start``: the work had begun.
                            # Before it, an error event is a plain refusal, free.
                            _charge_stream_hop(
                                spend,
                                cand,
                                model,
                                translator,
                                status=mapped,
                                error_type=UPSTREAM_STREAM_BROKEN,
                            )
                    else:
                        _charge_stream_hop(
                            spend,
                            cand,
                            model,
                            translator,
                            status=502,
                            error_type=UPSTREAM_STREAM_BROKEN,
                        )
                        # Cut or unreadable before any word: like a transport error.
                        outcome = classify_attempt(None, "stream_broken")
                        _ledger_attempt(
                            vault,
                            request_id=request_id,
                            key_id=cand.key_id,
                            model=model,
                            status="stream_broken",
                            started=started,
                            reason="upstream_stream_broken",
                        )
                        _apply_candidate_outcome(vault, fallback, cand, outcome, "stream_broken")
                        errors.append(f"{cand.label}: stream ended before the first word")
                        leave_hop = True
                        break
                if fail is not None:
                    fail_status, body_text, fail_headers = fail
                    # Classification only. The park row keeps a scrubbed message,
                    # never the request or the response body. hop_attempts stores
                    # the status and the short reason code.
                    outcome = classify_attempt(
                        fail_status,
                        body_text,
                        headers=fail_headers,
                        gateway_fields=_gateway_written_fields(payload, hop_payload),
                    )
                    _ledger_attempt(
                        vault,
                        request_id=request_id,
                        key_id=cand.key_id,
                        model=model,
                        status=str(fail_status),
                        started=started,
                        reason=outcome.reason or "",
                    )
                    err = f"HTTP {fail_status}"
                    if gate is not None and fail_status == 429 and not cand.served_local:
                        gate.note_upstream_429(cand.key_id, fail_headers)
                    snippet = provider_error_text(body_text, status=fail_status)
                    step = _on_model_outcome(
                        vault, fallback, cand, outcome, err, model, error_text=snippet
                    )
                    _remember_pin_failure(pin_fail, outcome)
                    _stamp_pin_wait(
                        pin_fail,
                        fallback,
                        key_id=cand.key_id,
                        model=model,
                        provider=cand.provider,
                    )
                    if cand.served_local:
                        local_fail_reason = _local_fail_reason(resp.status_code, body_text, model)
                    if step == "dead":
                        errors.append(f"{cand.label}: {err} ({outcome.attempt_class})")
                        await _close_client()
                        return _non_retryable(
                            trace,
                            outcome,
                            errors,
                            local_only=local_only,
                            local_fail_reason=local_fail_reason,
                        )
                    errors.append(f"{cand.label}: {err} ({outcome.attempt_class})")
                    if step == "next_model":
                        if outcome.attempt_class == "rate_limit":
                            limited += 1
                            limit_cooldown = outcome.cooldown_ms
                            limit_reason = outcome.reason or "rate_limited"
                            limit_error = snippet
                            limit_honor = outcome.honor_cooldown
                        continue
                    leave_hop = True
                    break

                outcome = classify_attempt(resp.status_code, "", headers=dict(resp.headers))
                _ledger_attempt(
                    vault,
                    request_id=request_id,
                    key_id=cand.key_id,
                    model=model,
                    status=str(resp.status_code),
                    started=started,
                    reason=outcome.reason or "",
                )
                # The hop's health verdict waits for the end of the body. A
                # success at header time reset the breaker's count, so a key
                # whose streams always broke mid-body was never routed around.
                log.info(
                    "openvault_proxy_stream_ok",
                    key_ref=cand.key_id[:8],
                    provider=cand.provider,
                    role=cand.role,
                )
                trace.note_served(
                    provider=cand.provider,
                    model=model,
                    vault_key_id="" if cand.served_local else cand.key_id,
                    served_local=cand.served_local,
                )
                served_provider = cand.provider
                served_model = model
                served_local = cand.served_local
                downgrade = _with_downgrade(
                    trace, spend, {}, provider=served_provider, model=served_model
                )

                cap = _output_cap_written(
                    payload, before_admit, hop_payload, decision, served_provider
                )
                trace.note_output_cap(cap)
                trace.tool_choice_asked = (
                    served_provider == ANTHROPIC and anthropic_messages.forced_tool_asked(payload)
                )
                stamp = _sse_stamp(spend, served_provider, served_model, downgrade, cap)
                source: AsyncIterator[bytes] | None = None
                if translator is not None and anthropic_upstream is not None:
                    source = _anthropic_frames(anthropic_upstream, translator, first_frames)
                # Served: the gateway's row for this request bills the hold now.
                open_hop = None

                async def _byte_iter(
                    response: httpx.Response = resp,
                    inj_provider: str = served_provider,
                    inj_model: str = served_model,
                    inj_local: bool = served_local,
                    inj_stamp: Callable[[dict[str, Any]], dict[str, Any]] | None = stamp,
                    hop: ProxyCandidate = cand,
                    ok: AttemptOutcome = outcome,
                    hop_started: float = started,
                    hold: _ProbeHold | None = probe,
                    frames: AsyncIterator[bytes] | None = source,
                ) -> AsyncIterator[bytes]:
                    # The probe slot travels with the body: its verdict comes at
                    # the end, and a client gone mid-body gives the slot back.
                    # ``frames`` is the Anthropic translation; every other hop is
                    # already OpenAI SSE and streams as sent.
                    try:
                        try:
                            upstream = frames if frames is not None else response.aiter_bytes()
                            async for chunk in upstream:
                                if chunk:
                                    yield inject_served_into_sse_chunk(
                                        chunk,
                                        provider=inj_provider,
                                        model=inj_model,
                                        served_local=inj_local,
                                        stamp=inj_stamp,
                                    )
                        except (httpx.HTTPError, OSError, AnthropicStreamBrokenError):
                            _note_stream_broken(
                                vault,
                                fallback,
                                hop,
                                inj_model,
                                request_id=request_id,
                                started=hop_started,
                                trace=trace,
                            )
                            yield _stream_broken_frame(inj_provider, inj_model)
                            return
                        _apply_candidate_outcome(vault, fallback, hop, ok, "")
                    finally:
                        _release_probe(hold)
                        await response.aclose()
                        await _close_client()

                body_iter = _byte_iter()
                if probe is not None:
                    # A body never read has no finally to run; collection frees it.
                    weakref.finalize(body_iter, probe.release)
                    probe = None
                if gate is None:
                    return resp.status_code, body_iter

                async def _close_unread(response: httpx.Response = resp) -> None:
                    await response.aclose()
                    await _close_client()

                return resp.status_code, ReleasingStream(
                    body_iter, gate.hand_off(), on_close=_close_unread
                )

            tally.note_step(
                fallback,
                cand,
                models,
                sent_any=sent_any,
                limited=limited,
                already_parked=already_parked,
                leave_hop=leave_hop,
            )
            if (
                not sent_any
                and context_skips
                and not other_skips
                and not already_parked
                and not limited
            ):
                context_blocked += 1
            if not leave_hop and role_models is None:
                # A role step tries one model on this key. Its 429 is a model
                # park, not proof that every model on the key is limited.
                _park_key_if_every_model_limited(
                    fallback,
                    cand,
                    models,
                    limited=limited,
                    already_parked=already_parked,
                    cooldown_ms=limit_cooldown,
                    reason=limit_reason,
                    error_text=limit_error,
                    honor_cooldown=limit_honor,
                )
    except Exception:
        await _close_client()
        raise
    finally:
        # A hop left without a verdict must not keep the only probe slot.
        _release_probe(probe)
        if open_hop is not None:
            # A way out nobody planned for, with a Claude call open (an error,
            # a cancel): bill it here, before the gateway's row drops the hold.
            _charge_stream_hop(
                spend,
                open_hop[0],
                open_hop[1],
                open_hop[2],
                status=500,
                error_type=STREAM_GATEWAY_ERROR,
            )

    await _close_client()
    if local_only:
        trace.error_type = "openvault_local_only_unavailable"
        return local_only_refusal(local_fail_reason)
    if walk.sealed:
        # Only the local hop could run, and it did not serve. Every other hop
        # needs a decrypt, so the honest answer is the seal.
        trace.error_type = "openvault_vault_sealed"
        return _sealed_refusal()
    if context_blocked and context_blocked == considered:
        trace.error_type = "openvault_context_length_exceeded"
        return _context_refusal(errors)

    if anthropic_stream_skips and considered == len(anthropic_stream_skips):
        trace.error_type = "openvault_anthropic_unsupported"
        status, refusal = anthropic_stream_skips[0]
        refusal["error"]["details"] = errors
        return status, refusal

    if spend is not None and spend.blocks:
        return _budget_refusal(trace, spend, errors)

    if strict_pin is not None and pin_fail is not None:
        return _finish_pin(trace, strict_pin, pin_fail)

    tally.steps = considered
    exhausted = _ladder_exhausted(trace, vault, fallback, spend, tally, errors)
    if exhausted is not None:
        return exhausted

    trace.error_type = "openvault_fallback_exhausted"
    return 502, {
        "error": {
            "message": "all OpenVault fallback hops failed",
            "type": "openvault_fallback_exhausted",
            "details": errors,
        }
    }
