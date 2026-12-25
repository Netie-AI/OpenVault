"""Classify one upstream attempt into candidate + job dispositions.

Wraps ``check_fallback_error`` into the two-axis policy from
``docs/DESIGN_TIERED_QUEUE_LB.md`` §4. Pure — no I/O.
"""

from __future__ import annotations

import json
import re
from collections.abc import Collection, Mapping
from dataclasses import dataclass
from typing import Literal

from openmw.openvault.route.breaker import TRIP_STATUS_CODES
from openmw.openvault.route.fallback_signals import check_fallback_error

AttemptClass = Literal[
    "success",
    "hard_fail",
    "rate_limit",
    "quota_exhausted",
    "auth_stale",
    "auth_fail",
    "permanent",
    "context_overflow",
    "model_unavailable",
    "gateway_body",
    "output_failed",
    "non_retryable",
]

CandidateAction = Literal["keep", "park", "eject_for_job", "quarantine_key"]

JobAction = Literal["continue_chain", "park_job", "demote", "dead", "done"]

DEFAULT_RATE_LIMIT_PARK_MS: int = 5_000
AUTH_STALE_PARK_MS: int = 60_000
QUOTA_PARK_MS: int = 6 * 60 * 60 * 1_000


def _body_says_model_unavailable(error_text: str | None) -> bool:
    """True when a 400/422 body is a dead model, not a malformed caller request.

    Matched phrases are the ones upstreams use for an unknown, missing, or
    decommissioned model id. A validation error that merely mentions "model"
    ("model field is required") stays non-retryable so the job still dies.
    """
    lower = str(error_text or "").lower()
    if not lower:
        return False
    if "model_not_found" in lower or "model-not-found" in lower or "unknown_model" in lower:
        return True
    if "unknown model" in lower or "model is unknown" in lower:
        return True
    if "model not found" in lower or "model was not found" in lower:
        return True
    if "model" in lower and "does not exist" in lower:
        return True
    if "model" in lower and "decommission" in lower:
        return True
    return "model" in lower and "no longer available" in lower


def _is_model_unavailable(status: int, error_text: str | None) -> bool:
    """404 and 410 always. 400/422 only when the body names a dead model.

    410 Gone is what a retired catalog model answers (NVIDIA
    ``nemotron-3-super-120b-a12b``, OpenVault#230). It is that hop's model, not
    the caller's request, so the walk goes on.
    """
    if status in (404, 410):
        return True
    return status in (400, 422) and _body_says_model_unavailable(error_text)


#: Groq's ``error.code`` when the model, not the request, failed: it produced a
#: tool call or a JSON body that did not validate. The body also carries the
#: model's own text in ``failed_generation``.
_OUTPUT_FAILED_CODES = frozenset({"tool_use_failed", "json_validate_failed"})


def _body_says_output_failed(error_text: str | None) -> bool:
    """True when a 400 body says the model's output failed, not the caller's request.

    Read from the parsed JSON only. ``failed_generation`` is free model text, so
    a phrase table run over it could read "rate limit" or "context length" that
    the model happened to write.
    """
    text = str(error_text or "")
    if "failed_generation" not in text and not any(c in text for c in _OUTPUT_FAILED_CODES):
        return False
    try:
        parsed = json.loads(text)
    except ValueError:
        return False
    err = parsed.get("error") if isinstance(parsed, dict) else None
    if not isinstance(err, dict):
        return False
    return err.get("code") in _OUTPUT_FAILED_CODES or "failed_generation" in err


def _body_names_field(error_text: str | None, fields: Collection[str]) -> bool:
    """True when a 400/422 body names one of ``fields`` as a whole word.

    Upstreams name the offending property in the message ("property 'x' is
    unsupported", "Unrecognized request argument supplied: x") or in
    ``error.param``. Either way the raw name appears in the body text.
    """
    lower = str(error_text or "").lower()
    if not lower:
        return False
    for name in fields:
        if not name:
            continue
        pattern = rf"(?<![a-z0-9_]){re.escape(name.lower())}(?![a-z0-9_])"
        if re.search(pattern, lower):
            return True
    return False


@dataclass(frozen=True)
class AttemptOutcome:
    """What to do with the key (candidate) and with the request (job)."""

    attempt_class: AttemptClass
    candidate: CandidateAction
    job: JobAction
    cooldown_ms: int
    reason: str | None
    counts_as_hard_fail: bool
    trip_provider_breaker: bool
    honor_cooldown: bool = False


def classify_attempt(
    status: int | None,
    error_text: str | None,
    headers: Mapping[str, str] | None = None,
    *,
    gateway_fields: Collection[str] = (),
) -> AttemptOutcome:
    """Map an HTTP (or transport) outcome to candidate + job actions.

    ``gateway_fields`` are the top-level fields OpenVault itself wrote into this
    hop's body (the caller did not send them, or sent another value). A 400/422
    that names one of them refused the gateway's body, not the caller's
    request, so the walk moves on with no change to the key's health.
    """
    if status is not None and 200 <= status < 300:
        return AttemptOutcome(
            attempt_class="success",
            candidate="keep",
            job="done",
            cooldown_ms=0,
            reason=None,
            counts_as_hard_fail=False,
            trip_provider_breaker=False,
        )

    # Transport failures (timeout, DNS, TLS) — no status.
    if status is None:
        return AttemptOutcome(
            attempt_class="hard_fail",
            candidate="keep",
            job="continue_chain",
            cooldown_ms=0,
            reason="transport_error",
            counts_as_hard_fail=True,
            trip_provider_breaker=True,
        )

    # Before the phrase tables: the body quotes the model's own output.
    if status in (400, 422) and _body_says_output_failed(error_text):
        return AttemptOutcome(
            attempt_class="output_failed",
            candidate="eject_for_job",
            job="continue_chain",
            cooldown_ms=0,
            reason="output_failed",
            counts_as_hard_fail=False,
            trip_provider_breaker=False,
        )

    decision = check_fallback_error(status, error_text, headers=headers)

    if decision.permanent or decision.reason == "account_deactivated":
        return AttemptOutcome(
            attempt_class="permanent",
            candidate="quarantine_key",
            job="continue_chain",
            cooldown_ms=0,
            reason=decision.reason,
            counts_as_hard_fail=False,
            trip_provider_breaker=False,
        )

    if decision.credits_exhausted or decision.reason == "credits_exhausted":
        return AttemptOutcome(
            attempt_class="quota_exhausted",
            candidate="park",
            job="continue_chain",
            cooldown_ms=QUOTA_PARK_MS,
            reason=decision.reason,
            counts_as_hard_fail=False,
            trip_provider_breaker=False,
        )

    if decision.reason == "oauth_invalid_token":
        return AttemptOutcome(
            attempt_class="auth_stale",
            candidate="park",
            job="continue_chain",
            cooldown_ms=max(decision.cooldown_ms, AUTH_STALE_PARK_MS),
            reason=decision.reason,
            counts_as_hard_fail=False,
            trip_provider_breaker=False,
        )

    if decision.reason == "context_overflow":
        return AttemptOutcome(
            attempt_class="context_overflow",
            candidate="eject_for_job",
            job="continue_chain",
            cooldown_ms=0,
            reason=decision.reason,
            counts_as_hard_fail=False,
            trip_provider_breaker=False,
        )

    # Dead model: eject this (key, model) for the job and keep walking.
    # Any other 400/422 is the caller's request and still dies below.
    if _is_model_unavailable(status, error_text):
        return AttemptOutcome(
            attempt_class="model_unavailable",
            candidate="eject_for_job",
            job="continue_chain",
            cooldown_ms=0,
            reason="model_unavailable",
            counts_as_hard_fail=False,
            trip_provider_breaker=False,
        )

    if status in (400, 422) and _body_names_field(error_text, gateway_fields):
        return AttemptOutcome(
            attempt_class="gateway_body",
            candidate="eject_for_job",
            job="continue_chain",
            cooldown_ms=0,
            reason="gateway_body_rejected",
            counts_as_hard_fail=False,
            trip_provider_breaker=False,
        )

    if decision.reason in ("rate_limited", "rate_limit_text") or status == 429:
        cooldown = decision.cooldown_ms if decision.cooldown_ms > 0 else DEFAULT_RATE_LIMIT_PARK_MS
        return AttemptOutcome(
            attempt_class="rate_limit",
            candidate="park",
            job="continue_chain",
            cooldown_ms=cooldown,
            reason=decision.reason or "rate_limited",
            counts_as_hard_fail=False,
            trip_provider_breaker=False,
            honor_cooldown=decision.short_rate_limit,
        )

    if decision.reason == "transient" or status in TRIP_STATUS_CODES:
        return AttemptOutcome(
            attempt_class="hard_fail",
            candidate="keep",
            job="continue_chain",
            cooldown_ms=decision.cooldown_ms,
            reason=decision.reason or "transient",
            counts_as_hard_fail=True,
            trip_provider_breaker=True,
        )

    # Generic 401/403: quarantine the key, keep walking the chain.
    if status in (401, 403):
        return AttemptOutcome(
            attempt_class="auth_fail",
            candidate="quarantine_key",
            job="continue_chain",
            cooldown_ms=0,
            reason="auth_fail",
            counts_as_hard_fail=False,
            trip_provider_breaker=False,
        )

    # Bad request shape — kill the job, leave keys alone.
    if status in (400, 404, 422) or decision.reason == "non_retryable":
        return AttemptOutcome(
            attempt_class="non_retryable",
            candidate="keep",
            job="dead",
            cooldown_ms=0,
            reason=decision.reason or "non_retryable",
            counts_as_hard_fail=False,
            trip_provider_breaker=False,
        )

    return AttemptOutcome(
        attempt_class="hard_fail",
        candidate="keep",
        job="continue_chain",
        cooldown_ms=0,
        reason=decision.reason or "unknown",
        counts_as_hard_fail=True,
        trip_provider_breaker=status in TRIP_STATUS_CODES,
    )


__all__ = [
    "AUTH_STALE_PARK_MS",
    "DEFAULT_RATE_LIMIT_PARK_MS",
    "QUOTA_PARK_MS",
    "AttemptClass",
    "AttemptOutcome",
    "CandidateAction",
    "JobAction",
    "classify_attempt",
]
