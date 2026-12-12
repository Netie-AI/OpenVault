"""Continuous and on-demand API-key health prechecks."""

from __future__ import annotations

import time
from collections.abc import Callable
from dataclasses import dataclass
from typing import cast

import httpx
import structlog

from openmw.openvault.vault.crypto import VaultCryptoError, VaultSealedError
from openmw.openvault.vault.free_keys_onboard import (
    CF_MODELS_405_WARN,
    is_cloudflare_workers_ai_base,
    looks_like_site_password_key,
)
from openmw.openvault.vault.health_store import HealthStore, HistoryStatus
from openmw.openvault.vault.openrouter_probe import (
    delete_openrouter_probe,
    openrouter_probe_facts,
    save_openrouter_probe,
)
from openmw.openvault.vault.store import KeyRecord, KeyVault, PrecheckStatus

log = structlog.get_logger()

DEFAULT_PRECHECK_INTERVAL_S = 60.0
DEFAULT_TIMEOUT_S = 8.0
# Credit limit lives here. GET /models does not report it, and answers without a key.
OPENROUTER_KEY_URL = "https://openrouter.ai/api/v1/key"
_HISTORY_STATUSES = frozenset({"ok", "auth_fail", "rate_limit", "error", "timeout"})
SITE_PASSWORD_NOT_HOP = "site password, not an LLM hop"
LITELLM_PROXY_DOWN = "LiteLLM proxy not running on :4000"


@dataclass(frozen=True)
class PrecheckResult:
    key_id: str
    status: PrecheckStatus
    latency_ms: float | None
    error: str | None
    limit_remaining: float | None = None
    is_free_tier: bool | None = None


def _default_base_url(provider: str, base_url: str) -> str:
    if base_url.strip():
        return base_url.rstrip("/")
    from openmw.openvault.vault.providers import get_provider

    spec = get_provider(provider)
    if spec is not None:
        return spec.base_url.rstrip("/")
    defaults = {
        "openai": "https://api.openai.com/v1",
        "anthropic": "https://api.anthropic.com",
        "google": "https://generativelanguage.googleapis.com/v1beta/openai",
        "mistral": "https://api.mistral.ai/v1",
        "huggingface": "https://huggingface.co",
        "cortex": "http://127.0.0.1:8010",
        "ollama": "http://127.0.0.1:11434/v1",
        "custom": "",
    }
    return defaults.get(provider, "").rstrip("/")


def classify_http_error(status_code: int, _body: str = "") -> PrecheckStatus:
    if status_code in (401, 403):
        return "auth_fail"
    if status_code == 429:
        return "rate_limit"
    if status_code >= 500:
        return "error"
    # 404 on models endpoint still proves auth often works for some providers
    if status_code == 404:
        return "ok"
    if 200 <= status_code < 300:
        return "ok"
    return "error"


async def probe_key(
    record: KeyRecord,
    secret: str,
    *,
    client: httpx.AsyncClient | None = None,
    timeout_s: float = DEFAULT_TIMEOUT_S,
) -> PrecheckResult:
    """Probe a provider key with a lightweight authenticated request."""
    if looks_like_site_password_key(
        label=record.label, provider=record.provider, base_url=record.base_url
    ):
        return PrecheckResult(record.id, "unknown", None, SITE_PASSWORD_NOT_HOP)
    base = _default_base_url(record.provider, record.base_url)
    if not base:
        return PrecheckResult(record.id, "error", None, "missing base_url for custom provider")

    owns_client = client is None
    http = client or httpx.AsyncClient(timeout=timeout_s)
    started = time.perf_counter()
    try:
        if record.provider == "anthropic":
            url = f"{base}/v1/models"
            headers = {
                "x-api-key": secret,
                "anthropic-version": "2023-06-01",
            }
            resp = await http.get(url, headers=headers)
        elif record.provider == "google":
            # Native /v1beta wants x-goog-api-key; OpenAI-compat /v1beta/openai
            # wants Bearer. Prefer the stored/catalog base so both vault shapes work.
            if "/openai" in base:
                resp = await http.get(
                    f"{base}/models",
                    headers={"Authorization": f"Bearer {secret}"},
                )
            else:
                resp = await http.get(
                    f"{base}/models",
                    headers={"x-goog-api-key": secret},
                )
        elif record.provider == "cortex":
            resp = await http.get(f"{base}/health" if not base.endswith("/health") else base)
        elif record.provider == "ollama":
            # Prefer OpenAI-compatible /v1/models; fall back to native /api/tags
            try:
                resp = await http.get(f"{base}/models")
                if resp.status_code >= 500:
                    resp = await http.get("http://127.0.0.1:11434/api/tags")
            except httpx.HTTPError:
                resp = await http.get("http://127.0.0.1:11434/api/tags")
        elif record.provider == "huggingface":
            resp = await http.get(
                f"{base}/api/whoami-v2",
                headers={"Authorization": f"Bearer {secret}"},
            )
        elif record.provider == "openrouter":
            resp = await http.get(
                OPENROUTER_KEY_URL,
                headers={"Authorization": f"Bearer {secret}"},
            )
            latency = (time.perf_counter() - started) * 1000.0
            code = int(resp.status_code)
            if code < 200 or code >= 300:
                # /api/v1/key is not a models list, so a 404 is not proof of
                # auth. Only 401/403 and 429 keep the shared classifier.
                status = classify_http_error(resp.status_code, resp.text[:200])
                if status not in ("auth_fail", "rate_limit"):
                    status = "error"
                return PrecheckResult(record.id, status, latency, f"HTTP {code}")
            try:
                remaining, free_tier = openrouter_probe_facts(resp.json())
            except Exception:
                remaining, free_tier = None, None
            return PrecheckResult(
                record.id,
                "ok",
                latency,
                None,
                limit_remaining=remaining,
                is_free_tier=free_tier,
            )
        else:
            # OpenAI-compatible models list
            resp = await http.get(
                f"{base}/models",
                headers={"Authorization": f"Bearer {secret}"},
            )
        latency = (time.perf_counter() - started) * 1000.0
        # Workers AI GET /models is 405 on a healthy token; /ai/run can still
        # work. That is a probe mismatch, not auth_fail, and must not fail save.
        if is_cloudflare_workers_ai_base(base) and resp.status_code == 405:
            return PrecheckResult(record.id, "ok", latency, CF_MODELS_405_WARN)
        status = classify_http_error(resp.status_code, resp.text[:200])
        err = None if status == "ok" else f"HTTP {resp.status_code}"
        return PrecheckResult(record.id, status, latency, err)
    except httpx.TimeoutException:
        return PrecheckResult(record.id, "timeout", None, "timeout")
    except httpx.HTTPError as exc:
        err = LITELLM_PROXY_DOWN if record.provider == "litellm" else str(exc)
        return PrecheckResult(record.id, "error", None, err)
    finally:
        if owns_client:
            await http.aclose()


def _key_ref(key_id: str) -> str:
    """Short correlator for logs — never the full vault UUID."""
    return key_id[:8] if key_id else ""


async def precheck_one(vault: KeyVault, key_id: str) -> PrecheckResult:
    record = vault.get(key_id)
    if record is None:
        log.info(
            "openvault_precheck",
            key_ref=_key_ref(key_id),
            label=None,
            provider=None,
            role=None,
            status="error",
            latency_ms=None,
            error="key not found",
        )
        return PrecheckResult(key_id, "error", None, "key not found")
    if looks_like_site_password_key(
        label=record.label, provider=record.provider, base_url=record.base_url
    ):
        result = PrecheckResult(key_id, "unknown", None, SITE_PASSWORD_NOT_HOP)
        vault.set_precheck(
            key_id,
            status=result.status,
            latency_ms=None,
            error=result.error,
        )
        log.info(
            "openvault_precheck",
            key_ref=_key_ref(key_id),
            label=record.label,
            provider=record.provider,
            role=record.role,
            status=result.status,
            latency_ms=None,
            error=result.error,
        )
        return result
    if not record.enabled and record.provider == "litellm":
        result = PrecheckResult(key_id, "unknown", None, LITELLM_PROXY_DOWN)
        vault.set_precheck(
            key_id,
            status=result.status,
            latency_ms=None,
            error=result.error,
        )
        log.info(
            "openvault_precheck",
            key_ref=_key_ref(key_id),
            label=record.label,
            provider=record.provider,
            role=record.role,
            status=result.status,
            latency_ms=None,
            error=result.error,
        )
        return result
    try:
        secret = vault.get_secret(key_id)
    except VaultSealedError:
        return PrecheckResult(key_id, "error", None, "vault sealed")
    except VaultCryptoError:
        log.warning("openvault_precheck_decrypt_failed", key_ref=_key_ref(key_id))
        return PrecheckResult(key_id, "error", None, "decrypt failed")
    if secret is None:
        log.info(
            "openvault_precheck",
            key_ref=_key_ref(key_id),
            label=record.label,
            provider=record.provider,
            role=record.role,
            status="error",
            latency_ms=None,
            error="secret missing",
        )
        return PrecheckResult(key_id, "error", None, "secret missing")
    result = await probe_key(record, secret)
    # A models-list or /api/v1/key probe must not revive a key that chat just
    # refused with 401/403. OpenRouter GET /api/v1/key answers 200 while chat
    # is 403, so a 60s precheck used to put dead keys back in rotation.
    # Only a chat 2xx (this walk, or chat_probe) clears auth_fail. Refs #201.
    current = vault.get(key_id)
    if (
        current is not None
        and current.precheck_status == "auth_fail"
        and result.status != "auth_fail"
    ):
        log.info(
            "openvault_precheck_auth_fail_sticky",
            key_ref=_key_ref(key_id),
            label=record.label,
            provider=record.provider,
            role=record.role,
            probed=result.status,
            status="auth_fail",
            latency_ms=result.latency_ms,
            error=current.last_error,
        )
        return PrecheckResult(
            key_id,
            "auth_fail",
            result.latency_ms,
            current.last_error,
            limit_remaining=result.limit_remaining,
            is_free_tier=result.is_free_tier,
        )
    vault.set_precheck(
        key_id,
        status=result.status,
        latency_ms=result.latency_ms,
        error=result.error,
    )
    if record.provider == "openrouter":
        if result.status == "ok":
            save_openrouter_probe(
                vault.db_path,
                key_id=key_id,
                limit_remaining=result.limit_remaining,
                is_free_tier=result.is_free_tier,
            )
        else:
            delete_openrouter_probe(vault.db_path, key_id)
    if result.status in _HISTORY_STATUSES:
        # Transition + 15m heartbeat; see docs/CARD_HEALTH_HISTORY.md H1.
        HealthStore(db_path=vault.db_path).record(
            key_id,
            cast(HistoryStatus, result.status),
            latency_ms=result.latency_ms,
            error=result.error,
        )
    log.info(
        "openvault_precheck",
        key_ref=_key_ref(key_id),
        label=record.label,
        provider=record.provider,
        role=record.role,
        status=result.status,
        latency_ms=result.latency_ms,
        error=result.error,
    )
    return result


async def precheck_all(vault: KeyVault) -> list[PrecheckResult]:
    results: list[PrecheckResult] = []
    for record in vault.list_keys():
        if not record.enabled:
            continue
        results.append(await precheck_one(vault, record.id))
    return results


class PrecheckLoop:
    """Background loop that constantly re-tests enabled keys."""

    def __init__(
        self,
        vault: KeyVault,
        *,
        interval_s: float = DEFAULT_PRECHECK_INTERVAL_S,
        sleeper: Callable[[float], object] | None = None,
    ) -> None:
        self._vault = vault
        self._interval_s = interval_s
        self._stop = False

    def stop(self) -> None:
        self._stop = True

    async def run_forever(self) -> None:
        import asyncio

        while not self._stop:
            try:
                await precheck_all(self._vault)
            except Exception as exc:
                log.warning("openvault_precheck_loop_error", error=str(exc))
            await asyncio.sleep(self._interval_s)
