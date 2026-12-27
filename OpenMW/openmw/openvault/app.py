"""FastAPI application for the OpenVault local console."""

from __future__ import annotations

import asyncio
import ipaddress
import os
import threading
import time
from collections.abc import AsyncIterator, Callable, Mapping
from contextlib import asynccontextmanager, suppress
from dataclasses import asdict, dataclass
from typing import Any, Literal

import structlog
from fastapi import FastAPI, HTTPException, Query, Request
from fastapi.concurrency import run_in_threadpool
from fastapi.responses import HTMLResponse, JSONResponse, StreamingResponse
from pydantic import BaseModel, ConfigDict, Field

from openmw.openvault.cloud.firewall import evaluate_action, list_rules
from openmw.openvault.cloud.lan_discover import discover_lan_devices
from openmw.openvault.cloud.multiplayer import (
    create_session,
    get_session,
    join_session,
    list_sessions,
    post_event,
)
from openmw.openvault.cloud.share_store import ShareStore
from openmw.openvault.control.actions import run_control_action
from openmw.openvault.control.capabilities import probe_control_capabilities
from openmw.openvault.health.devices import devices_payload
from openmw.openvault.mesh.cortex_client import CortexClient
from openmw.openvault.mesh.local_mesh import (
    OPENIDE_DEFAULT_URL,
    HandshakeDecidedError,
    SelfPeerError,
    announce_peer,
    build_connect_pack,
    cortex_base_url,
    decide_handshake,
    default_mesh,
    load_mesh,
    mesh_lock,
    openide_invoke,
    refresh_mesh,
    save_mesh,
)
from openmw.openvault.mesh.orchestration import (
    OrchestrationSelection,
    load_selection,
    save_selection,
)
from openmw.openvault.mesh.slots import list_slots
from openmw.openvault.observe.path import bottleneck_payload, observe_path_payload
from openmw.openvault.peers_io import operator_urls
from openmw.openvault.route.access import (
    AccessIntent,
    AccessKind,
    registry_payload,
    resolve_access,
    uptime_payload,
)
from openmw.openvault.ship import github_auth as github_auth_mod
from openmw.openvault.ship.aws_guide import build_aws_render_plan
from openmw.openvault.ship.cicd import detect_cicd
from openmw.openvault.ship.cloud_targets import (
    BillBudget,
    build_ship_blueprint,
    list_targets,
    load_bill_budget,
    save_bill_budget,
)
from openmw.openvault.ship.deploy import (
    build_deploy_plan,
    execute_deploy,
    list_plans,
    load_plan,
    one_press_deploy,
    run_deploy_smoke,
)
from openmw.openvault.ship.detect import detect_project
from openmw.openvault.ship.domain_guide import build_domain_guide
from openmw.openvault.ship.engine import (
    DeployInProgressError,
    ShipRun,
    host_adapter,
    list_deployments,
    load_deployment,
    run_ship_engine,
    start_ship_engine,
)
from openmw.openvault.ship.gate import GateAction, check_gate
from openmw.openvault.ship.github_auth import (
    clear_pat,
    connection_status,
    list_branches,
    list_repos,
    save_pat,
    start_gh_login,
)
from openmw.openvault.ship.inject import (
    HOST_ENV_LABELS,
    TARGET_HOST_LABELS,
    InjectError,
    ShipEnvRef,
    resolve_ship_env,
    scrub_mapping,
    vault_host_env,
)
from openmw.openvault.ship.library import (
    create_upload_session,
    inspect_folder,
    inspect_github_url,
    library_home,
    receive_upload_bytes,
    scan_upload_session,
)
from openmw.openvault.ship.openship import (
    adapter_status,
    build_openship_plan,
    execute_openship_plan,
    list_ship_plans,
    load_ship_plan,
)
from openmw.openvault.ship.playwright_smoke import load_smoke, run_playwright_smoke
from openmw.openvault.vault import webauthn_unlock
from openmw.openvault.vault.accounts import AccountStore, AuthProvider
from openmw.openvault.vault.admin_token import (
    ADMIN_HEADER,
    admin_token_matches,
    ensure_admin_token,
)
from openmw.openvault.vault.airgpt_keyvault import keyvault_snapshot, upsert_env_secret
from openmw.openvault.vault.api_keys import ApiKeyError, ApiKeyStore
from openmw.openvault.vault.app_grants import (
    GrantRefusedError,
    decide_grant,
    list_pending,
    poll_grant,
    public_grant,
    start_grant,
)
from openmw.openvault.vault.auth import AuthRefusedError, resolve_caller
from openmw.openvault.vault.budget import configured_ceiling, resolve_requested_budget
from openmw.openvault.vault.chat_probe import (
    ChatProbeLoop,
    QuarantineProbeLoop,
    chat_probe_interval_s,
    chat_probe_timeout_s,
)
from openmw.openvault.vault.cortex_key import tenant_key_payload
from openmw.openvault.vault.crypto import Seal, VaultCryptoError, VaultSealedError
from openmw.openvault.vault.egress import CallerSlot, release_on_collect
from openmw.openvault.vault.env_ingest import ingest_environment, scan_environment
from openmw.openvault.vault.fallback import FallbackConfig, FallbackManager
from openmw.openvault.vault.free_keys_onboard import catalog_base_url, looks_like_site_password_key
from openmw.openvault.vault.http_guard import (
    HttpGuardMiddleware,
    decide_apikey_verify,
    dev_docs_enabled,
    install_lease_access_filter,
)
from openmw.openvault.vault.local_hop import (
    downgrade_response_headers,
    output_cap_headers,
    served_response_headers,
)
from openmw.openvault.vault.lookup_cache import (
    CachingApiKeyStore,
    RoutePolicyCache,
    lookup_cache_enabled,
)
from openmw.openvault.vault.migrate_passwords import (
    migrate_site_password_keys,
    site_password_candidates,
)
from openmw.openvault.vault.pm_import import ingest_import_dir, ingest_pm_csv
from openmw.openvault.vault.precheck import PrecheckLoop, precheck_all, precheck_one
from openmw.openvault.vault.providers import (
    catalog_coverage_report,
    check_provider_downtime,
    get_provider,
    list_catalog,
)
from openmw.openvault.vault.proxy import (
    STRICT_PIN_HEADER,
    UPSTREAM_STREAM_BROKEN,
    chat_completions,
    drop_gateway_fields,
    prepare_chat_stream,
    strict_header_on,
)
from openmw.openvault.vault.ratelimit import (
    DEFAULT_MAX_OUTPUT_TOKENS,
    DEFAULT_TIER,
    SseUsageCapture,
    TierLimits,
    TokenBudgetLimiter,
    estimate_prompt_tokens,
    usage_total_tokens,
)
from openmw.openvault.vault.redis_store import try_make_redis_store
from openmw.openvault.vault.route_packs import (
    apply_pack,
    evaluate_pack,
    list_packs,
    parse_pack_id,
)
from openmw.openvault.vault.route_policy import (
    ALL_ROLES,
    ASK_BUDGET_FIELD,
    BUDGET_ERROR_TYPE,
    COST_UNKNOWN,
    FailedHop,
    RoutePolicyError,
    SpendGuard,
    ask_budget_enabled,
    ask_invalid_body,
    bind_ask,
    empty_stamps,
    load_route_policy,
    parse_ask_id,
    parse_route_role,
    policy_invalid_body,
    release_escalation,
    role_conflict_body,
    unknown_role_body,
    usage_cache_counts,
    usage_pair,
)
from openmw.openvault.vault.seat_plane import (
    MANAGER_HEADER,
    SeatError,
    billable_for_gate,
    manager_usage,
    maybe_capture_question,
    reset_counters_at_startup,
    seat_block,
    seat_plane_enabled,
)
from openmw.openvault.vault.secrets import (
    IdentityDocType,
    SecretKind,
    SecretStore,
    SecretValidationError,
)
from openmw.openvault.vault.seed import seed_essentials
from openmw.openvault.vault.store import (
    KeyCustody,
    KeyRecord,
    KeyRole,
    KeyVault,
    ProviderKind,
)
from openmw.openvault.vault.system_plane import EntitlementStore
from openmw.openvault.vault.tenant_key_access import (
    ERR_CUSTODY_REQUIRED,
    KeyCrudCaller,
    owner_space_for_service,
    resolve_key_crud_caller,
    service_owns_tenant_key,
)
from openmw.openvault.vault.usage_store import HopTrace, UsageEvent, UsageStore

log = structlog.get_logger()

# Guards on the custody routes. See reveal_secret for the reasoning.
_LOOPBACK_HOSTS = frozenset({"127.0.0.1", "::1", "localhost"})
_REVEAL_INTENT_HEADER = "X-OpenVault-Reveal"
_VAULT_SEALED_DETAIL = "vault is sealed; POST /api/vault/unseal with the passphrase first"
# POST /keys/services only (#52). Loopback stays allowed separately. Extra CIDRs
# come from OPENVAULT_SERVICES_ALLOW so ops can extend without a code change.
# The private Cortex prove peer stays in the default. A public address does not:
# 34.30.222.22 is admitted only when that env lists it.
# OPENVAULT_DEFAULT_SERVICES_ALLOW replaces the default tuple. Unset, it stays
# exactly 10.128.0.3. A malformed CIDR there is rejected (fail closed).
_SERVICES_ALLOW_ENV = "OPENVAULT_SERVICES_ALLOW"
_DEFAULT_SERVICES_ALLOW_ENV = "OPENVAULT_DEFAULT_SERVICES_ALLOW"
_DEFAULT_SERVICES_ALLOW = ("10.128.0.3",)


class ServicesAllowError(ValueError):
    """The default services allowlist env is malformed. Callers deny the peer."""


class SecretAuditError(OSError):
    """The secret-audit file could not be written."""


# Lease mint, redeem, and owner logs must not carry the kid, the ref, or the
# secret. The jsonl row still keeps key_id. Other custody events are unchanged.
_LEASE_LOG_EVENTS = frozenset({"lease_redeem", "lease_redeem_refused"})
_LEASE_LOG_DROP = frozenset(
    {"key_id", "kid", "tenant_key", "ref", "secret", "token", "user_agent", "ts", "event"}
)
_AUDIT_LOG_DROP = frozenset({"ts", "event", "user_agent"})


def _secret_audit_log_fields(entry: dict[str, Any]) -> dict[str, Any]:
    """Fields safe to pass to ``log.info``. The file write uses ``entry`` whole."""
    event = str(entry.get("event", ""))
    drop = _LEASE_LOG_DROP if event in _LEASE_LOG_EVENTS else _AUDIT_LOG_DROP
    return {key: value for key, value in entry.items() if key not in drop}


def _write_secret_audit(entry: dict[str, Any], *, required: bool = False) -> None:
    """Append one line to the secret-access audit log.

    Best-effort unless ``required`` is set. A required write that fails raises
    ``SecretAuditError`` (lease redeem rolls the consume back). Every other
    caller still logs ``secret_audit_write_failed`` and continues. Kept
    separate from control_audit.jsonl so custody access can be reviewed alone.

    Callers pass only identifiers and metadata. Nothing in ``entry`` may be
    derived from a decrypted payload. The audit file is not a second place a
    secret is allowed to exist, and tests pin that. A lease event still writes
    ``key_id`` to the file. That field is not passed to ``log.info``.
    """
    import json
    from datetime import datetime, timezone

    from openmw.openvault.paths import ensure_home

    entry = {"ts": datetime.now(timezone.utc).isoformat(), **entry}
    log.info(
        str(entry.get("event", "secret_event")),
        **_secret_audit_log_fields(entry),
    )
    try:
        path = ensure_home() / "secret_audit.jsonl"
        with path.open("a", encoding="utf-8") as handle:
            handle.write(json.dumps(entry) + "\n")
    except Exception as exc:
        log.error("secret_audit_write_failed", error=str(exc), entry_event=entry.get("event"))
        if required:
            raise SecretAuditError(str(exc)) from exc
        if not isinstance(exc, OSError):
            raise


def _normalise_host(host: str) -> str:
    """Reduce a peer address to a bare hostname or IP for comparison.

    Three forms all mean "this machine" and only one of them used to match:

    * ``127.0.0.1`` / ``::1``  -- matched already.
    * ``::ffff:127.0.0.1``     -- the IPv4-mapped IPv6 form. A dual-stack socket
      reports this, and Node forwards it verbatim in ``X-Forwarded-For``, so
      every mutation issued through the Next console arrived looking remote and
      was refused. The console could list keys (reads are ungated) but could not
      create, rotate or delete one.
    * ``[::1]:5000`` / ``127.0.0.1:5000`` -- bracketed or port-suffixed.

    This is deliberately the same normalisation the TypeScript guard already
    performs in ``apps/web/src/server/authz/routeGuard.ts``. One rule, two
    implementations, and they had drifted -- the drift *was* the bug.

    Widening ``_LOOPBACK_HOSTS`` instead would be the wrong fix: it would have to
    enumerate every spelling forever, and ``::ffff:1.2.3.4`` must still be
    remote. Normalising first keeps the allowlist exact.
    """
    value = (host or "").strip()
    if value.startswith("["):
        end = value.find("]")
        value = value[1:end] if end >= 0 else value[1:]
    elif value.count(":") == 1:
        value = value.split(":")[0]
    if value.lower().startswith("::ffff:"):
        value = value[len("::ffff:") :]
    return value.lower()


def _client_host(request: Request) -> str:
    return request.client.host if request.client else ""


def _require_loopback(request: Request, action: str) -> str:
    """Reject anything that did not come from this machine.

    Applied to every custody mutation, not just reveal. Deleting or rotating a
    key is not a read, but it is just as final: a remote ``DELETE /api/keys/id``
    destroys a credential the user may have no other copy of, and a remote
    rotate silently swaps the secret every other surface is about to fetch.
    The bind address defaults to 127.0.0.1, but a default is a preference, not
    a control — this is the control.
    """
    host = _client_host(request)
    if _normalise_host(host) not in _LOOPBACK_HOSTS:
        log.warning("custody_request_rejected", reason="non_loopback", action=action, client=host)
        raise HTTPException(status_code=403, detail=f"{action} is loopback-only")
    return host


def _require_key_crud_peer(request: Request, action: str, caller: KeyCrudCaller) -> str:
    """Loopback for admin. Service callers use the lease transport bar.

    HttpGuard already admitted the credential. This keeps admin mutations on
    this machine while letting a verified DMS service Bearer reach its own
    tenant kids over https the same way lease mint/redeem do.
    """
    if caller.kind == "admin":
        return _require_loopback(request, action)
    from openmw.openvault.vault.http_guard import lease_transport_allowed

    host = _client_host(request)
    scheme = request.scope.get("scheme")
    if not isinstance(scheme, str):
        scheme = ""
    if not lease_transport_allowed(host, scheme):
        log.warning(
            "custody_request_rejected",
            reason="tenant_key_transport",
            action=action,
            client=host,
        )
        raise HTTPException(status_code=403, detail=f"{action} requires loopback or https")
    return host


def _key_crud_caller_or_401(request: Request) -> KeyCrudCaller:
    """Admin or verified service. HttpGuard should have admitted one already."""
    caller = resolve_key_crud_caller(request)
    if caller is None:
        raise HTTPException(status_code=401, detail="unauthorized")
    return caller


def _refuse_service_key(record: KeyRecord, caller: KeyCrudCaller) -> None:
    """Raise 403 when a service caller may not manage ``record``."""
    if caller.kind != "service":
        return
    code = service_owns_tenant_key(record, caller.service_id)
    if code:
        raise HTTPException(status_code=403, detail=code)


def _services_allow_network(token: str) -> ipaddress.IPv4Network | ipaddress.IPv6Network:
    """Parse one allowlist token. Prefix length 0 matches every peer, so it is rejected."""
    network = ipaddress.ip_network(token, strict=False)
    if network.prefixlen == 0:
        raise ValueError("prefix length 0 is rejected")
    return network


def _resolved_default_services_allow() -> tuple[str, ...]:
    """Default prove peers. An unset env keeps ``10.128.0.3`` exactly.

    ``OPENVAULT_DEFAULT_SERVICES_ALLOW`` replaces that tuple. A malformed CIDR
    or a prefix length of 0 raises ``ServicesAllowError`` and is not applied.
    """
    raw = (os.environ.get(_DEFAULT_SERVICES_ALLOW_ENV) or "").strip()
    if not raw:
        return _DEFAULT_SERVICES_ALLOW
    tokens = [part.strip() for part in raw.replace(";", ",").split(",") if part.strip()]
    if not tokens:
        raise ServicesAllowError("OPENVAULT_DEFAULT_SERVICES_ALLOW is malformed")
    for token in tokens:
        try:
            _services_allow_network(token)
        except ValueError as exc:
            raise ServicesAllowError("OPENVAULT_DEFAULT_SERVICES_ALLOW is malformed") from exc
    return tuple(tokens)


def _services_allow_networks() -> tuple[ipaddress.IPv4Network | ipaddress.IPv6Network, ...]:
    """Default prove peers plus extra CIDRs from ``OPENVAULT_SERVICES_ALLOW``.

    ``10.128.0.3`` stays in the default so an unset env does not drop the VPC
    prove peer. ``OPENVAULT_DEFAULT_SERVICES_ALLOW`` can replace that default.
    A malformed replacement raises ``ServicesAllowError``. The caller then
    keeps ``10.128.0.3`` and does not apply extras. ``OPENVAULT_SERVICES_ALLOW``
    only adds networks. Loopback is not listed here; ``_LOOPBACK_HOSTS`` covers
    OpenVault self. Invalid extra tokens, including prefix length 0, are
    skipped rather than applied.
    """
    base = _resolved_default_services_allow()
    extra = (os.environ.get(_SERVICES_ALLOW_ENV) or "").strip()
    raw = ",".join(base)
    if extra:
        raw = f"{raw},{extra}"
    networks: list[ipaddress.IPv4Network | ipaddress.IPv6Network] = []
    seen: set[str] = set()
    for token in raw.replace(";", ",").replace(" ", ",").split(","):
        token = token.strip()
        if not token:
            continue
        try:
            network = _services_allow_network(token)
        except ValueError:
            log.warning("services_allow_invalid_entry", entry=token)
            continue
        key = str(network)
        if key in seen:
            continue
        seen.add(key)
        networks.append(network)
    return tuple(networks)


def _host_in_services_allow(host: str) -> bool:
    """True for loopback or an OPENVAULT_SERVICES_ALLOW / default prove peer.

    Uses ``_normalise_host`` (same as the loopback gate) so IPv4-mapped IPv6
    and port-suffixed forms match. Reads ``request.client.host`` via the caller,
    never ``X-Forwarded-For`` itself.
    """
    normalised = _normalise_host(host)
    if normalised in _LOOPBACK_HOSTS:
        return True
    try:
        addr = ipaddress.ip_address(normalised)
    except ValueError:
        return False
    try:
        networks = _services_allow_networks()
    except ServicesAllowError:
        # Fail closed: keep the built-in prove peer and drop every extra.
        log.warning("services_allow_default_rejected")
        networks = tuple(_services_allow_network(token) for token in _DEFAULT_SERVICES_ALLOW)
    return any(addr.version == network.version and addr in network for network in networks)


def _require_signing_service_peer(request: Request, action: str) -> str:
    """Custody gate for ``POST /keys/services`` only.

    Loopback always. Configured prove CIDRs/IPs additionally. Secret reveal,
    key create, intermediate issue, and every other ``_require_loopback`` site
    stay loopback-only — do not route them through this helper.
    """
    host = _client_host(request)
    if _host_in_services_allow(host):
        return host
    log.warning(
        "custody_request_rejected",
        reason="peer_not_allowlisted",
        action=action,
        client=host,
    )
    raise HTTPException(
        status_code=403,
        detail=f"{action} is limited to loopback and OPENVAULT_SERVICES_ALLOW peers",
    )


#: Targets whose adapters mutate something outside this machine — upload files,
#: trigger a remote build, or SSH in and restart containers. `local_demo` only
#: simulates and `aws_guide` only writes a plan, so neither needs the gate.
_REMOTE_SHIP_TARGETS = frozenset(
    {
        "spaceship_ftp",
        "cloudflare_pages",
        "coolify",
        "netlify",
        "vps_ssh",
    }
)


def _mutates_remote_host(target: str) -> bool:
    return target in _REMOTE_SHIP_TARGETS


def _require_reveal_intent(request: Request) -> None:
    """Demand the custom intent header on any route that returns plaintext.

    A browser cannot attach a custom header cross-origin without surviving a
    preflight, so a page the user happens to have open cannot turn a drive-by
    GET into an exfiltration. Reserved for plaintext reads; mutations get
    loopback + audit but not this header, because the shipped consoles issue
    them without it and a gate that breaks the only UI gets deleted.
    """
    if request.headers.get(_REVEAL_INTENT_HEADER, "").strip().lower() != "intentional":
        raise HTTPException(
            status_code=428,
            detail=(
                f"secret reveal requires the {_REVEAL_INTENT_HEADER}: intentional "
                "header, sent from an explicit user action"
            ),
        )


def _require_unsealed(seal: Seal, action: str) -> None:
    """Refuse reveal/mutate while the master key is not in memory.

    Additive to loopback + intent. A passphrase-wrapped vault starts sealed
    after restart; lock drops the key again. Fail closed with an honest status
    rather than attempting decrypt.
    """
    if seal.is_sealed:
        log.warning("custody_request_rejected", reason="vault_sealed", action=action)
        raise HTTPException(status_code=403, detail=_VAULT_SEALED_DETAIL)


def _require_leave_gate(
    vault: KeyVault,
    fallback: FallbackManager | None = None,
    *,
    action: GateAction = "deploy",
    project_path: str = "",
    destination: str = "",
    request: Request | None = None,
) -> None:
    """Refuse leave-machine execute when check_gate denies deploy/leave."""
    decision = check_gate(
        action=action,
        vault=vault,
        fallback=fallback,
        project_path=project_path,
        destination=destination,
    )
    if not decision.allowed:
        log.info(
            "leave_execute_denied",
            action=decision.action,
            reasons=decision.reasons,
            keys_ready=decision.keys_ready,
        )
        # Durable deny line (same store as custody); never secret material.
        if request is not None:
            _audit_custody(
                "gate_denied",
                request,
                action=decision.action,
                reasons=decision.reasons,
                keys_ready=decision.keys_ready,
                source="leave_execute",
            )
        else:
            _write_secret_audit(
                {
                    "event": "gate_denied",
                    "action": decision.action,
                    "reasons": decision.reasons,
                    "keys_ready": decision.keys_ready,
                    "source": "leave_execute",
                    "client": "",
                }
            )
        raise HTTPException(status_code=403, detail=decision.to_dict())


def _resolve_ship_inject(
    raw_secrets: list[dict[str, str]],
    *,
    vault: KeyVault,
    secrets: SecretStore,
    request: Request,
    audit: bool = True,
) -> tuple[dict[str, str], dict[str, Any]]:
    """Resolve selected vault secrets for FreeBuild execute. Never logs values.

    ``audit=False`` skips the success ``ship_inject`` line so a caller that can
    see what was actually delivered writes it afterwards (/api/ship/engine).
    A refusal is always audited here.
    """
    if not raw_secrets:
        return {}, {"count": 0, "names": [], "sources": []}
    try:
        refs = [
            ShipEnvRef(
                env_name=str(item.get("env_name", "")),
                key_id=item.get("key_id") or None,
                secret_id=item.get("secret_id") or None,
            )
            for item in raw_secrets
        ]
        result = resolve_ship_env(refs, vault=vault, secrets=secrets, seal=vault.seal)
    except InjectError as exc:
        log.info(
            "ship_inject_refused",
            reason=exc.reason,
            status_code=exc.status_code,
        )
        _audit_custody(
            "ship_inject_refused",
            request,
            reason=exc.reason,
            count=len(raw_secrets),
        )
        raise HTTPException(status_code=exc.status_code, detail=exc.reason) from exc
    summary = result.summary()
    if audit:
        _audit_custody(
            "ship_inject",
            request,
            count=summary["count"],
            names=summary["names"],
            sources=summary["sources"],
        )
        log.info("ship_inject", count=summary["count"], names=summary["names"])
    return result.env, summary


def _undeliverable_ship_bindings(target: str, raw_secrets: list[dict[str, str]]) -> list[str]:
    """Env names bound for ``target`` that its host step would never deliver.

    An app env name needs an adapter that carries env (``delivers_app_env``). A
    host-credential label must be one this target's adapter reads.
    """
    from openmw.openvault.ship.hosts import delivers_app_env

    own_labels = TARGET_HOST_LABELS.get(target, frozenset())
    carries_env = delivers_app_env(target)
    out: list[str] = []
    for item in raw_secrets:
        name = str(item.get("env_name", "")).strip()
        if name in HOST_ENV_LABELS:
            if name not in own_labels:
                out.append(name)
        elif not carries_env:
            out.append(name)
    return out


def _delivered_env_names(payload: Mapping[str, Any]) -> list[str]:
    """App env names the host step reports as placed on the host."""
    deployment = payload.get("deployment")
    steps = deployment.get("steps") if isinstance(deployment, Mapping) else None
    names: list[str] = []
    for step in steps if isinstance(steps, list) else []:
        if isinstance(step, Mapping) and step.get("id") == "host":
            names.extend(str(n) for n in step.get("env_delivered") or [])
    return names


@dataclass
class _ShipPrepared:
    """What a ship request resolved to before the engine runs."""

    ship_env: dict[str, str]
    request_env: dict[str, str]
    inject_summary: dict[str, Any]
    app_names: list[str]


def _start_ship_thread(run: ShipRun, target: Callable[[], None]) -> None:
    """Run a started deploy on its own thread; release its slot if that fails.

    Daemon: a deploy cut short by shutdown reads as ``interrupted`` afterwards.
    """
    thread = threading.Thread(target=target, name=f"ship-deploy-{run.deployment_id}", daemon=True)
    try:
        thread.start()
    except RuntimeError:
        run.abandon()
        raise


def _merge_ship_host_env(
    target: str,
    request_env: dict[str, str],
    *,
    vault: KeyVault,
    request: Request,
    source: str | None = None,
) -> dict[str, str]:
    """Ship env for the engine: request bindings, then vault host credentials on top.

    The one host-credential resolver: /api/ship/engine, /api/deploy/one-press
    and /api/ship/preflight all call it, so preflight's "ready" is about the
    same rows the host step reads. Only ``TARGET_HOST_LABELS[target]`` rows are
    decrypted. ``source`` tags the audit line when the caller is not a deploy.

    Vault host rows are decrypted only for a target that leaves the machine
    (``_mutates_remote_host``). ``local_demo`` and ``aws_guide`` never use a host
    credential, so they decrypt nothing and write no audit line. For a remote
    target each decrypted credential gets one ``ship_host_credential`` secret-audit
    line carrying the label and an 8-char key ref, never the value.

    The vault wins over a request binding of the same host label. Otherwise a
    caller could bind ``COOLIFY_URL`` or ``SPACESHIP_FTP_HOST`` to an address it
    controls and have the vault-held token or password sent there. A binding for
    a host label the vault does not hold still passes through as the fallback.
    """
    merged = dict(request_env)
    if not _mutates_remote_host(target):
        return merged

    def _audit_host_credential(label: str, key_ref: str) -> None:
        extra = {"source": source} if source else {}
        _audit_custody(
            "ship_host_credential",
            request,
            target=target,
            label=label,
            key_ref=key_ref,
            **extra,
        )

    merged.update(
        vault_host_env(
            vault,
            on_decrypt=_audit_host_credential,
            labels=TARGET_HOST_LABELS.get(target, frozenset()),
        )
    )
    return merged


def _audit_secret_reveal(key_id: str, client_host: str, user_agent: str) -> None:
    _write_secret_audit(
        {
            "event": "secret_reveal",
            "key_id": key_id,
            "client": client_host,
            "user_agent": user_agent[:200],
        }
    )


def _audit_lease_redeem(
    request: Request,
    *,
    key_id: str,
    space: str,
    service_id: str,
    expires_at: int,
    owner_tenant: str,
) -> None:
    """Same file as secret reveal. Never pass the ref or the plaintext.

    ``required`` is on: a write failure raises ``SecretAuditError`` so redeem
    can roll the consume back. Other custody audits stay best-effort.
    """
    _write_secret_audit(
        {
            "event": "lease_redeem",
            "key_id": key_id,
            "space": space,
            "service_id": service_id,
            "expires_at": expires_at,
            "owner_tenant": owner_tenant,
            "client": _client_host(request),
            "user_agent": request.headers.get("user-agent", "")[:200],
        },
        required=True,
    )


def _audit_lease_redeem_refused(
    request: Request,
    *,
    reason: str,
    key_id: str,
    space: str,
    service_id: str,
    owner_tenant: str = "",
) -> None:
    """Best-effort refusal line. Never pass the ref or the plaintext."""
    _write_secret_audit(
        {
            "event": "lease_redeem_refused",
            "reason": reason,
            "key_id": key_id,
            "space": space,
            "service_id": service_id,
            "owner_tenant": owner_tenant,
            "client": _client_host(request),
            "user_agent": request.headers.get("user-agent", "")[:200],
        }
    )


def _audit_custody(event: str, request: Request, **fields: Any) -> None:
    """Audit a custody mutation (create / update / delete / revoke / rotate)."""
    _write_secret_audit(
        {
            "event": event,
            "client": _client_host(request),
            "user_agent": request.headers.get("user-agent", "")[:200],
            **fields,
        }
    )


class KeyCreate(BaseModel):
    label: str
    provider: ProviderKind
    secret: str
    role: KeyRole = "backup"
    base_url: str = ""
    priority: int = 100
    enabled: bool = True
    account_id: str | None = None
    #: "pooled" (default) is a key OpenVault owns and the metered gateway may
    #: spend. "tenant" is somebody else's; it is stored but never walked by the
    #: fallback pool, so no metered caller can spend it (#36).
    custody: KeyCustody = "pooled"


class KeyUpdate(BaseModel):
    label: str | None = None
    provider: ProviderKind | None = None
    secret: str | None = None
    role: KeyRole | None = None
    base_url: str | None = None
    priority: int | None = None
    enabled: bool | None = None
    account_id: str | None = None


class KeyRotate(BaseModel):
    new_secret: str
    label_suffix: str = "rotated"


class KeyRevoke(BaseModel):
    reason: str = "operator_revoke"


class AccessResolveBody(BaseModel):
    kind: AccessKind
    id: str
    intent: AccessIntent = "read"
    required_providers: list[str] = Field(default_factory=list)


class CrewGateBody(BaseModel):
    """Cortex crew asks: may this child invoke a skill/MCP/tool?

    OpenVault answers with a location + verdict. It does not spawn the child
    or load the skill body (DR-0012). ``parent_run_id`` is audit-only.
    """

    kind: AccessKind = "skill"
    id: str = "netie-kb.skills"
    intent: AccessIntent = "invoke"
    parent_run_id: str = ""
    child_id: str = ""
    deficit: str = ""
    required_providers: list[str] = Field(default_factory=list)


class PasswordCreate(BaseModel):
    label: str
    password: str
    username: str = ""
    url: str = ""
    account_id: str | None = None


class CardCreate(BaseModel):
    label: str
    pan: str
    exp_month: int
    exp_year: int
    cardholder: str = ""
    account_id: str | None = None
    # Present so the refusal is explicit rather than a silently ignored field.
    # See vault/secrets.create_card.
    cvv: str | None = None


class RecoveryCodesCreate(BaseModel):
    """A set of single-use backup codes, e.g. Google's 2FA recovery codes.

    ``codes`` takes a list, or the raw block exactly as pasted. The string form
    is split ONE PER LINE and never on spaces - see
    ``vault/secrets.normalize_recovery_codes`` for why a space-split silently
    destroys codes that are printed as "1234 5678".
    """

    label: str
    codes: list[str] | str
    username: str = ""
    url: str = ""
    account_id: str | None = None


class TotpCreate(BaseModel):
    """TOTP seed. Raw base32 or a small otpauth:// URI. Seed is never listed."""

    label: str
    seed: str
    username: str = ""
    url: str = ""
    account_id: str | None = None


class IdentityCreate(BaseModel):
    """A government or institutional identifier: IC, passport, licence, tax id.

    Name, address and date of birth are deliberately NOT accepted here. They are
    ordinary profile fields a form-fill legitimately reads, and sealing them
    would mean unsealing the vault to type an address.
    """

    label: str
    doc_type: IdentityDocType
    number: str
    account_id: str | None = None


class SecretUpdate(BaseModel):
    label: str | None = None
    username: str | None = None
    url: str | None = None
    cardholder: str | None = None
    exp_month: int | None = None
    exp_year: int | None = None
    account_id: str | None = None


class SecretRotate(BaseModel):
    new_password: str | None = None
    new_pan: str | None = None
    exp_month: int | None = None
    exp_year: int | None = None
    label_suffix: str = "rotated"


class SecretRevoke(BaseModel):
    reason: str = "operator_revoke"


class FallbackUpdate(BaseModel):
    role_order: list[str] = Field(default_factory=lambda: ["primary", "backup", "cheap", "free"])
    failure_threshold: int = 3
    open_seconds: float = 60.0


class SelectionUpdate(BaseModel):
    primary_model: str = ""
    fallback_models: list[str] = Field(default_factory=list)
    cortex_tier: str = "T1"
    engine_id: str = "ollama"
    notes: str = ""


class ChatBody(BaseModel):
    """An OpenAI-shaped chat request.

    `extra="allow"` is load-bearing. Pydantic drops undeclared fields silently, so
    this model used to delete `tools` and `tool_choice` on the way through - a caller
    could send 15 tool definitions, get a 200 back, and be told by the model that it
    had no tools. Nothing logged it, because nothing knew it had happened.

    A proxy has to be transparent about the fields it does not itself interpret;
    `top_p`, `stop`, `response_format`, `seed` and everything OpenAI adds next were
    being lost the same way. `tools` and `tool_choice` are also declared explicitly so
    they appear in openapi.json rather than being invisible to schema consumers.
    """

    model_config = ConfigDict(extra="allow")

    model: str = "auto"
    messages: list[dict[str, Any]]
    temperature: float | None = None
    max_tokens: int | None = None
    stream: bool | None = False
    tools: list[dict[str, Any]] | None = None
    tool_choice: str | dict[str, Any] | None = None
    local_only: bool | None = None
    strict: bool | None = Field(
        default=None,
        description=(
            "Opt-in strict model pin. JSON true, or header "
            "X-OpenVault-Strict: true (also 1 or yes). "
            "model must be an exact catalog id. When that id has no healthy hop "
            "(parked, quota-exhausted, or circuit open) the gateway returns 503 "
            "pin_unavailable and does not call another provider or swap models. "
            "A park sets Retry-After. Omit or false to keep the fallback chain."
        ),
    )
    # Any, not a Literal: a bad value must get the named 422 below, not
    # pydantic's generic validation error.
    role: Any = Field(
        default=None,
        description=(
            "Route role: sql | tool | reason | summarize | grain | ontology | plan | "
            "codegen | early_clarify | sql_light | reason_light | escalate. "
            "Picks the ordered model list "
            "from the route policy (free first) and falls back down it in order. "
            "escalate is empty unless an operator route policy lists hops for it. "
            "Omit for the pre-role pool walk. Anything else is 422 openvault_unknown_role. "
            "Cannot be combined with strict or local_only (422 openvault_role_conflict)."
        ),
        json_schema_extra={"enum": list(ALL_ROLES)},
    )
    service_id: str | None = Field(
        default=None,
        max_length=128,
        description=(
            "Budget scope for a loopback caller (e.g. cortex). An issued API key is "
            "always its own scope, so this field is ignored for keyed callers."
        ),
    )


class DeployFromCortex(BaseModel):
    project_path: str
    subdomain: str = ""
    intent: str = "deploy_to_web"
    source: str = "cortex"
    open_console: bool = True
    sending_ip: str | None = None
    console_base: str = "http://127.0.0.1:5000"
    smoke_url: str = ""
    run_smoke: bool = False


class OnePressDeployBody(BaseModel):
    project_path: str
    subdomain: str = ""
    intent: str = "deploy_to_web"
    source: str = "manual"
    open_console: bool = True
    sending_ip: str | None = None
    console_base: str = "http://127.0.0.1:5000"
    smoke_url: str = ""
    run_smoke: bool = False
    simulate: bool = True
    auto_execute: bool = True
    target: Literal[
        "cloudflare_pages",
        "coolify",
        "netlify",
        "vps_ssh",
        "aws_guide",
        "local_demo",
    ] = "local_demo"
    github_url: str = ""
    vps_host: str = ""
    cloud_tier: str = "low"
    monthly_cap_usd: float | None = None


class DomainGuideBody(BaseModel):
    hostname: str
    target_a: str = "<YOUR_SERVER_IP>"
    target_cname: str = ""
    include_www: bool = True
    include_mail: bool = True


class ShipBlueprintBody(BaseModel):
    target: Literal[
        "cloudflare_pages",
        "coolify",
        "netlify",
        "vps_ssh",
        "aws_guide",
        "local_demo",
    ] = "cloudflare_pages"
    project_path: str = ""
    hostname: str = ""
    github_url: str = ""
    vps_host: str = ""
    cloud_tier: str = "low"
    monthly_cap_usd: float | None = None


class BillBudgetBody(BaseModel):
    monthly_cap_usd: float = 25.0
    spent_usd_estimate: float | None = None
    soft_warn_pct: float = 80.0
    hard_stop: bool = True


class GitHubPatBody(BaseModel):
    token: str
    note: str = ""


class ShipEngineBody(BaseModel):
    target: Literal[
        "spaceship_ftp",
        "cloudflare_pages",
        "coolify",
        "netlify",
        "vps_ssh",
        "aws_guide",
        "local_demo",
    ] = "cloudflare_pages"
    project_path: str = ""
    github_url: str = ""
    hostname: str = ""
    vps_host: str = ""
    cloud_tier: str = "low"
    monthly_cap_usd: float | None = None
    run_build: bool = False
    prefer_remote_openship: bool = False
    #: Vault refs to inject at host time. Each item needs env_name plus
    #: exactly one of key_id / secret_id. Spaceship writes them to a
    #: non-public FTP dir only (SPACESHIP_FTP_ENV_DIR != SPACESHIP_FTP_DIR).
    secrets: list[dict[str, str]] = Field(default_factory=list)


class ShipPreflightBody(BaseModel):
    target: Literal[
        "spaceship_ftp",
        "cloudflare_pages",
        "coolify",
        "netlify",
        "vps_ssh",
        "aws_guide",
        "local_demo",
    ] = "cloudflare_pages"
    #: Only meaningful for vps_ssh — the box we are about to check.
    vps_host: str = ""


class ApiKeyIssueBody(BaseModel):
    """Mint a FreeRoute credential for someone else's app."""

    label: str
    #: `local` is refused by the store — it is the unmetered loopback tier.
    tier: str = "free"
    #: Optional experience pack (DR-0016). Simulate attach only.
    pack_id: str = ""


class ApiKeyVerifyBody(BaseModel):
    """The issued key to check. It is not a credential for this route."""

    token: str = ""


class RoutePackBody(BaseModel):
    api_key_id: str
    pack_id: str


class ShipRecommendBody(BaseModel):
    project_path: str = ""
    stack: dict[str, Any] = Field(default_factory=dict)
    #: A box the user has already connected — changes the honest pick for
    #: server stacks from "sign up for FreeBuild Cloud" to "use your VPS".
    vps_host: str = ""


class LibraryInspectBody(BaseModel):
    path: str = ""
    github_url: str = ""


class DetectBody(BaseModel):
    project_path: str


class SeedBody(BaseModel):
    consumers: list[str] = Field(default_factory=lambda: ["cortex", "airgpt", "openvault"])
    include_local_placeholders: bool = True


class SitePasswordMigrateBody(BaseModel):
    #: True lists what would move without decrypting. False moves, and needs
    #: the X-OpenVault-Confirm: migrate header.
    dry_run: bool = True


class EnvIngestBody(BaseModel):
    # dry_run default mirrors the control tier: never write until asked.
    dry_run: bool = True
    include_unknown: bool = False
    # Pasted .env / multi-key block. When set, this is the scan source (not
    # mixed with process env) so a wizard import is an explicit batch.
    env_text: str = ""


class PmIngestBody(BaseModel):
    """Password-manager CSV ingest. Dry-run default; never scrapes vendors."""

    dry_run: bool = True
    csv_text: str | None = None
    scan_import_dir: bool = True
    filename: str = ""


class BackupRetireBody(BaseModel):
    """Passphrase needed to unwrap a passphrase-scrypt wrap during bak verify."""

    passphrase: str = ""


class AccountCreate(BaseModel):
    display_name: str
    email: str | None = None
    auth_provider: AuthProvider = "netie_email"
    local_part: str | None = None
    operator_notes: str = ""
    allocate_relay: bool = True


class AccountKeyCreate(BaseModel):
    label: str
    provider: ProviderKind
    secret: str
    role: KeyRole = "backup"
    base_url: str = ""
    priority: int = 100


class IncidentBody(BaseModel):
    reason: str = "compromised_or_manipulated"
    replacement_secrets: dict[str, str] = Field(default_factory=dict)
    suspend_account: bool = True


class OpenShipBody(BaseModel):
    project_path: str
    subdomain: str
    action: Literal["install", "update", "rollback"] = "install"
    sending_ip: str | None = None
    execute: bool = False
    simulate: bool | None = None


class SmokeBody(BaseModel):
    url: str
    mode: str | None = None


class DeploySmokeBody(BaseModel):
    url: str | None = None


class DeployExecuteBody(BaseModel):
    simulate: bool | None = None
    project_id: str | None = None
    github_url: str | None = None
    deploy_target: str = "cloud"
    #: Vault refs to inject into host/deploy env at execute (OpenVault#28).
    #: Each item needs env_name plus exactly one of key_id / secret_id.
    secrets: list[dict[str, str]] = Field(default_factory=list)


class HandshakeBody(BaseModel):
    peer_kind: Literal["openvault", "cortex", "openide", "airgpt", "rust_console"]
    name: str
    base_url: str
    capabilities: list[str] = Field(default_factory=list)
    #: Accepted for old clients and ignored (OpenVault#189): the operator approves.
    auto_approve: bool | None = None


class HandshakeDecision(BaseModel):
    approve: bool = True
    note: str = ""


class GrantStartBody(BaseModel):
    client_name: str
    label: str = ""


class GrantDecision(BaseModel):
    approve: bool = True
    #: The code the asking app printed. Defaults to empty so an old client gets
    #: a 403 that names the problem rather than a 422 about a missing field --
    #: but empty never matches, so the default is a refusal, not a bypass.
    user_code: str = ""


class OpenIdeInvoke(BaseModel):
    action: str
    username: str = ""
    payload: dict[str, Any] = Field(default_factory=dict)


class MeshConfigUpdate(BaseModel):
    auto_approve_loopback: bool = True
    cortex_url: str | None = None
    openide_url: str | None = None
    rust_console_url: str | None = None


class ControlActionBody(BaseModel):
    action: str
    dry_run: bool = True
    confirm: bool = False
    percent: int = 50


class GateCheckBody(BaseModel):
    action: Literal["retrieve", "run", "deploy", "leave", "connect"] = "run"
    project_path: str = ""
    destination: str = ""
    required_providers: list[str] = Field(default_factory=list)
    # Client bypass flags — always denied by firewall (never honored).
    bypass: bool = False
    bypass_gate: bool = False
    force: bool = False
    skip_rules: bool = False
    ignore_gate: bool = False


class CloudShareBody(BaseModel):
    title: str
    slug: str = ""
    summary: str = ""
    source_path: str = ""
    owner: str = "local"
    visibility: Literal["lan", "loopback", "invite"] = "lan"
    peers_allowed: list[str] = Field(default_factory=list)
    env_edge: dict[str, str] = Field(default_factory=dict)
    peer_ip: str = ""
    bypass: bool = False
    force: bool = False


class CloudFirewallBody(BaseModel):
    action: str
    destination: str = ""
    peer_ip: str = ""
    bypass: bool = False
    bypass_gate: bool = False
    force: bool = False
    skip_rules: bool = False
    gate_allowed: bool | None = None


class CloudSessionBody(BaseModel):
    title: str
    owner: str = "local"
    share_id: str = ""
    bypass: bool = False


class CloudJoinBody(BaseModel):
    user: str = "guest"
    peer_ip: str = ""
    bypass: bool = False
    force: bool = False


class CloudEventBody(BaseModel):
    user: str = "guest"
    event_type: str = "note"
    detail: str = ""


class KeyvaultUpsertBody(BaseModel):
    env_key: str = ""
    secret: str = ""
    label: str = ""
    base_url: str = ""
    provider: str = ""
    # Optional batch: {ENV_KEY: secret, ...}
    secrets: dict[str, str] = Field(default_factory=dict)


class VaultUnsealBody(BaseModel):
    passphrase: str = ""


class VaultPassphraseBody(BaseModel):
    passphrase: str


class WebAuthnRegisterBeginBody(BaseModel):
    hybrid: bool = False


class WebAuthnRegisterFinishBody(BaseModel):
    session_id: str
    credential_id: str
    public_key_spki: str
    client_data_b64: str
    extensions: dict[str, Any] = Field(default_factory=dict)


class WebAuthnUnsealFinishBody(BaseModel):
    session_id: str
    credential_id: str
    client_data_b64: str
    authenticator_data_b64: str
    signature_b64: str
    extensions: dict[str, Any] = Field(default_factory=dict)


def create_app(
    *,
    vault: KeyVault | None = None,
    accounts: AccountStore | None = None,
    secrets: SecretStore | None = None,
    cortex_url: str | None = None,
    openide_url: str = OPENIDE_DEFAULT_URL,
    precheck_interval_s: float = 60.0,
    mock_health: bool = False,
    enable_precheck_loop: bool = True,
    rate_limiter: TokenBudgetLimiter | None = None,
) -> FastAPI:
    # First start mints the admin credential. The value is not logged.
    install_lease_access_filter()
    ensure_admin_token()
    if cortex_url is None:
        cortex_url = cortex_base_url()
    # One Seal for the process: lock/unseal must clear every custody store.
    if vault is not None:
        state_vault = vault
        state_seal = vault.seal
    else:
        state_seal = Seal()
        state_vault = KeyVault(seal=state_seal)
    # One process Seal for ship PAT custody (same keys.db row, no pat.json SoT).
    github_auth_mod.bind_vault(state_vault)
    state_accounts = accounts if accounts is not None else AccountStore()
    state_secrets = (
        secrets
        if secrets is not None
        else SecretStore(db_path=state_vault.db_path, seal=state_seal)
    )
    # Who is calling the gateway, and what did it cost them. Both live in the
    # same keys.db as the vault - one backup surface, no second store.
    # OPENVAULT_LOOKUP_CACHE=1 or dev mode: verify and policy stay in memory
    # until they change. Off, both are the uncached store and loader.
    cache_on = lookup_cache_enabled()
    state_api_keys = CachingApiKeyStore() if cache_on else ApiKeyStore()
    policy_cache = RoutePolicyCache() if cache_on else None
    state_usage = UsageStore()
    # Flag on: rebuild seat counters from the ledger. Flag off: no-op, no table.
    reset_counters_at_startup(state_usage.db_path)
    # Verify cap is not the chat limiter. One bucket per admitted caller.
    verify_limiter = TokenBudgetLimiter(
        tiers={"verify": TierLimits("verify", requests_per_min=60, tokens_per_min=60)},
        default_tier="verify",
    )
    # Plan + seats live in accounts.db (same file as AccountStore). Not a
    # second vault; not the public rate page.
    state_entitlements = EntitlementStore(db_path=state_accounts.db_path)
    # Our own address, as the registry should advertise it. Matches how
    # mesh/local_mesh.py builds the self peer, so the two never disagree.
    self_url = f"http://127.0.0.1:{os.environ.get('OPENVAULT_PORT', '5000')}"
    fallback = FallbackManager(state_vault)
    if rate_limiter is not None:
        limiter = rate_limiter
    else:
        redis_store = try_make_redis_store()
        limiter = (
            TokenBudgetLimiter(store=redis_store)
            if redis_store is not None
            else TokenBudgetLimiter()
        )
        if redis_store is not None:
            log.info("openvault_ratelimit_backend", backend="RedisBucketStore")
    cortex = CortexClient(cortex_url)
    loop_holder: dict[str, PrecheckLoop | None] = {"loop": None}
    task_holder: dict[str, asyncio.Task[None] | None] = {"task": None}
    chat_holder: dict[str, ChatProbeLoop | None] = {"loop": None}
    chat_task_holder: dict[str, asyncio.Task[None] | None] = {"task": None}
    quarantine_holder: dict[str, QuarantineProbeLoop | asyncio.Task[None] | None] = {
        "loop": None,
        "task": None,
    }

    @asynccontextmanager
    async def lifespan(app_: FastAPI) -> AsyncIterator[None]:
        # OpenVault#189: the URLs this app was given (--cortex-url and the
        # rest) are the operator's defaults while it runs, for approval,
        # migration and what the pack and resolve advertise.
        with operator_urls({"cortex": cortex_url, "openide": openide_url}):
            async with _mesh_lifespan(app_):
                yield

    @asynccontextmanager
    async def _mesh_lifespan(_app: FastAPI) -> AsyncIterator[None]:
        with mesh_lock():
            mesh = load_mesh()
            mesh.peers["cortex"].base_url = cortex_url.rstrip("/")
            mesh.peers["openide"].base_url = openide_url.rstrip("/")
            # OpenVault#189: the rust console URL is the operator's too.
            rust_default = default_mesh().peers["rust_console"].base_url
            mesh.peers["rust_console"].base_url = rust_default
            save_mesh(mesh)
        refresh_mesh(mesh)
        if enable_precheck_loop:
            pre_loop = PrecheckLoop(state_vault, interval_s=precheck_interval_s)
            loop_holder["loop"] = pre_loop
            task_holder["task"] = asyncio.create_task(pre_loop.run_forever())
            log.info("openvault_precheck_loop_started", interval_s=precheck_interval_s)
            # Own task and interval. Not a step inside the models-list probe.
            chat_loop = ChatProbeLoop(
                state_vault,
                fallback,
                interval_s=chat_probe_interval_s(),
                timeout_s=chat_probe_timeout_s(),
            )
            chat_holder["loop"] = chat_loop
            chat_task_holder["task"] = asyncio.create_task(chat_loop.run_forever())
            log.info(
                "openvault_chat_probe_loop_started",
                interval_s=chat_loop.interval_s,
                timeout_s=chat_loop.timeout_s,
            )
            # OpenVault#201: a chat-refused key is re-probed on a 15m/1h/6h
            # ladder, not the 86400s pass. Only a chat 2xx lets it back in.
            quarantine_loop = QuarantineProbeLoop(
                state_vault, fallback, timeout_s=chat_probe_timeout_s()
            )
            quarantine_holder["loop"] = quarantine_loop
            quarantine_holder["task"] = asyncio.create_task(quarantine_loop.run_forever())
        log.info(
            "openvault_local_mesh_ready",
            cortex_url=cortex_url,
            openide_url=openide_url,
        )
        yield
        if loop_holder["loop"] is not None:
            loop_holder["loop"].stop()
        if chat_holder["loop"] is not None:
            chat_holder["loop"].stop()
        task = task_holder["task"]
        if task is not None:
            task.cancel()
            with suppress(asyncio.CancelledError):
                await task
        chat_task = chat_task_holder["task"]
        if chat_task is not None:
            chat_task.cancel()
            with suppress(asyncio.CancelledError):
                await chat_task
        q_loop = quarantine_holder["loop"]
        if isinstance(q_loop, QuarantineProbeLoop):
            q_loop.stop()
        q_task = quarantine_holder["task"]
        if isinstance(q_task, asyncio.Task):
            q_task.cancel()
            with suppress(asyncio.CancelledError):
                await q_task

    docs_on = dev_docs_enabled()
    app = FastAPI(
        title="OpenVault",
        version="0.1.0",
        lifespan=lifespan,
        docs_url="/docs" if docs_on else None,
        redoc_url="/redoc" if docs_on else None,
        openapi_url="/openapi.json" if docs_on else None,
    )
    # Signing-key routes must decrypt the trust root with this same Seal.
    # A fresh Seal() in TrustStore stays sealed after passphrase unseal and
    # /keys/intermediate 500s while /api/vault/status says sealed=false.
    app.state.seal = state_seal
    app.state.api_keys = state_api_keys
    app.add_middleware(HttpGuardMiddleware, api_keys=state_api_keys)

    # Stage-3 integrator mount: routers own their paths; app.py only wires them.
    from openmw.openvault.routers.freeroute import build_freeroute_router
    from openmw.openvault.routers.health import build_health_router
    from openmw.openvault.routers.key_quota import build_key_quota_router
    from openmw.openvault.routers.key_ui import build_key_ui_router
    from openmw.openvault.routers.keys import router as keys_router
    from openmw.openvault.routers.lease import build_lease_router
    from openmw.openvault.routers.provider_cards import build_provider_cards_router
    from openmw.openvault.routers.route import router as route_router
    from openmw.openvault.routers.seat_plane import build_seat_router
    from openmw.openvault.routers.sentinel import router as sentinel_router
    from openmw.openvault.routers.ship import router as ship_router
    from openmw.openvault.routers.system import build_system_router

    app.include_router(ship_router)
    app.include_router(sentinel_router)
    app.include_router(route_router)
    app.include_router(keys_router)
    app.include_router(build_lease_router(state_vault))
    app.include_router(build_health_router(state_vault))
    app.include_router(build_key_quota_router(state_vault))
    app.include_router(build_provider_cards_router(state_vault))
    app.include_router(build_freeroute_router(state_vault, fallback))

    def _key_ui_guard(request: Request, action: str) -> None:
        # A Cortex key mint is a custody write: same controls as POST /api/keys.
        _require_loopback(request, action)
        _require_unsealed(state_seal, action)

    def _key_ui_audit(request: Request, record: KeyRecord) -> None:
        _audit_custody(
            "cortex_key_issued",
            request,
            key_id=record.id,
            provider=record.provider,
            account_id=record.account_id,
            custody=record.custody,
        )

    app.include_router(
        build_key_ui_router(state_vault, state_accounts, guard=_key_ui_guard, audit=_key_ui_audit)
    )

    def _system_guard(request: Request, action: str) -> None:
        _require_loopback(request, action)

    def _system_audit(request: Request, event: str) -> None:
        _audit_custody(event, request)

    app.include_router(
        build_system_router(
            state_accounts,
            state_entitlements,
            state_usage,
            guard=_system_guard,
            audit=_system_audit,
        )
    )

    app.include_router(
        build_seat_router(
            state_accounts,
            state_usage,
            require_loopback=_system_guard,
        )
    )

    @app.get("/api/healthz")
    def healthz() -> dict[str, Any]:
        return {
            "status": "ok",
            "service": "openvault",
            "mesh": ["openvault", "cortex", "openide", "rust_console"],
            "jwks_uri": "/.well-known/jwks.json",
        }

    @app.get("/api/health/devices")
    def health_devices() -> dict[str, Any]:
        return devices_payload(use_live_detect=not mock_health)

    @app.get("/api/health/bottleneck")
    def health_bottleneck() -> dict[str, Any]:
        return bottleneck_payload()

    @app.get("/api/observe/path")
    def observe_path() -> dict[str, Any]:
        return observe_path_payload(prefer_live=True)

    @app.get("/api/slots")
    async def slots_registry() -> dict[str, Any]:
        return await list_slots(cortex)

    @app.get("/api/control/capabilities")
    def control_capabilities() -> dict[str, Any]:
        return probe_control_capabilities()

    @app.post("/api/control/action")
    def control_action(body: ControlActionBody) -> dict[str, Any]:
        return run_control_action(
            body.action,
            dry_run=body.dry_run,
            confirm=body.confirm,
            percent=body.percent,
        )

    # --- Local mesh: OpenVault ↔ Cortex ↔ FreeIDE ---

    def _mesh_snapshot() -> dict[str, Any]:
        state = refresh_mesh()
        pack = build_connect_pack(state)
        return {
            "mesh": state.to_dict(),
            "connect_pack": pack,
            "perfect_local": pack["perfect_local"],
        }

    @app.get("/api/local/mesh")
    def local_mesh_get_not_allowed() -> JSONResponse:
        return JSONResponse(
            status_code=405,
            content={
                "error": {
                    "message": "method not allowed",
                    "type": "openvault_method_not_allowed",
                }
            },
            headers={"Allow": "POST"},
        )

    @app.post("/api/local/mesh")
    def local_mesh_status() -> dict[str, Any]:
        return _mesh_snapshot()

    @app.post("/api/local/mesh/refresh")
    def local_mesh_refresh() -> dict[str, Any]:
        state = refresh_mesh()
        return {"mesh": state.to_dict(), "connect_pack": build_connect_pack(state)}

    @app.put("/api/local/mesh/config")
    def local_mesh_config(body: MeshConfigUpdate, request: Request) -> dict[str, Any]:
        # OpenVault#189: X-OpenVault-Admin is enforced by HttpGuard
        # (path_needs_admin); this handler adds the loopback check. A URL the
        # operator sets here is an approved peer.
        _require_loopback(request, "mesh config")
        with mesh_lock():
            state = load_mesh()
            state.auto_approve_loopback = body.auto_approve_loopback
            for kind, url in (
                ("cortex", body.cortex_url),
                ("openide", body.openide_url),
                ("rust_console", body.rust_console_url),
            ):
                if url:
                    state.peers[kind].base_url = url.rstrip("/")
                    state.peers[kind].approved = True
            save_mesh(state)
        state = refresh_mesh(state)
        return {"mesh": state.to_dict(), "connect_pack": build_connect_pack(state)}

    @app.post("/api/local/handshake")
    def local_handshake(body: HandshakeBody, request: Request) -> dict[str, Any]:
        # OpenVault#189: loopback only, and a request, not a write. The
        # caller's auto_approve is ignored; the operator decides.
        _require_loopback(request, "mesh handshake")
        presented = (request.headers.get(ADMIN_HEADER) or "").strip()
        try:
            return announce_peer(
                peer_kind=body.peer_kind,
                name=body.name,
                base_url=body.base_url,
                capabilities=body.capabilities,
                admin=bool(presented) and admin_token_matches(presented),
            )
        except SelfPeerError as exc:
            raise HTTPException(
                status_code=422, detail="openvault is this process; it is not announced"
            ) from exc

    @app.post("/api/local/handshake/{request_id}/decide")
    def local_handshake_decide(
        request_id: str, body: HandshakeDecision, request: Request
    ) -> dict[str, Any]:
        # X-OpenVault-Admin is enforced by HttpGuard (path_needs_admin).
        _require_loopback(request, "mesh handshake decision")
        try:
            return decide_handshake(request_id, approve=body.approve, note=body.note)
        except KeyError as exc:
            raise HTTPException(status_code=404, detail="handshake not found") from exc
        except HandshakeDecidedError as exc:
            raise HTTPException(status_code=409, detail="handshake already decided") from exc
        except SelfPeerError as exc:
            raise HTTPException(
                status_code=422, detail="openvault is this process; it is not approved"
            ) from exc

    @app.post("/api/local/grants")
    def local_grants_start(body: GrantStartBody, request: Request) -> dict[str, Any]:
        """Another loopback app asks for an ov_ key. Human still has to Grant."""
        _require_loopback(request, "start app grant")
        try:
            return {"ok": True, **start_grant(client_name=body.client_name, label=body.label)}
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc

    @app.get("/api/local/grants")
    def local_grants_list(request: Request) -> dict[str, Any]:
        _require_loopback(request, "list app grants")
        return {"ok": True, "grants": list_pending()}

    @app.get("/api/local/grants/{grant_id}")
    def local_grants_get(grant_id: str, request: Request) -> dict[str, Any]:
        _require_loopback(request, "read app grant")
        row = public_grant(grant_id)
        if row is None:
            raise HTTPException(status_code=404, detail="grant not found")
        return {"ok": True, **row}

    @app.post("/api/local/grants/{grant_id}/decide")
    def local_grants_decide(grant_id: str, body: GrantDecision, request: Request) -> dict[str, Any]:
        # Loopback says "this machine", not "this process" -- so the pairing
        # code, not the gate above, is what binds this decision to the app that
        # asked (A-0009). A wrong or missing code is refused, never warned about.
        _require_loopback(request, "decide app grant")

        def _issue(label: str) -> tuple[str, str]:
            record, token = state_api_keys.issue(label=label, tier="free")
            return record.key_id, token

        try:
            row = decide_grant(
                grant_id,
                approve=body.approve,
                user_code=body.user_code,
                issue=_issue,
            )
        except KeyError as exc:
            raise HTTPException(status_code=404, detail="grant not found") from exc
        except GrantRefusedError as exc:
            _audit_custody(
                "app_grant_code_refused",
                request,
                grant_id=grant_id,
                approve=body.approve,
                code_supplied=bool(body.user_code.strip()),
            )
            raise HTTPException(status_code=403, detail=str(exc)) from exc
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        _audit_custody(
            "app_grant_decided",
            request,
            grant_id=grant_id,
            approve=body.approve,
            client_name=row.get("client_name"),
        )
        return {"ok": True, **row}

    @app.post("/api/local/grants/{grant_id}/poll")
    def local_grants_poll(grant_id: str, request: Request) -> JSONResponse:
        _require_loopback(request, "poll app grant")
        row = poll_grant(grant_id)
        status = str(row.get("status") or "missing")
        if status == "missing":
            raise HTTPException(status_code=404, detail="grant not found")
        code = 200
        if status == "pending":
            code = 202
        elif status == "denied":
            code = 403
        elif status == "expired":
            code = 410
        return JSONResponse(status_code=code, content={"ok": status == "ready", **row})

    @app.get("/api/local/connect-pack")
    def local_connect_pack_get_not_allowed() -> JSONResponse:
        return JSONResponse(
            status_code=405,
            content={
                "error": {
                    "message": "method not allowed",
                    "type": "openvault_method_not_allowed",
                }
            },
            headers={"Allow": "POST"},
        )

    @app.post("/api/local/connect-pack")
    def local_connect_pack() -> dict[str, Any]:
        return build_connect_pack(refresh_mesh())

    @app.get("/api/freeide/ready")
    @app.get("/api/openide/ready", include_in_schema=False)
    def freeide_ready(required_providers: str = "") -> dict[str, Any]:
        """Preflight FreeIDE Run: keys + mesh approval + gate, from the SoT.

        Keys source of truth is OpenVault whenever it is online (PRODUCT_ROLES);
        AirGPT's env.local is only an offline cache.
        """
        providers = [p.strip() for p in required_providers.split(",") if p.strip()]
        state = refresh_mesh()
        pack = build_connect_pack(state)
        peer = state.peers.get("openide")
        gate = check_gate(
            action="run",
            vault=state_vault,
            fallback=fallback,
            required_providers=providers or None,
        ).to_dict()
        keys_ready = bool(gate.get("keys_ready"))
        return {
            "ok": True,
            "ready": keys_ready and bool(gate.get("allowed")),
            "keys_ready": keys_ready,
            "keys_source_of_truth": "openvault",
            "openide": {
                "base_url": pack["openide"]["base_url"],
                "approved": bool(peer.approved) if peer is not None else False,
                "status": peer.status if peer is not None else "unknown",
            },
            "gate": gate,
            "perfect_local": pack["perfect_local"],
        }

    @app.post("/api/freeide/invoke")
    @app.post("/api/openide/invoke", include_in_schema=False)
    def api_freeide_invoke(body: OpenIdeInvoke) -> dict[str, Any]:
        return openide_invoke(
            action=body.action,
            username=body.username,
            payload=body.payload,
        )

    # --- Accounts / custody ---

    @app.get("/api/accounts")
    def list_accounts() -> dict[str, Any]:
        return {"accounts": [a.to_dict() for a in state_accounts.list_accounts()]}

    @app.post("/api/accounts")
    def create_account(body: AccountCreate) -> dict[str, Any]:
        try:
            record = state_accounts.create(
                display_name=body.display_name,
                email=body.email,
                auth_provider=body.auth_provider,
                local_part=body.local_part,
                operator_notes=body.operator_notes,
                allocate_relay=body.allocate_relay,
            )
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        return record.to_dict()

    @app.get("/api/accounts/{account_id}")
    def get_account(account_id: str) -> dict[str, Any]:
        bundle = state_accounts.operator_access_bundle(account_id)
        if bundle is None:
            raise HTTPException(status_code=404, detail="account not found")
        keys = [asdict(k) for k in state_vault.list_keys(account_id=account_id)]
        bundle["keys"] = keys
        bundle["entitlement"] = state_entitlements.get(account_id).to_dict()
        return bundle

    @app.post("/api/accounts/{account_id}/relay")
    def account_relay(account_id: str) -> dict[str, Any]:
        record = state_accounts.allocate_relay(account_id)
        if record is None:
            raise HTTPException(status_code=404, detail="account not found")
        return record.to_dict()

    @app.post("/api/accounts/{account_id}/keys")
    def account_create_key(
        account_id: str, body: AccountKeyCreate, request: Request
    ) -> dict[str, Any]:
        _require_loopback(request, "key create")
        _require_unsealed(state_seal, "key create")
        if state_accounts.get(account_id) is None:
            raise HTTPException(status_code=404, detail="account not found")
        # Tenant BYOK: account-scoped only. Do not mark pooled / spend this row.
        record = state_vault.create(
            label=body.label,
            provider=body.provider,
            secret=body.secret,
            role=body.role,
            base_url=body.base_url,
            priority=body.priority,
            account_id=account_id,
            custody="tenant",
        )
        _audit_custody(
            "key_create", request, key_id=record.id, provider=record.provider, account_id=account_id
        )
        return tenant_key_payload(record)

    @app.post("/api/accounts/{account_id}/incident")
    def account_incident(account_id: str, body: IncidentBody, request: Request) -> dict[str, Any]:
        # Kills every key on the account in one call — the single most
        # destructive custody route in the app, and until now the least guarded.
        _require_loopback(request, "account incident kill")
        _require_unsealed(state_seal, "account incident kill")
        if state_accounts.get(account_id) is None:
            raise HTTPException(status_code=404, detail="account not found")
        result = state_vault.incident_kill(
            account_id,
            reason=body.reason,
            replacement_secrets=body.replacement_secrets or None,
        )
        account = None
        if body.suspend_account:
            account = state_accounts.set_status(
                account_id,
                "compromised",
                operator_notes=f"incident: {body.reason}",
            )
        else:
            account = state_accounts.get(account_id)
        payload: dict[str, Any] = dict(result)
        payload["account"] = account.to_dict() if account is not None else None
        _audit_custody(
            "account_incident_kill",
            request,
            account_id=account_id,
            reason=body.reason,
            killed=len(result.get("killed", []) or []),
        )
        return payload

    # --- Keys ---

    @app.get("/api/keys")
    def list_keys(request: Request, account_id: str | None = None) -> dict[str, Any]:
        caller = _key_crud_caller_or_401(request)
        hops = [
            k
            for k in state_vault.list_keys(account_id=account_id)
            if not looks_like_site_password_key(
                label=k.label, provider=k.provider, base_url=k.base_url or ""
            )
        ]
        if caller.kind == "service":
            # Own tenant kids only. Pooled / admin / other-service keys stay hidden.
            hops = [k for k in hops if not service_owns_tenant_key(k, caller.service_id)]
        return {"keys": [asdict(k) for k in hops]}

    @app.get("/api/keyvault/snapshot")
    def api_keyvault_snapshot() -> dict[str, Any]:
        """AirGPT/FreeIDE Key Vault UI — OpenVault is SoT (PRODUCT_ROLES)."""
        return keyvault_snapshot(state_vault, openvault_url="http://127.0.0.1:5000")

    @app.post("/api/keyvault/upsert")
    def api_keyvault_upsert(body: KeyvaultUpsertBody, request: Request) -> dict[str, Any]:
        # Same custody write as POST /api/keys, reached by env_key instead of
        # provider — so it gets the same gate. Otherwise it is a way around one.
        _require_loopback(request, "keyvault upsert")
        _require_unsealed(state_seal, "keyvault upsert")
        results: list[dict[str, Any]] = []
        batch = dict(body.secrets or {})
        if body.env_key and body.secret:
            batch[body.env_key] = body.secret
        if not batch:
            raise HTTPException(status_code=400, detail="env_key+secret or secrets required")
        for env_key, secret in batch.items():
            results.append(
                upsert_env_secret(
                    state_vault,
                    env_key=env_key,
                    secret=secret,
                    label=body.label if len(batch) == 1 else env_key,
                    base_url=body.base_url if len(batch) == 1 else "",
                    provider_hint=body.provider if len(batch) == 1 else "",
                )
            )
        ok = all(r.get("ok") for r in results)
        # env_key names the slot, never the value.
        _audit_custody("keyvault_upsert", request, env_keys=sorted(batch), ok=ok)
        return {"ok": ok, "results": results, "snapshot": keyvault_snapshot(state_vault)}

    # --- Access routing: where does it live, and may this caller go there? ---
    #
    # The layer above /api/gate/check. The gate answers "may I do X"; this
    # answers "where is X, who owns it, and may I". Deliberately not a store
    # and not an orchestrator — memory belongs to Cortex, the agent loop belongs
    # to Cortex, and this returns locations and verdicts, never content.
    # See route/access.py and PRODUCT_ROLES.md locks 2, 3 and 5.

    @app.get("/api/access/registry")
    def api_access_registry(kind: AccessKind | None = None) -> dict[str, Any]:
        """Everything OpenVault can route to, derived from live mesh + vault state."""
        return registry_payload(vault=state_vault, kind=kind, openvault_url=self_url)

    @app.post("/api/access/resolve")
    def api_access_resolve(body: AccessResolveBody) -> dict[str, Any]:
        """Locate one resource and gate it in a single answer.

        Returns 200 with ``found: false`` for an unknown id rather than a 404:
        a resolver that stays silent about what it does not know is one callers
        learn to route around. The verdict is always present.
        """
        result = resolve_access(
            vault=state_vault,
            kind=body.kind,
            resource_id=body.id,
            intent=body.intent,
            fallback=fallback,
            openvault_url=self_url,
            required_providers=list(body.required_providers) or None,
        )
        if not result.allowed:
            log.info(
                "access_denied",
                kind=result.kind,
                resource=result.id,
                intent=result.intent,
                reasons=result.reasons,
            )
        return result.to_dict()

    @app.get("/api/access/uptime")
    def api_access_uptime() -> dict[str, Any]:
        """Uptime for this process and every mesh surface. ``up: null`` = unprobed."""
        return uptime_payload()

    @app.post("/api/gate/check")
    def api_gate_check(body: GateCheckBody, request: Request) -> dict[str, Any]:
        """Cortex/apps ask; OpenVault alone allows retrieve/run/deploy/leave."""
        # Hard-block bypass attempts before vault logic (same keys as firewall).
        bypass_attempt = bool(
            body.bypass or body.bypass_gate or body.force or body.skip_rules or body.ignore_gate
        )
        fw = evaluate_action(
            "bypass_gate" if bypass_attempt else "run_local",
            destination=body.destination,
            client_flags={
                "bypass": body.bypass,
                "bypass_gate": body.bypass_gate,
                "force": body.force,
                "skip_rules": body.skip_rules,
                "ignore_gate": body.ignore_gate,
            },
        )
        if not fw.allowed and bypass_attempt:
            _audit_custody(
                "gate_bypass_attempt",
                request,
                action=body.action,
                reasons=fw.reasons,
            )
            return {
                "allowed": False,
                "action": body.action,
                "reasons": fw.reasons,
                "keys_ready": False,
                "locate": {},
                "required_providers": body.required_providers,
                "firewall": fw.to_dict(),
            }
        decision = check_gate(
            action=body.action,
            vault=state_vault,
            fallback=fallback,
            project_path=body.project_path,
            destination=body.destination,
            required_providers=body.required_providers or None,
        )
        if not decision.allowed:
            _audit_custody(
                "gate_denied",
                request,
                action=decision.action,
                reasons=decision.reasons,
                keys_ready=decision.keys_ready,
                source="gate_check",
            )
        out = decision.to_dict()
        out["firewall"] = fw.to_dict()
        return out

    # --- Small Software LAN cloud ---
    state_shares = ShareStore()

    @app.get("/api/cloud/rules")
    def cloud_rules() -> dict[str, Any]:
        return {"ok": True, "rules": list_rules()}

    @app.get("/api/cloud/devices")
    def cloud_devices() -> dict[str, Any]:
        return discover_lan_devices()

    @app.post("/api/cloud/firewall/check")
    def cloud_firewall_check(body: CloudFirewallBody) -> dict[str, Any]:
        decision = evaluate_action(
            body.action,
            destination=body.destination,
            peer_ip=body.peer_ip,
            client_flags={
                "bypass": body.bypass,
                "bypass_gate": body.bypass_gate,
                "force": body.force,
                "skip_rules": body.skip_rules,
            },
            gate_allowed=body.gate_allowed,
        )
        return decision.to_dict()

    @app.get("/api/cloud/shares")
    def cloud_list_shares() -> dict[str, Any]:
        return {"ok": True, "shares": [s.to_dict() for s in state_shares.list_shares()]}

    @app.post("/api/cloud/shares")
    def cloud_publish_share(body: CloudShareBody) -> dict[str, Any]:
        fw = evaluate_action(
            "share_lan",
            destination=body.source_path or "lan",
            peer_ip=body.peer_ip,
            client_flags={"bypass": body.bypass, "force": body.force},
        )
        if not fw.allowed:
            raise HTTPException(status_code=403, detail=fw.to_dict())
        app_share = state_shares.publish(
            title=body.title,
            slug=body.slug,
            summary=body.summary,
            source_path=body.source_path,
            owner=body.owner,
            visibility=body.visibility,
            peers_allowed=body.peers_allowed,
            env_edge=body.env_edge,
        )
        return {"ok": True, "share": app_share.to_dict(), "firewall": fw.to_dict()}

    @app.get("/api/cloud/shares/{share_id}")
    def cloud_get_share(share_id: str) -> dict[str, Any]:
        row = state_shares.get(share_id) or state_shares.get_by_code(share_id)
        if row is None:
            raise HTTPException(status_code=404, detail="share not found")
        return {"ok": True, "share": row.to_dict()}

    @app.get("/api/cloud/sessions")
    def cloud_list_sessions() -> dict[str, Any]:
        return {"ok": True, "sessions": [s.to_dict() for s in list_sessions()]}

    @app.post("/api/cloud/sessions")
    def cloud_create_session(body: CloudSessionBody) -> dict[str, Any]:
        fw = evaluate_action(
            "join_session",
            client_flags={"bypass": body.bypass},
        )
        if not fw.allowed:
            raise HTTPException(status_code=403, detail=fw.to_dict())
        sess = create_session(title=body.title, owner=body.owner, share_id=body.share_id)
        return {"ok": True, "session": sess.to_dict(), "firewall": fw.to_dict()}

    @app.get("/api/cloud/sessions/{session_id}")
    def cloud_get_session(session_id: str) -> dict[str, Any]:
        sess = get_session(session_id)
        if sess is None:
            raise HTTPException(status_code=404, detail="session not found")
        return {"ok": True, "session": sess.to_dict()}

    @app.post("/api/cloud/sessions/{session_id}/join")
    def cloud_join_session(session_id: str, body: CloudJoinBody) -> dict[str, Any]:
        fw = evaluate_action(
            "join_session",
            peer_ip=body.peer_ip or "127.0.0.1",
            client_flags={"bypass": body.bypass, "force": body.force},
        )
        if not fw.allowed:
            raise HTTPException(status_code=403, detail=fw.to_dict())
        sess = join_session(session_id, user=body.user, peer_ip=body.peer_ip)
        if sess is None:
            raise HTTPException(status_code=404, detail="session not found")
        return {"ok": True, "session": sess.to_dict(), "firewall": fw.to_dict()}

    @app.post("/api/cloud/sessions/{session_id}/events")
    def cloud_session_event(session_id: str, body: CloudEventBody) -> dict[str, Any]:
        sess = post_event(
            session_id,
            user=body.user,
            event_type=body.event_type,
            detail=body.detail,
        )
        if sess is None:
            raise HTTPException(status_code=404, detail="session not found")
        return {"ok": True, "session": sess.to_dict()}

    @app.post("/api/keys")
    def create_key(body: KeyCreate, request: Request) -> dict[str, Any]:
        caller = _key_crud_caller_or_401(request)
        _require_key_crud_peer(request, "key create", caller)
        _require_unsealed(state_seal, "key create")
        if body.account_id and state_accounts.get(body.account_id) is None:
            raise HTTPException(status_code=404, detail="account not found")
        base_url = (body.base_url or "").strip() or catalog_base_url(body.provider)
        if looks_like_site_password_key(
            label=body.label, provider=body.provider, base_url=base_url
        ):
            raise HTTPException(
                status_code=400,
                detail="site passwords go to POST /api/secrets/passwords, not /api/keys",
            )
        custody = body.custody
        owner_service_id: str | None = None
        owner_space: str | None = None
        owner_tenant: str | None = None
        if caller.kind == "service":
            # Service callers may only mint tenant kids they own. Pooled /
            # admin custody stays admin-only (RUMA and platform keys).
            if custody != "tenant":
                raise HTTPException(status_code=403, detail=ERR_CUSTODY_REQUIRED)
            owner_service_id = caller.service_id
            owner_space = owner_space_for_service(caller.service_id)
            owner_tenant = (body.account_id or "").strip() or None
        record = state_vault.create(
            label=body.label,
            provider=body.provider,
            secret=body.secret,
            role=body.role,
            base_url=base_url,
            priority=body.priority,
            enabled=body.enabled,
            account_id=body.account_id,
            custody=custody,
            owner_service_id=owner_service_id,
            owner_space=owner_space,
            owner_tenant=owner_tenant,
        )
        _audit_custody(
            "key_create",
            request,
            key_id=record.id,
            provider=record.provider,
            custody=record.custody,
            owner_service_id=record.owner_service_id or "",
        )
        return asdict(record)

    @app.patch("/api/keys/{key_id}")
    def patch_key(key_id: str, body: KeyUpdate, request: Request) -> dict[str, Any]:
        caller = _key_crud_caller_or_401(request)
        _require_key_crud_peer(request, "key update", caller)
        _require_unsealed(state_seal, "key update")
        current = state_vault.get(key_id)
        if current is None:
            raise HTTPException(status_code=404, detail="key not found")
        _refuse_service_key(current, caller)
        label = body.label if body.label is not None else current.label
        provider = body.provider if body.provider is not None else current.provider
        base_url = body.base_url if body.base_url is not None else current.base_url
        if looks_like_site_password_key(label=label, provider=provider, base_url=base_url or ""):
            raise HTTPException(
                status_code=400,
                detail="site passwords go to POST /api/secrets/passwords, not /api/keys",
            )
        record = state_vault.update(
            key_id,
            label=body.label,
            provider=body.provider,
            secret=body.secret,
            role=body.role,
            base_url=body.base_url,
            priority=body.priority,
            enabled=body.enabled,
            account_id=body.account_id,
        )
        if record is None:
            raise HTTPException(status_code=404, detail="key not found")
        # Whether the payload itself changed is the part that matters on review.
        _audit_custody(
            "key_update", request, key_id=key_id, secret_replaced=body.secret is not None
        )
        return asdict(record)

    @app.delete("/api/keys/{key_id}")
    def delete_key(key_id: str, request: Request) -> dict[str, bool]:
        caller = _key_crud_caller_or_401(request)
        _require_key_crud_peer(request, "key delete", caller)
        _require_unsealed(state_seal, "key delete")
        current = state_vault.get(key_id)
        if current is None:
            raise HTTPException(status_code=404, detail="key not found")
        _refuse_service_key(current, caller)
        ok = state_vault.delete(key_id)
        if not ok:
            raise HTTPException(status_code=404, detail="key not found")
        _audit_custody("key_delete", request, key_id=key_id)
        return {"deleted": True}

    @app.post("/api/keys/{key_id}/revoke")
    def revoke_key(key_id: str, body: KeyRevoke, request: Request) -> dict[str, Any]:
        _require_loopback(request, "key revoke")
        _require_unsealed(state_seal, "key revoke")
        record = state_vault.revoke(key_id, reason=body.reason)
        if record is None:
            raise HTTPException(status_code=404, detail="key not found")
        _audit_custody("key_revoke", request, key_id=key_id, reason=body.reason)
        return asdict(record)

    @app.post("/api/keys/{key_id}/rotate")
    def rotate_key(key_id: str, body: KeyRotate, request: Request) -> dict[str, Any]:
        _require_loopback(request, "key rotate")
        _require_unsealed(state_seal, "key rotate")
        record = state_vault.rotate(
            key_id, new_secret=body.new_secret, label_suffix=body.label_suffix
        )
        if record is None:
            raise HTTPException(status_code=404, detail="key not found")
        _audit_custody("key_rotate", request, key_id=key_id, replaced_by=record.id)
        return asdict(record)

    @app.get("/api/keys/{key_id}/secret")
    def reveal_secret(key_id: str, request: Request) -> dict[str, str]:
        """Return one decrypted secret. Loopback + explicit intent + audited.

        This is the single most dangerous route in the process: it hands back
        plaintext. Admin callers keep three cheap controls:

        1. Loopback only. A vault reachable from the LAN is not a vault.
        2. A custom request header. Browsers cannot attach one cross-origin
           without a preflight the caller must survive, so a drive-by GET from
           a page the user happens to have open cannot exfiltrate keys.
        3. An audit line per reveal. Hardware actions were already audited
           while secret access was not, which is exactly backwards.

        A verified service Bearer may reveal only its own ``custody: "tenant"``
        kids (same ownership bar as PATCH/DELETE). That path uses the lease
        transport bar instead of loopback-only, and the service credential
        replaces the browser intent header. Lease mint/redeem remain the
        single-use reveal path for connectors that need a short TTL.

        Tracked in docs/BACKEND_HONESTY_AUDIT.md section 1.
        """
        caller = _key_crud_caller_or_401(request)
        client_host = _require_key_crud_peer(request, "secret reveal", caller)
        if caller.kind == "admin":
            _require_reveal_intent(request)
        _require_unsealed(state_seal, "secret reveal")
        current = state_vault.get(key_id)
        if current is None:
            raise HTTPException(status_code=404, detail="key not found")
        _refuse_service_key(current, caller)

        try:
            secret = state_vault.get_secret(key_id)
        except VaultSealedError as exc:
            raise HTTPException(status_code=403, detail=_VAULT_SEALED_DETAIL) from exc
        except VaultCryptoError as exc:
            raise HTTPException(status_code=409, detail="unable to decrypt vault secret") from exc
        if secret is None:
            raise HTTPException(status_code=404, detail="key not found")

        _audit_secret_reveal(key_id, client_host, request.headers.get("user-agent", ""))
        return {"id": key_id, "secret": secret}

    # --- Passwords + payment cards (vault/secrets.py) ---
    #
    # Same custody, same master key, same gate pattern as /api/keys. Separate
    # route family because these are not routable credentials: nothing in
    # fallback, precheck, or the proxy should ever see a card.

    @app.get("/api/secrets")
    def list_secrets(
        kind: SecretKind | None = None, account_id: str | None = None
    ) -> dict[str, Any]:
        """Masked list. Safe to poll — no decryption happens on this path."""
        records = state_secrets.list_secrets(kind=kind, account_id=account_id)
        return {"secrets": [asdict(s) for s in records]}

    @app.post("/api/secrets/passwords")
    def create_password(body: PasswordCreate, request: Request) -> dict[str, Any]:
        _require_loopback(request, "password create")
        _require_unsealed(state_seal, "password create")
        if body.account_id and state_accounts.get(body.account_id) is None:
            raise HTTPException(status_code=404, detail="account not found")
        try:
            record = state_secrets.create_password(
                label=body.label,
                password=body.password,
                username=body.username,
                url=body.url,
                account_id=body.account_id,
            )
        except SecretValidationError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        _audit_custody("password_create", request, secret_id=record.id, label=record.label)
        return asdict(record)

    @app.post("/api/secrets/cards")
    def create_card(body: CardCreate, request: Request) -> dict[str, Any]:
        _require_loopback(request, "card create")
        _require_unsealed(state_seal, "card create")
        if body.account_id and state_accounts.get(body.account_id) is None:
            raise HTTPException(status_code=404, detail="account not found")
        try:
            record = state_secrets.create_card(
                label=body.label,
                pan=body.pan,
                exp_month=body.exp_month,
                exp_year=body.exp_year,
                cardholder=body.cardholder,
                account_id=body.account_id,
                cvv=body.cvv,
            )
        except SecretValidationError as exc:
            # The PAN is in the request body; it must not reach the audit file
            # or the log, so the rejection carries only the reason.
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        _audit_custody(
            "card_create", request, secret_id=record.id, brand=record.brand, last4=record.last4
        )
        return asdict(record)

    @app.post("/api/secrets/recovery-codes")
    def create_recovery_codes(body: RecoveryCodesCreate, request: Request) -> dict[str, Any]:
        """Store a set of single-use backup codes.

        This is the place for the codes a provider hands you when you turn on
        2FA - the ones that are currently kept in a downloads folder or a photo
        because there was nowhere else to put them. The response carries counts
        and a mask, never a code.
        """
        _require_loopback(request, "recovery codes create")
        _require_unsealed(state_seal, "recovery codes create")
        if body.account_id and state_accounts.get(body.account_id) is None:
            raise HTTPException(status_code=404, detail="account not found")
        try:
            record = state_secrets.create_recovery_codes(
                label=body.label,
                codes=body.codes,
                username=body.username,
                url=body.url,
                account_id=body.account_id,
            )
        except SecretValidationError as exc:
            # The codes are in the request body; the rejection carries only the
            # reason, never the input that failed.
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        _audit_custody(
            "recovery_codes_create",
            request,
            secret_id=record.id,
            label=record.label,
            total=record.codes_total,
        )
        return asdict(record)

    @app.post("/api/secrets/totp")
    def create_totp(body: TotpCreate, request: Request) -> dict[str, Any]:
        """Store a TOTP seed. Masked list never includes the seed."""
        _require_loopback(request, "totp create")
        _require_unsealed(state_seal, "totp create")
        if body.account_id and state_accounts.get(body.account_id) is None:
            raise HTTPException(status_code=404, detail="account not found")
        try:
            record = state_secrets.create_totp(
                label=body.label,
                seed=body.seed,
                username=body.username,
                url=body.url,
                account_id=body.account_id,
            )
        except SecretValidationError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        _audit_custody("totp_create", request, secret_id=record.id, label=record.label)
        return asdict(record)

    @app.post("/api/secrets/{secret_id}/consume-code")
    def consume_recovery_code(secret_id: str, request: Request) -> dict[str, Any]:
        """Spend the next unused backup code and return it.

        Same gate as reveal, because the response is plaintext. Unlike reveal
        this is a WRITE: the code is marked used inside the same transaction
        that hands it over, so the same code can never be issued twice and the
        remaining count in the record is always what is actually left.

        A caller that asks for a code it does not end up using has burned one.
        That is the correct trade - the alternative is a code that is handed out
        twice and rejected the second time, with no way to tell which.
        """
        client_host = _require_loopback(request, "recovery code consume")
        _require_reveal_intent(request)
        _require_unsealed(state_seal, "recovery code consume")

        record = state_secrets.get(secret_id)
        if record is None:
            raise HTTPException(status_code=404, detail="secret not found")
        if record.kind != "recovery_codes":
            raise HTTPException(
                status_code=409, detail=f"secret {secret_id} is a {record.kind}, not recovery codes"
            )

        try:
            code = state_secrets.consume_recovery_code(secret_id)
        except VaultSealedError as exc:
            raise HTTPException(status_code=403, detail=_VAULT_SEALED_DETAIL) from exc
        except VaultCryptoError as exc:
            raise HTTPException(status_code=409, detail="unable to decrypt vault secret") from exc
        if code is None:
            # Exhausted is not "not found": the user needs to be told to
            # generate a new set, not that their record has vanished.
            raise HTTPException(
                status_code=409,
                detail="every recovery code in this set has been used - generate a new set",
            )

        after = state_secrets.get(secret_id)
        remaining = after.codes_unused if after else None
        _write_secret_audit(
            {
                "event": "recovery_code_consume",
                "secret_id": secret_id,
                "label": record.label,
                "remaining": remaining,
                "client": client_host,
                "user_agent": request.headers.get("user-agent", "")[:200],
            }
        )
        return {"id": secret_id, "kind": record.kind, "code": code, "remaining": remaining}

    @app.get("/api/secrets/{secret_id}/current-code")
    def current_totp_code(secret_id: str, request: Request) -> dict[str, Any]:
        """Return current RFC 6238 digits. Never the seed."""
        client_host = _require_loopback(request, "totp current-code")
        _require_reveal_intent(request)
        _require_unsealed(state_seal, "totp current-code")
        record = state_secrets.get(secret_id)
        if record is None:
            raise HTTPException(status_code=404, detail="secret not found")
        if record.kind != "totp":
            raise HTTPException(
                status_code=409, detail=f"secret {secret_id} is a {record.kind}, not totp"
            )
        try:
            code = state_secrets.current_totp_code(secret_id)
        except SecretValidationError as exc:
            raise HTTPException(status_code=409, detail=str(exc)) from exc
        except VaultSealedError as exc:
            raise HTTPException(status_code=403, detail=_VAULT_SEALED_DETAIL) from exc
        except VaultCryptoError as exc:
            raise HTTPException(status_code=409, detail="unable to decrypt vault secret") from exc
        if code is None:
            raise HTTPException(status_code=404, detail="secret not found")
        _write_secret_audit(
            {
                "event": "totp_current_code",
                "secret_id": secret_id,
                "label": record.label,
                "client": client_host,
                "user_agent": request.headers.get("user-agent", "")[:200],
            }
        )
        return {"id": secret_id, "kind": "totp", "code": code, "digits": len(code)}

    @app.post("/api/secrets/identity")
    def create_identity(body: IdentityCreate, request: Request) -> dict[str, Any]:
        """Store a government or institutional identifier.

        The number is sealed; the document type and a last-four mask stay in the
        clear so a chooser can tell two documents apart without unsealing.
        """
        _require_loopback(request, "identity create")
        _require_unsealed(state_seal, "identity create")
        if body.account_id and state_accounts.get(body.account_id) is None:
            raise HTTPException(status_code=404, detail="account not found")
        try:
            record = state_secrets.create_identity(
                label=body.label,
                doc_type=body.doc_type,
                number=body.number,
                account_id=body.account_id,
            )
        except SecretValidationError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        _audit_custody(
            "identity_create",
            request,
            secret_id=record.id,
            label=record.label,
            doc_type=record.doc_type,
        )
        return asdict(record)

    @app.patch("/api/secrets/{secret_id}")
    def patch_secret(secret_id: str, body: SecretUpdate, request: Request) -> dict[str, Any]:
        _require_loopback(request, "secret update")
        _require_unsealed(state_seal, "secret update")
        try:
            record = state_secrets.update(
                secret_id,
                label=body.label,
                username=body.username,
                url=body.url,
                cardholder=body.cardholder,
                exp_month=body.exp_month,
                exp_year=body.exp_year,
                account_id=body.account_id,
            )
        except SecretValidationError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        if record is None:
            raise HTTPException(status_code=404, detail="secret not found")
        _audit_custody("secret_update", request, secret_id=secret_id)
        return asdict(record)

    @app.delete("/api/secrets/{secret_id}")
    def delete_secret(secret_id: str, request: Request) -> dict[str, bool]:
        _require_loopback(request, "secret delete")
        _require_unsealed(state_seal, "secret delete")
        if not state_secrets.delete(secret_id):
            raise HTTPException(status_code=404, detail="secret not found")
        _audit_custody("secret_delete", request, secret_id=secret_id)
        return {"deleted": True}

    @app.post("/api/secrets/{secret_id}/revoke")
    def revoke_secret(secret_id: str, body: SecretRevoke, request: Request) -> dict[str, Any]:
        _require_loopback(request, "secret revoke")
        _require_unsealed(state_seal, "secret revoke")
        record = state_secrets.revoke(secret_id, reason=body.reason)
        if record is None:
            raise HTTPException(status_code=404, detail="secret not found")
        _audit_custody("secret_revoke", request, secret_id=secret_id, reason=body.reason)
        return asdict(record)

    @app.post("/api/secrets/{secret_id}/rotate")
    def rotate_secret(secret_id: str, body: SecretRotate, request: Request) -> dict[str, Any]:
        _require_loopback(request, "secret rotate")
        _require_unsealed(state_seal, "secret rotate")
        try:
            record = state_secrets.rotate(
                secret_id,
                new_password=body.new_password,
                new_pan=body.new_pan,
                exp_month=body.exp_month,
                exp_year=body.exp_year,
                label_suffix=body.label_suffix,
            )
        except SecretValidationError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        if record is None:
            raise HTTPException(status_code=404, detail="secret not found")
        _audit_custody("secret_rotate", request, secret_id=secret_id, replaced_by=record.id)
        return asdict(record)

    @app.get("/api/secrets/{secret_id}/reveal")
    def reveal_secret_value(secret_id: str, request: Request) -> dict[str, Any]:
        """Return one password or one full PAN. Loopback + intent + audited.

        Identical gate to ``/api/keys/{id}/secret`` — see that route for why
        each of the three controls exists. One addition specific to cards: the
        response echoes ``kind`` and ``last4`` so a caller can confirm it got
        the card it asked for without having to parse the PAN it just received,
        and the audit line records ``last4`` only.
        """
        client_host = _require_loopback(request, "secret reveal")
        _require_reveal_intent(request)
        _require_unsealed(state_seal, "secret reveal")

        record = state_secrets.get(secret_id)
        if record is None:
            raise HTTPException(status_code=404, detail="secret not found")

        try:
            plaintext = state_secrets.reveal(secret_id)
        except SecretValidationError as exc:
            # A code set cannot be revealed wholesale - one payload here is
            # EVERY code, and reading them without spending one desynchronises
            # the remaining count. Point at the route that does it properly.
            raise HTTPException(status_code=409, detail=str(exc)) from exc
        except VaultSealedError as exc:
            raise HTTPException(status_code=403, detail=_VAULT_SEALED_DETAIL) from exc
        except VaultCryptoError as exc:
            raise HTTPException(status_code=409, detail="unable to decrypt vault secret") from exc
        if plaintext is None:
            raise HTTPException(status_code=404, detail="secret not found")

        _write_secret_audit(
            {
                "event": "secret_reveal",
                "secret_id": secret_id,
                "kind": record.kind,
                "last4": record.last4,
                "lifecycle": record.lifecycle,
                "client": client_host,
                "user_agent": request.headers.get("user-agent", "")[:200],
            }
        )
        return {
            "id": secret_id,
            "kind": record.kind,
            "last4": record.last4,
            "brand": record.brand,
            "secret": plaintext,
        }

    @app.post("/api/keys/{key_id}/precheck")
    async def key_precheck(key_id: str) -> dict[str, Any]:
        result = await precheck_one(state_vault, key_id)
        return asdict(result)

    @app.post("/api/keys/precheck-all")
    async def keys_precheck_all() -> dict[str, Any]:
        results = await precheck_all(state_vault)
        return {"results": [asdict(r) for r in results]}

    @app.get("/api/fallback")
    def get_fallback() -> dict[str, Any]:
        status = fallback.status()
        return {"hops": status.hops, "config": status.config}

    @app.put("/api/fallback")
    def put_fallback(body: FallbackUpdate) -> dict[str, Any]:
        fallback.save_config(
            FallbackConfig(
                role_order=body.role_order,
                failure_threshold=body.failure_threshold,
                open_seconds=body.open_seconds,
            )
        )
        status = fallback.status()
        return {"hops": status.hops, "config": status.config}

    @app.get("/api/fallback/status")
    def fallback_status() -> dict[str, Any]:
        status = fallback.status()
        return {"hops": status.hops, "config": status.config}

    @app.get("/api/cortex/status")
    async def cortex_status() -> dict[str, Any]:
        st = await cortex.status()
        return {
            "online": st.online,
            "base_url": st.base_url,
            "detail": st.detail,
            "raw": st.raw,
        }

    @app.get("/api/cortex/engines")
    async def cortex_engines() -> dict[str, Any]:
        return await cortex.engines()

    @app.get("/api/cortex/models")
    async def cortex_models() -> dict[str, Any]:
        return await cortex.models()

    @app.get("/api/cortex/skills")
    async def cortex_skills() -> dict[str, Any]:
        """Skill *ids* Cortex advertises. Never prompt text (DR-0012)."""
        return await cortex.skills_index()

    @app.get("/api/cortex/crew")
    async def cortex_crew() -> dict[str, Any]:
        """Parent-run ids only. Transcripts stay in Cortex."""
        return await cortex.crew_index()

    @app.post("/api/crew/gate")
    def crew_gate(body: CrewGateBody) -> dict[str, Any]:
        """Cortex crew: may this child invoke? Location + verdict, no skill body."""
        result = resolve_access(
            vault=state_vault,
            kind=body.kind,
            resource_id=body.id,
            intent=body.intent,
            fallback=fallback,
            openvault_url=self_url,
            required_providers=list(body.required_providers) or None,
        )
        log.info(
            "crew_gate",
            kind=result.kind,
            resource=result.id,
            intent=result.intent,
            parent_run_id=body.parent_run_id or None,
            child_id=body.child_id or None,
            deficit=body.deficit or None,
            allowed=result.allowed,
            reasons=result.reasons,
        )
        payload = result.to_dict()
        payload["parent_run_id"] = body.parent_run_id
        payload["child_id"] = body.child_id
        payload["deficit"] = body.deficit
        return payload

    @app.get("/api/orchestration/selection")
    def get_selection() -> dict[str, Any]:
        return asdict(load_selection())

    @app.put("/api/orchestration/selection")
    def put_selection(body: SelectionUpdate) -> dict[str, Any]:
        saved = save_selection(
            OrchestrationSelection(
                primary_model=body.primary_model,
                fallback_models=body.fallback_models,
                cortex_tier=body.cortex_tier,
                engine_id=body.engine_id,
                notes=body.notes,
            )
        )
        return asdict(saved)

    # POST /api/detect lives on ship_router (empty/relative path → 400).

    @app.post("/api/deploy/from-cortex")
    async def deploy_from_cortex(body: DeployFromCortex) -> dict[str, Any]:
        st = await cortex.status()
        plan = build_deploy_plan(
            project_path=body.project_path,
            subdomain=body.subdomain,
            intent=body.intent,
            source=body.source,
            vault=state_vault,
            fallback=fallback,
            cortex_online=st.online,
            sending_ip=body.sending_ip,
            console_base=body.console_base,
            smoke_url=body.smoke_url,
            run_smoke=body.run_smoke,
        )
        payload = plan.to_dict()
        payload["open_console"] = body.open_console
        return payload

    @app.post("/api/deploy/one-press")
    async def deploy_one_press(body: OnePressDeployBody, request: Request) -> dict[str, Any]:
        """One-press via in-process ship engine (FreeBuild concepts stolen locally)."""
        # The gate used to hang off `auto_execute` alone, but run_ship_engine
        # below is unconditional and, since the host adapters landed, it SSHes
        # into the user's box, installs Docker and swaps live traffic.
        # `auto_execute` governs the checklist half; it never governed whether
        # anything left this machine, and `simulate` does not reach the engine.
        # So this is OR, not a replacement: auto_execute keeps its own gate
        # (test_one_press_auto_execute_refuses_empty_vault pins that), and a
        # remote target now gets one whether or not auto_execute was asked for.
        if body.auto_execute or _mutates_remote_host(body.target):
            _require_leave_gate(
                state_vault,
                fallback,
                action="deploy",
                project_path=body.project_path,
                destination=body.subdomain,
                request=request,
            )
        st = await cortex.status()
        # Same host-credential resolver as /api/ship/engine and preflight; empty
        # (and nothing decrypted) for targets that never leave the machine.
        host_env = _merge_ship_host_env(body.target, {}, vault=state_vault, request=request)
        try:
            # run_ship_engine builds, SSHes and waits on docker for up to 30
            # minutes. Calling it directly from an async def pins the event loop
            # for that whole time, so every other request on the process --
            # including the health check -- stops. Hand it to the threadpool.
            engine = await run_in_threadpool(
                run_ship_engine,
                target=body.target,
                project_path=body.project_path,
                github_url=body.github_url,
                hostname=body.subdomain,
                vps_host=body.vps_host,
                cloud_tier=body.cloud_tier,
                monthly_cap_usd=body.monthly_cap_usd,
                # Was hardcoded False, which made Cloudflare Pages and Netlify
                # impossible to finish through one-press. The engine now asks
                # the adapter whether this machine has to build.
                run_build=False,
                prefer_remote_openship=False,
                ship_env=host_env or None,
            )
        except DeployInProgressError as exc:
            raise HTTPException(
                status_code=409,
                detail={
                    "message": "a deploy for this project is already running",
                    "type": "deploy_in_progress",
                    "project": exc.project_key,
                    "since": exc.since,
                },
            ) from exc
        if host_env:
            engine = scrub_mapping(engine, list(host_env.values()))
        if not engine.get("ok") and engine.get("error"):
            return {**engine, "open_console": body.open_console, "cortex_online": st.online}

        # Also keep custody gates artifact for vault/keys checklist
        simulate = body.simulate or body.target in ("local_demo", "aws_guide")
        work = (engine.get("deployment") or {}).get("project_path") or body.project_path
        payload = one_press_deploy(
            project_path=work or body.project_path or ".",
            subdomain=body.subdomain,
            intent=body.intent,
            source=body.source,
            vault=state_vault,
            fallback=fallback,
            cortex_online=st.online,
            sending_ip=body.sending_ip,
            console_base=body.console_base,
            smoke_url=body.smoke_url,
            run_smoke=body.run_smoke,
            simulate=simulate,
            auto_execute=body.auto_execute,
        )
        payload["open_console"] = body.open_console
        payload["engine"] = engine
        payload["blueprint"] = (engine.get("deployment") or {}).get("blueprint") or {}
        payload["target"] = body.target
        payload["github_url"] = body.github_url
        payload["domain_guide"] = payload.get("domain_guide") or {}
        if engine.get("deployment"):
            payload["deployment_id"] = engine["deployment"].get("deployment_id")
            payload["ship_steps"] = engine["deployment"].get("steps")
        return payload

    @app.get("/api/ship/library")
    def ship_library() -> dict[str, Any]:
        return library_home()

    @app.post("/api/ship/pick-folder")
    def ship_pick_folder() -> dict[str, Any]:
        """Native OS dialog — web file inputs cannot return absolute paths."""
        from openmw.openvault.ship.pick_folder import pick_local_folder

        return pick_local_folder()

    @app.post("/api/ship/library/inspect")
    def ship_library_inspect(body: LibraryInspectBody) -> dict[str, Any]:
        if body.github_url.strip():
            return inspect_github_url(body.github_url)
        if body.path.strip():
            return inspect_folder(body.path)
        raise HTTPException(status_code=400, detail="path or github_url required")

    @app.post("/api/ship/library/upload-session")
    def ship_upload_session() -> dict[str, Any]:
        return create_upload_session().to_dict()

    @app.post("/api/ship/library/upload-session/{session_id}/files")
    async def ship_upload_files(session_id: str, request: Request) -> dict[str, Any]:
        """Accept zip or file bytes into the staging dir (real upload path)."""
        form = await request.form()
        results: list[dict[str, Any]] = []
        for _key, value in form.multi_items():
            filename = getattr(value, "filename", None)
            if not filename or not hasattr(value, "read"):
                continue
            data = await value.read()  # type: ignore[misc]
            rel = str(form.get("relative_path") or "") if _key == "file" else ""
            results.append(
                receive_upload_bytes(
                    session_id,
                    filename=str(filename),
                    data=bytes(data),
                    relative_path=rel,
                )
            )
        if not results:
            raise HTTPException(status_code=400, detail="multipart file field required")
        ok = all(r.get("ok") for r in results)
        total = sum(int(r.get("files_written") or 0) for r in results)
        return {"ok": ok, "files_written": total, "results": results}

    @app.post("/api/ship/library/upload-session/{session_id}/scan")
    def ship_upload_scan(session_id: str) -> dict[str, Any]:
        return scan_upload_session(session_id)

    @app.post("/api/ship/preflight")
    def ship_preflight(body: ShipPreflightBody, request: Request) -> dict[str, Any]:
        """Refuse before build when token/CLI missing — costs a second, not five minutes.

        Credentials come from the engine's own resolver: vault rows by exact
        host label (audited as ``ship_host_credential`` with source=preflight),
        then process env. A row the host step would not read cannot make
        preflight say ready (ov#191).
        """
        host = (body.vps_host or "").strip()
        if body.target == "vps_ssh" and not host:
            host = os.environ.get("OPENVAULT_VPS_HOST", "").strip()
        if _mutates_remote_host(body.target):
            host_env = _merge_ship_host_env(
                body.target, {}, vault=state_vault, request=request, source="preflight"
            )
            adapter = host_adapter(body.target, host_env=host_env, vps_host=host)
            if adapter is not None:
                pre = adapter.preflight()
                return {
                    "ok": pre.ready,
                    "ready": pre.ready,
                    "target": body.target,
                    "blocker": pre.blocker,
                    "facts": pre.facts,
                    "real_publish": True,
                }
        if body.target == "local_demo":
            return {
                "ok": True,
                "ready": True,
                "target": body.target,
                "blocker": "",
                "facts": {"mode": "demo"},
                "real_publish": False,
            }
        return {
            "ok": False,
            "ready": False,
            "target": body.target,
            "blocker": (
                f"{body.target} is not a real host adapter yet — use Spaceship FTP, "
                "Cloudflare Pages, Coolify, Netlify, or your own VPS (vps_ssh) for a "
                "real publish, or local_demo to simulate."
            ),
            "facts": {},
            "real_publish": False,
        }

    @app.post("/api/ship/recommend")
    def ship_recommend(body: ShipRecommendBody) -> dict[str, Any]:
        from openmw.openvault.ship.cloud_targets import TARGET_CARDS
        from openmw.openvault.ship.recommend import recommend_target

        stack = dict(body.stack or {})
        if body.project_path.strip() and not stack:
            stack = detect_project(body.project_path.strip()).to_dict()
        sponsored = {t.id for t in TARGET_CARDS if t.sponsored}
        vps = (body.vps_host or "").strip() or os.environ.get("OPENVAULT_VPS_HOST", "").strip()
        from openmw.openvault.ship.hosts.spaceship_ftp import host_configured

        out = recommend_target(
            stack,
            sponsored_ids=sponsored,
            vps_configured=bool(vps),
            spaceship_configured=host_configured(),
        )
        out["stack"] = stack
        return out

    @app.get("/api/ship/github/status")
    def ship_github_status() -> dict[str, Any]:
        return connection_status().to_dict()

    @app.post("/api/ship/github/connect")
    def ship_github_connect() -> dict[str, Any]:
        """Highest ship scopes via gh auth login (FreeBuild local-auth steal)."""
        return start_gh_login()

    @app.post("/api/ship/github/pat")
    def ship_github_pat(body: GitHubPatBody) -> dict[str, Any]:
        _require_unsealed(state_seal, "github pat save")
        try:
            return save_pat(body.token, note=body.note, vault=state_vault).to_dict()
        except VaultSealedError as exc:
            raise HTTPException(status_code=403, detail=str(exc)) from exc
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc

    @app.delete("/api/ship/github/pat")
    def ship_github_pat_clear() -> dict[str, Any]:
        _require_unsealed(state_seal, "github pat clear")
        try:
            clear_pat(vault=state_vault)
        except VaultSealedError as exc:
            raise HTTPException(status_code=403, detail=str(exc)) from exc
        return connection_status(vault=state_vault).to_dict()

    @app.get("/api/ship/github/repos")
    def ship_github_repos() -> dict[str, Any]:
        return list_repos()

    @app.get("/api/ship/github/repos/{owner}/{repo}/branches")
    def ship_github_branches(owner: str, repo: str) -> dict[str, Any]:
        return list_branches(owner, repo)

    def _prepare_ship_engine(body: ShipEngineBody, request: Request) -> _ShipPrepared:
        """Refuse, gate, decrypt and merge host credentials. Shared by both routes.

        A binding the target can never deliver is refused before anything is
        decrypted (ov#191).
        """
        undeliverable = _undeliverable_ship_bindings(body.target, body.secrets)
        if undeliverable:
            reason = (
                f"{body.target} cannot deliver {', '.join(undeliverable)}: this target "
                "does not carry app env (or does not read that host credential). "
                "Remove these bindings; nothing was decrypted."
            )
            log.info("ship_inject_refused", reason=reason, status_code=400)
            _audit_custody(
                "ship_inject_refused",
                request,
                reason=reason,
                count=len(body.secrets),
                names=undeliverable,
            )
            raise HTTPException(status_code=400, detail=reason)
        if _mutates_remote_host(body.target):
            _require_leave_gate(
                state_vault,
                fallback,
                action="deploy",
                project_path=body.project_path,
                destination=body.hostname,
                request=request,
            )
        request_env, inject_summary = _resolve_ship_inject(
            body.secrets,
            vault=state_vault,
            secrets=state_secrets,
            request=request,
            audit=False,
        )
        ship_env = _merge_ship_host_env(
            body.target,
            request_env,
            vault=state_vault,
            request=request,
        )
        return _ShipPrepared(
            ship_env=ship_env,
            request_env=request_env,
            inject_summary=inject_summary,
            app_names=[n for n in inject_summary["names"] if n not in HOST_ENV_LABELS],
        )

    def _deploy_in_progress(exc: DeployInProgressError) -> HTTPException:
        return HTTPException(
            status_code=409,
            detail={
                "message": (
                    "a deploy for this project is already running; wait for it to "
                    "finish rather than racing it onto the same host"
                ),
                "type": "deploy_in_progress",
                "project": exc.project_key,
                "since": exc.since,
            },
        )

    def _report_ship_inject(
        payload_fn: Callable[[], dict[str, Any]],
        prepared: _ShipPrepared,
        body: ShipEngineBody,
        request: Request,
        *,
        deployment_id: str = "",
    ) -> dict[str, Any]:
        """Run the engine, then report and audit only what the host delivered.

        ``secrets_injected`` and the ``ship_inject`` custody line come from the
        host step's ``env_delivered``, never from what was resolved. The line is
        written even when the engine raised: the values were decrypted.
        """
        delivered: list[str] = []
        summary = prepared.inject_summary
        try:
            payload = payload_fn()
            delivered = [n for n in _delivered_env_names(payload) if n in prepared.app_names]
        finally:
            if summary.get("count"):
                extra = {"deployment_id": deployment_id} if deployment_id else {}
                _audit_custody(
                    "ship_inject",
                    request,
                    target=body.target,
                    count=len(delivered),
                    names=delivered,
                    sources=[s for s in summary["sources"] if s["env_name"] in delivered],
                    not_delivered=[n for n in prepared.app_names if n not in delivered],
                    host_credentials=[n for n in summary["names"] if n in HOST_ENV_LABELS],
                    **extra,
                )
                log.info("ship_inject", count=len(delivered), names=delivered)
        if delivered:
            payload["secrets_injected"] = {
                "count": len(delivered),
                "names": delivered,
                "sources": [s for s in summary["sources"] if s["env_name"] in delivered],
            }
        missing = [n for n in prepared.app_names if n not in delivered]
        if missing:
            payload["secrets_not_delivered"] = {
                "names": missing,
                "reason": "the host step did not place these on the host; see its detail",
            }
        return payload

    def _scrub_ship_payload(payload: dict[str, Any], prepared: _ShipPrepared) -> dict[str, Any]:
        if prepared.ship_env or prepared.request_env:
            # Scrub the request bindings too: a binding the vault overrode is
            # not sent to the host but is still a secret the caller selected.
            return scrub_mapping(  # type: ignore[no-any-return]
                payload, [*prepared.ship_env.values(), *prepared.request_env.values()]
            )
        return payload

    @app.post("/api/ship/engine")
    def ship_engine_run(body: ShipEngineBody, request: Request) -> dict[str, Any]:
        """Run the ship engine and answer when it is done.

        Gated whenever the target really leaves the machine. A long deploy held
        this request for minutes; the console uses ``/api/ship/engine/start``.
        """
        prepared = _prepare_ship_engine(body, request)
        return _report_ship_inject(
            lambda: _ship_engine_payload(body, prepared), prepared, body, request
        )

    def _ship_engine_payload(body: ShipEngineBody, prepared: _ShipPrepared) -> dict[str, Any]:
        """Run the engine and scrub every selected or vault-held value from its output."""
        try:
            payload = run_ship_engine(
                target=body.target,
                project_path=body.project_path,
                github_url=body.github_url,
                hostname=body.hostname,
                vps_host=body.vps_host,
                cloud_tier=body.cloud_tier,
                monthly_cap_usd=body.monthly_cap_usd,
                run_build=body.run_build,
                prefer_remote_openship=body.prefer_remote_openship,
                ship_env=prepared.ship_env or None,
            )
        except DeployInProgressError as exc:
            raise _deploy_in_progress(exc) from exc
        return _scrub_ship_payload(payload, prepared)

    @app.post("/api/ship/engine/start", response_model=None)
    def ship_engine_start(body: ShipEngineBody, request: Request) -> JSONResponse:
        """Start the ship engine and answer at once: 202 with the deployment id.

        Same refusal, leave gate, decrypt and custody audit as
        ``POST /api/ship/engine``. The record exists with status ``running``
        before this returns; follow it with ``GET /api/ship/engine/{id}/stream``.
        No request is held for the length of a build, so the console's rewrite
        proxy (30 s) cannot cut it (ov#191). A second start for the same project
        is 409 while the first runs.
        """
        prepared = _prepare_ship_engine(body, request)
        try:
            run = start_ship_engine(
                target=body.target,
                project_path=body.project_path,
                github_url=body.github_url,
                hostname=body.hostname,
                vps_host=body.vps_host,
                cloud_tier=body.cloud_tier,
                monthly_cap_usd=body.monthly_cap_usd,
                run_build=body.run_build,
                prefer_remote_openship=body.prefer_remote_openship,
                ship_env=prepared.ship_env or None,
            )
        except DeployInProgressError as exc:
            if prepared.inject_summary.get("count"):
                _report_ship_inject(dict, prepared, body, request)
            raise _deploy_in_progress(exc) from exc
        if not run.deployment_id:
            # Nothing started (monthly bill cap): same answer as the sync route.
            refused = _report_ship_inject(
                lambda: _scrub_ship_payload(run.run(), prepared), prepared, body, request
            )
            return JSONResponse(status_code=200, content=refused)

        def background() -> None:
            try:
                _report_ship_inject(
                    lambda: _scrub_ship_payload(run.run(), prepared),
                    prepared,
                    body,
                    request,
                    deployment_id=run.deployment_id,
                )
            except Exception:
                # The record already says failed (ShipRun marks it); keep the
                # thread's death quiet apart from this line.
                log.exception("ship_engine_background_failed", deployment_id=run.deployment_id)

        _start_ship_thread(run, background)
        return JSONResponse(
            status_code=202,
            content={
                "ok": True,
                "deployment_id": run.deployment_id,
                "status": "running",
                "stream": f"/api/ship/engine/{run.deployment_id}/stream",
            },
        )

    @app.get("/api/ship/engine")
    def ship_engine_list(limit: int = Query(20, ge=1, le=100)) -> dict[str, Any]:
        """Recent deployments, newest first, including any still running."""
        return {"deployments": list_deployments(limit=limit)}

    @app.get("/api/ship/engine/{deployment_id}")
    def ship_engine_get(deployment_id: str) -> dict[str, Any]:
        dep = load_deployment(deployment_id)
        if dep is None:
            raise HTTPException(status_code=404, detail="deployment not found")
        return dep.to_dict()

    @app.get("/api/ship/engine/{deployment_id}/stream", response_model=None)
    async def ship_engine_stream(
        deployment_id: str,
        request: Request,
        last_event_id: int = Query(0, alias="lastEventId"),
    ) -> StreamingResponse:
        """SSE log of a deployment — contract: apps/web/src/lib/sse/frames.ts.

        Replays what is recorded, then follows a running deploy until it ends.
        """
        from openmw.openvault.ship.stream import stream_deployment

        header_last = 0
        raw = request.headers.get("last-event-id") or request.headers.get("Last-Event-ID")
        if raw and raw.isdigit():
            header_last = int(raw)
        start_after = max(last_event_id, header_last)

        async def _gen() -> AsyncIterator[bytes]:
            async for chunk in stream_deployment(
                deployment_id, last_event_id=start_after, pace_s=0.015
            ):
                yield chunk

        return StreamingResponse(
            _gen(),
            media_type="text/event-stream",
            headers={
                "Cache-Control": "no-cache",
                "Connection": "keep-alive",
                "X-Accel-Buffering": "no",
            },
        )

    @app.get("/api/ship/targets")
    def ship_targets() -> dict[str, Any]:
        return list_targets()

    @app.post("/api/ship/blueprint")
    def ship_blueprint(body: ShipBlueprintBody) -> dict[str, Any]:
        return build_ship_blueprint(
            target=body.target,
            project_path=body.project_path,
            hostname=body.hostname,
            github_url=body.github_url,
            vps_host=body.vps_host,
            cloud_tier=body.cloud_tier,
            monthly_cap_usd=body.monthly_cap_usd,
        )

    @app.get("/api/ship/budget")
    def ship_budget_get() -> dict[str, Any]:
        return load_bill_budget().to_dict()

    @app.put("/api/ship/budget")
    def ship_budget_put(body: BillBudgetBody) -> dict[str, Any]:
        current = load_bill_budget()
        budget = BillBudget(
            monthly_cap_usd=body.monthly_cap_usd,
            spent_usd_estimate=(
                float(body.spent_usd_estimate)
                if body.spent_usd_estimate is not None
                else current.spent_usd_estimate
            ),
            soft_warn_pct=body.soft_warn_pct,
            hard_stop=body.hard_stop,
        )
        return save_bill_budget(budget).to_dict()

    @app.get("/api/ship/freebuild/status")
    @app.get("/api/ship/openship/status", include_in_schema=False)
    def ship_freebuild_status() -> dict[str, Any]:
        return {**adapter_status(), "live": {}}

    @app.post("/api/ship/aws-plan")
    def ship_aws_plan(body: DomainGuideBody) -> dict[str, Any]:
        return build_aws_render_plan(hostname=body.hostname).to_dict()

    @app.post("/api/deploy/domain-guide")
    def deploy_domain_guide(body: DomainGuideBody) -> dict[str, Any]:
        return build_domain_guide(
            body.hostname,
            target_a=body.target_a,
            target_cname=body.target_cname,
            include_www=body.include_www,
            include_mail=body.include_mail,
        ).to_dict()

    @app.post("/api/deploy/cicd")
    def deploy_cicd_scan(body: DetectBody) -> dict[str, Any]:
        return detect_cicd(body.project_path).to_dict()

    @app.get("/api/deploy/{deploy_id}")
    def get_deploy(deploy_id: str) -> dict[str, Any]:
        plan = load_plan(deploy_id)
        if plan is None:
            raise HTTPException(status_code=404, detail="deploy plan not found")
        return plan.to_dict()

    @app.get("/api/deploy")
    def get_deploys() -> dict[str, Any]:
        return {"deploys": list_plans()}

    @app.post("/api/deploy/{deploy_id}/playwright-smoke")
    def deploy_playwright_smoke(deploy_id: str, body: DeploySmokeBody) -> dict[str, Any]:
        plan = load_plan(deploy_id)
        if plan is None:
            raise HTTPException(status_code=404, detail="deploy plan not found")
        updated = run_deploy_smoke(plan, url=body.url)
        return updated.to_dict()

    @app.post("/api/deploy/{deploy_id}/execute")
    def deploy_execute(deploy_id: str, body: DeployExecuteBody, request: Request) -> dict[str, Any]:
        plan = load_plan(deploy_id)
        if plan is None:
            raise HTTPException(status_code=404, detail="deploy plan not found")
        _require_leave_gate(
            state_vault,
            fallback,
            action="deploy",
            project_path=plan.project_path,
            destination=plan.subdomain,
            request=request,
        )
        env_vars, inject_summary = _resolve_ship_inject(
            body.secrets,
            vault=state_vault,
            secrets=state_secrets,
            request=request,
        )
        updated = execute_deploy(
            plan,
            simulate=body.simulate,
            env_vars=env_vars or None,
            secrets_injected=inject_summary.get("names") or None,
        )
        payload = updated.to_dict()
        if env_vars:
            payload = scrub_mapping(payload, list(env_vars.values()))
        if inject_summary.get("count"):
            payload["secrets_injected"] = inject_summary
        return payload

    # --- FreeBuild full clone surface ---

    # --- FreeBuild (formerly OpenShip) ---
    #
    # Canonical paths are /api/freebuild*. The /api/freebuild* paths stay
    # registered and behave identically, hidden from the schema so the docs
    # show one name while shipped clients keep working. Deleting them is a
    # separate, announced change — a rename that breaks callers on the day it
    # lands is how a rename gets reverted.

    @app.post("/api/freebuild/plan")
    @app.post("/api/openship/plan", include_in_schema=False)
    def freebuild_plan(body: OpenShipBody, request: Request) -> dict[str, Any]:
        if body.execute:
            _require_leave_gate(
                state_vault,
                fallback,
                action="deploy",
                project_path=body.project_path,
                destination=body.subdomain,
                request=request,
            )
        plan = build_openship_plan(
            project_path=body.project_path,
            subdomain=body.subdomain,
            action=body.action,
            sending_ip=body.sending_ip,
        )
        if body.execute:
            plan = execute_openship_plan(plan, simulate=body.simulate)
        return plan.to_dict()

    @app.get("/api/freebuild")
    @app.get("/api/openship", include_in_schema=False)
    def freebuild_list() -> dict[str, Any]:
        return {"ships": list_ship_plans()}

    @app.get("/api/freebuild/{ship_id}")
    @app.get("/api/openship/{ship_id}", include_in_schema=False)
    def freebuild_get(ship_id: str) -> dict[str, Any]:
        plan = load_ship_plan(ship_id)
        if plan is None:
            raise HTTPException(status_code=404, detail="freebuild plan not found")
        return plan.to_dict()

    @app.post("/api/freebuild/{ship_id}/execute")
    @app.post("/api/openship/{ship_id}/execute", include_in_schema=False)
    def freebuild_execute(
        ship_id: str, body: DeployExecuteBody, request: Request
    ) -> dict[str, Any]:
        plan = load_ship_plan(ship_id)
        if plan is None:
            raise HTTPException(status_code=404, detail="freebuild plan not found")
        _require_leave_gate(
            state_vault,
            fallback,
            action="deploy",
            project_path=plan.project_path,
            destination=plan.subdomain,
            request=request,
        )
        # Remote FreeBuild refuses without project_id — fail loud before HTTP round-trip.
        from openmw.openvault.ship.openship import adapter_presence

        adapter = adapter_presence()
        force_sim = body.simulate if body.simulate is not None else False
        if not force_sim and adapter.get("api_ready") and not (body.project_id or "").strip():
            raise HTTPException(
                status_code=400,
                detail=(
                    "project_id required for remote FreeBuild execute — "
                    "pass project_id or set simulate=true for local simulation"
                ),
            )
        env_vars, inject_summary = _resolve_ship_inject(
            body.secrets,
            vault=state_vault,
            secrets=state_secrets,
            request=request,
        )
        executed = execute_openship_plan(
            plan,
            simulate=body.simulate,
            project_id=body.project_id,
            github_url=body.github_url,
            deploy_target=body.deploy_target,
            env_vars=env_vars or None,
            secrets_injected=inject_summary.get("names") or None,
        )
        payload = executed.to_dict()
        # Defense in depth: never return plaintext even if a step echoed it.
        if env_vars:
            payload = scrub_mapping(payload, list(env_vars.values()))
        if inject_summary.get("count"):
            payload["secrets_injected"] = inject_summary
        return payload

    # --- Playwright smoke ---

    @app.post("/api/playwright/smoke")
    def playwright_smoke(body: SmokeBody) -> dict[str, Any]:
        return run_playwright_smoke(body.url, mode=body.mode).to_dict()

    @app.get("/api/playwright/smoke/{smoke_id}")
    def playwright_smoke_get(smoke_id: str) -> dict[str, Any]:
        payload = load_smoke(smoke_id)
        if payload is None:
            raise HTTPException(status_code=404, detail="smoke artifact not found")
        return payload

    @app.get("/api/providers/catalog")
    def providers_catalog(
        free_only: bool = False,
        needed_by: str | None = None,
    ) -> dict[str, Any]:
        return {
            "providers": list_catalog(free_only=free_only, needed_by=needed_by),
            "count": len(list_catalog(free_only=free_only, needed_by=needed_by)),
        }

    @app.get("/api/providers/free")
    def providers_free() -> dict[str, Any]:
        rows = list_catalog(free_only=True)
        return {
            "providers": rows,
            "count": len(rows),
            "help": "Use register_url to create keys, then POST /api/keys and precheck",
        }

    @app.get("/api/providers/coverage")
    def providers_coverage() -> dict[str, Any]:
        ids = {str(k.provider) for k in state_vault.list_keys()}
        return catalog_coverage_report(ids)

    @app.post("/api/providers/{provider_id}/downtime-check")
    async def provider_downtime(provider_id: str) -> dict[str, Any]:
        spec = get_provider(provider_id)
        if spec is None:
            raise HTTPException(status_code=404, detail="unknown provider in catalog")
        result = await check_provider_downtime(spec)
        return result.to_dict()

    @app.post("/api/providers/check-all-free")
    async def check_all_free() -> dict[str, Any]:
        results = []
        for row in list_catalog(free_only=True):
            spec = get_provider(row["id"])
            if spec is None:
                continue
            results.append((await check_provider_downtime(spec)).to_dict())
        online = sum(1 for r in results if r["online"])
        return {
            "results": results,
            "online": online,
            "total": len(results),
            "all_ok": online == len(results) and len(results) > 0,
        }

    @app.post("/api/vault/seed-essentials")
    def vault_seed(body: SeedBody) -> dict[str, Any]:
        return seed_essentials(
            state_vault,
            consumers=tuple(body.consumers),
            include_local_placeholders=body.include_local_placeholders,
        )

    @app.get("/api/vault/env-scan")
    def vault_env_scan(include_unknown: bool = False) -> dict[str, Any]:
        """Read-only: which env vars could be auto-vaulted. Masked values only."""
        candidates = scan_environment(include_unknown=include_unknown)
        return {
            "ok": True,
            "count": len(candidates),
            "candidates": [c.to_dict() for c in candidates],
        }

    @app.post("/api/vault/ingest-env")
    def vault_ingest_env(body: EnvIngestBody, request: Request) -> dict[str, Any]:
        """Auto-retrieve provider secrets from the environment into the vault."""
        _require_loopback(request, "env ingest")
        # Dry-run only reads env + plans; no encrypt. Non-dry-run is a custody write.
        if not body.dry_run:
            _require_unsealed(state_seal, "env ingest")
        result = ingest_environment(
            state_vault,
            secrets=state_secrets,
            dry_run=body.dry_run,
            include_unknown=body.include_unknown,
            env_text=body.env_text,
        )
        if not body.dry_run:
            _audit_custody("env_ingest", request, imported=result.get("imported", 0))
        return result

    @app.post("/api/vault/migrate-site-passwords")
    def vault_migrate_site_passwords(
        request: Request, body: SitePasswordMigrateBody | None = None
    ) -> dict[str, Any]:
        """Move SITE_/password KeyVault rows into /api/secrets. Loopback.

        Defaults to a dry run that lists labels and 8-character refs without
        decrypting anything. The move itself needs ``dry_run: false``, an
        unsealed vault and ``X-OpenVault-Confirm: migrate``, so it only runs on
        an operator's explicit action (the Vault page button or
        ``openvault secret migrate --yes``), never on a page view or unseal.
        """
        _require_loopback(request, "site password migrate")
        if body is None or body.dry_run:
            return site_password_candidates(state_vault)
        if (request.headers.get("x-openvault-confirm") or "").strip() != "migrate":
            raise HTTPException(
                status_code=428,
                detail="moving site passwords needs X-OpenVault-Confirm: migrate",
            )
        _require_unsealed(state_seal, "site password migrate")
        try:
            result = migrate_site_password_keys(state_vault, state_secrets)
        except VaultSealedError as exc:
            raise HTTPException(status_code=403, detail=str(exc)) from exc
        _audit_custody(
            "site_password_migrate",
            request,
            migrated=result["migrated"],
            already_in_secrets=result["already_in_secrets"],
            failed=result["failed"],
            conflicts=result["conflicts"],
            skipped_inactive=result["skipped_inactive"],
            remaining_site_keys=result["remaining_site_keys"],
            moved_refs=result["moved_refs"],
            already_refs=result["already_refs"],
            conflict_refs=result["conflict_refs"],
            skipped_refs=result["skipped_refs"],
            failed_refs=result["failed_refs"],
        )
        return result

    @app.post("/api/vault/ingest-pm")
    def vault_ingest_pm(body: PmIngestBody, request: Request) -> dict[str, Any]:
        """Import Google / Apple / Chrome password CSVs into sealed secrets."""
        _require_loopback(request, "pm ingest")
        if not body.dry_run:
            _require_unsealed(state_seal, "pm ingest")
        if body.csv_text is not None:
            result = ingest_pm_csv(
                state_secrets,
                body.csv_text,
                dry_run=body.dry_run,
                seal=state_seal,
                source=body.filename or "posted",
            )
        else:
            result = ingest_import_dir(
                state_secrets,
                dry_run=body.dry_run,
                seal=state_seal,
            )
        if not body.dry_run:
            _audit_custody(
                "pm_ingest",
                request,
                imported=result.get("imported", 0),
                skipped=result.get("skipped", 0),
            )
        return result

    def _vault_status_payload() -> dict[str, Any]:
        return {"ok": True, **state_seal.status(), **webauthn_unlock.status()}

    @app.get("/api/vault/status")
    def vault_status() -> dict[str, Any]:
        """Whether the master key is in memory, and whether a passphrase is set."""
        return _vault_status_payload()

    @app.post("/api/vault/unseal")
    def vault_unseal(body: VaultUnsealBody, request: Request) -> dict[str, Any]:
        """Load the master key into memory. Passphrase required when configured."""
        _require_loopback(request, "vault unseal")
        try:
            state_seal.unseal(body.passphrase)
        except VaultCryptoError as exc:
            raise HTTPException(status_code=401, detail=str(exc)) from exc
        # Unseal only unseals. Moving site passwords is an explicit operator
        # action on /api/vault/migrate-site-passwords, never a side effect.
        _audit_custody("vault_unseal", request, ok=True)
        return _vault_status_payload()

    @app.post("/api/vault/webauthn/register/begin")
    def vault_webauthn_register_begin(
        body: WebAuthnRegisterBeginBody, request: Request
    ) -> dict[str, Any]:
        """Start Windows Hello / Touch ID / optional iPhone registration."""
        _require_loopback(request, "webauthn register")
        _require_unsealed(state_seal, "webauthn register")
        return webauthn_unlock.begin_register(hybrid=body.hybrid)

    @app.post("/api/vault/webauthn/register/finish")
    def vault_webauthn_register_finish(
        body: WebAuthnRegisterFinishBody, request: Request
    ) -> dict[str, Any]:
        """Store a PRF wrap of the live master key. Passphrase wrap on disk stays."""
        _require_loopback(request, "webauthn register")
        _require_unsealed(state_seal, "webauthn register")
        try:
            webauthn_unlock.finish_register(
                session_id=body.session_id,
                credential_id=body.credential_id,
                public_key_spki=body.public_key_spki,
                client_data_b64=body.client_data_b64,
                extensions=body.extensions,
                master_key=state_seal.copy_master_key(),
            )
        except webauthn_unlock.WebAuthnUnlockError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        _audit_custody("webauthn_register", request, ok=True)
        return _vault_status_payload()

    @app.post("/api/vault/webauthn/unseal/begin")
    def vault_webauthn_unseal_begin(request: Request) -> dict[str, Any]:
        """Start a passkey assertion. Vault may be sealed."""
        _require_loopback(request, "webauthn unseal")
        try:
            return webauthn_unlock.begin_unseal()
        except webauthn_unlock.WebAuthnUnlockError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc

    @app.post("/api/vault/webauthn/unseal/finish")
    def vault_webauthn_unseal_finish(
        body: WebAuthnUnsealFinishBody, request: Request
    ) -> dict[str, Any]:
        """Unwrap the master key from the authenticator PRF secret."""
        _require_loopback(request, "webauthn unseal")
        try:
            master = webauthn_unlock.finish_unseal(
                session_id=body.session_id,
                credential_id=body.credential_id,
                client_data_b64=body.client_data_b64,
                authenticator_data_b64=body.authenticator_data_b64,
                signature_b64=body.signature_b64,
                extensions=body.extensions,
            )
            state_seal.activate_from_master_key(master)
        except webauthn_unlock.WebAuthnUnlockError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        except VaultCryptoError as exc:
            raise HTTPException(status_code=401, detail=str(exc)) from exc
        _audit_custody("webauthn_unseal", request, ok=True)
        return _vault_status_payload()

    @app.post("/api/vault/webauthn/clear")
    def vault_webauthn_clear(request: Request) -> dict[str, Any]:
        """Drop the passkey wrap file. Passphrase wrap is unchanged."""
        _require_loopback(request, "webauthn clear")
        _require_unsealed(state_seal, "webauthn clear")
        webauthn_unlock.clear_registration()
        _audit_custody("webauthn_clear", request, ok=True)
        return _vault_status_payload()

    @app.post("/api/vault/lock")
    def vault_lock(request: Request) -> dict[str, Any]:
        """Drop in-process master key material."""
        _require_loopback(request, "vault lock")
        state_seal.lock()
        _audit_custody("vault_lock", request, ok=True)
        return _vault_status_payload()

    @app.post("/api/vault/passphrase")
    def vault_set_passphrase(body: VaultPassphraseBody, request: Request) -> dict[str, Any]:
        """Rewrap the live master key under a passphrase. Vault must be unsealed."""
        _require_loopback(request, "vault set passphrase")
        _require_unsealed(state_seal, "vault set passphrase")
        try:
            state_seal.set_passphrase(body.passphrase)
        except (VaultCryptoError, VaultSealedError) as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        _audit_custody("vault_passphrase_set", request, ok=True)
        return _vault_status_payload()

    @app.post("/api/vault/backup/retire")
    def vault_retire_backup(body: BackupRetireBody, request: Request) -> dict[str, Any]:
        """DR-0010 (c): unwrap live key, byte-compare bak, then delete the bak."""
        _require_loopback(request, "vault backup retire")
        _require_unsealed(state_seal, "vault backup retire")
        try:
            state_seal.retire_plaintext_backup(passphrase=body.passphrase)
        except VaultSealedError as exc:
            raise HTTPException(status_code=403, detail=str(exc)) from exc
        except VaultCryptoError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        _audit_custody("vault_backup_retired", request, ok=True)
        return _vault_status_payload()

    @app.post("/api/apikeys")
    def apikeys_issue(body: ApiKeyIssueBody, request: Request) -> dict[str, Any]:
        """Mint a key for a third-party caller. The token is shown exactly once.

        Loopback-only, like every sibling custody mutation: an open mint
        endpoint would let anyone who can reach the port issue themselves the
        credential this whole surface exists to require.
        """
        _require_loopback(request, "issue api key")
        raw_pack = (body.pack_id or "").strip()
        pack_name = parse_pack_id(body.pack_id)
        if raw_pack and pack_name is None:
            raise HTTPException(status_code=400, detail="unknown pack_id")
        try:
            record, token = state_api_keys.issue(label=body.label, tier=body.tier)
        except ApiKeyError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        pack = None
        if pack_name is not None:
            pack = apply_pack(record.key_id, pack_name, mode="simulate").to_dict()
        _audit_custody("api_key_issued", request, key_id=record.key_id, tier=record.tier)
        return {
            "ok": True,
            "key": record.to_dict(),
            "token": token,
            "pack": pack,
            "warning": (
                "This is the only time the token is shown. OpenVault stores only its "
                "SHA-256, so it cannot be recovered — issue a new key if it is lost."
            ),
        }

    @app.get("/api/apikeys")
    def apikeys_list(request: Request, include_revoked: bool = True) -> dict[str, Any]:
        """Enumerate issued keys. Loopback-only — this is the revoke target list."""
        _require_loopback(request, "list api keys")
        keys = state_api_keys.list_keys(include_revoked=include_revoked)
        return {"ok": True, "keys": [k.to_dict() for k in keys], "count": len(keys)}

    @app.post("/api/apikeys/verify")
    def apikeys_verify(body: ApiKeyVerifyBody, request: Request) -> dict[str, Any]:
        """Say whether an issued key is active. Never return the key itself.

        Admission is the same decision the HTTP guard already applied: admin,
        or a service Bearer on ``OPENVAULT_VERIFY_SERVICES`` that passes
        ``verify_service``. The body token is looked up by hash and compared
        with ``hmac.compare_digest`` (``ApiKeyStore.match_issued``). Unknown,
        revoked, disabled, and malformed values are one negative shape.
        """
        decision = decide_apikey_verify(request)
        if not decision.admitted:
            detail = "forbidden" if decision.status_code == 403 else "unauthorized"
            raise HTTPException(status_code=decision.status_code, detail=detail)
        limit = verify_limiter.reserve(
            decision.caller_id,
            tier="verify",
            prompt_tokens=1,
            max_tokens=0,
        )
        if not limit.allowed:
            raise HTTPException(status_code=429, detail="too many verify requests")
        record = state_api_keys.match_issued(body.token.strip())
        if record is None:
            return {"ok": True, "valid": False}
        return {"ok": True, "valid": True, "key_id": record.key_id, "tier": record.tier}

    @app.get("/api/keys/packs")
    def keys_packs_get() -> dict[str, Any]:
        """Experience pack catalog. Not hosting SKUs. Simulate checkout."""
        return {"ok": True, **list_packs()}

    @app.post("/api/keys/packs/simulate")
    def keys_packs_simulate(body: RoutePackBody, request: Request) -> dict[str, Any]:
        _require_loopback(request, "apply experience pack")
        pack_name = parse_pack_id(body.pack_id)
        if pack_name is None:
            raise HTTPException(status_code=400, detail="unknown pack_id")
        if state_api_keys.get(body.api_key_id.strip()) is None:
            raise HTTPException(status_code=404, detail="api key not found")
        balance = apply_pack(body.api_key_id.strip(), pack_name, mode="simulate")
        return {"ok": True, "pack": balance.to_dict()}

    @app.delete("/api/apikeys/{key_id}")
    def apikeys_revoke(key_id: str, request: Request, reason: str = "") -> dict[str, Any]:
        _require_loopback(request, "revoke api key")
        revoked = state_api_keys.revoke(key_id, reason=reason)
        if not revoked:
            raise HTTPException(status_code=404, detail="no active key with that id")
        _audit_custody("api_key_revoked", request, key_id=key_id, reason=reason)
        return {"ok": True, "key_id": key_id, "lifecycle": "revoked"}

    @app.get("/api/usage/asks")
    def usage_asks(
        request: Request, since: float | None = None, limit: int = 500
    ) -> dict[str, Any]:
        """USD per ask (COST-ROUTER-01). A key holder sees only its own asks."""
        scoped = _ask_ledger_scope(request)
        start = since if since is not None else time.time() - 86_400.0
        return {"ok": True, **state_usage.ask_summary(since=start, service_id=scoped, limit=limit)}

    @app.get("/api/usage/asks/{ask_id}", response_model=None)
    def usage_ask_hops(
        request: Request, ask_id: str, service_id: str | None = None, limit: int = 1000
    ) -> dict[str, Any] | JSONResponse:
        """One ledger row per hop of an ask: role, tier, model, tokens, USD (#195).

        A key holder sees only its own hops. Loopback may name ``service_id``.
        """
        scoped = _ask_ledger_scope(request)
        try:
            ask = parse_ask_id(ask_id)
        except ValueError:
            ask = None
        if ask is None:
            return JSONResponse(status_code=422, content=ask_invalid_body("ask_id"))
        if scoped is None:
            scoped = (service_id or "").strip() or None
        return {"ok": True, **state_usage.ask_hops(ask_id=ask, service_id=scoped, limit=limit)}

    def _ask_ledger_scope(request: Request) -> str | None:
        """The issued key's id, or None for a loopback operator (else 403)."""
        caller = None
        with suppress(AuthRefusedError):
            caller = resolve_caller(request, api_keys=state_api_keys)
        if caller is not None and caller.api_key_id:
            return caller.api_key_id
        _require_loopback(request, "read the ask ledger")
        return None

    @app.get("/api/usage")
    def usage_events(
        request: Request,
        api_key_id: str = "",
        identity: str = "",
        since: float | None = None,
        limit: int = 200,
    ) -> dict[str, Any]:
        """What was actually spent. Estimates stay labelled as estimates.

        A key holder sees only its own rows — the filters are a convenience for
        the operator, never the authorization. Reading them as authorization is
        how one tenant enumerates another tenant's spend, and the rows carry the
        vault key id that served.
        """
        if seat_plane_enabled():
            presented = (request.headers.get(MANAGER_HEADER) or "").strip()
            if presented:
                try:
                    return manager_usage(
                        presented,
                        dict(request.query_params),
                        db_path=state_usage.db_path,
                    )
                except SeatError as exc:
                    raise HTTPException(status_code=exc.status, detail=exc.detail) from exc
        caller = None
        with suppress(AuthRefusedError):
            caller = resolve_caller(request, api_keys=state_api_keys)
        if caller is not None and caller.api_key_id:
            scoped_key: str | None = caller.api_key_id
            scoped_identity: str | None = None
        else:
            # No issued key: operator view, and therefore loopback-only.
            _require_loopback(request, "read usage ledger")
            scoped_key = api_key_id or None
            scoped_identity = identity or None
        events = state_usage.events(
            api_key_id=scoped_key,
            identity=scoped_identity,
            since=since,
            limit=limit,
        )
        return {
            "ok": True,
            "events": events,
            "count": len(events),
            "summary": state_usage.summary(
                api_key_id=scoped_key, identity=scoped_identity, since=since
            ),
        }

    @app.get("/api/freeroute/ratelimit")
    @app.get("/api/openfree/ratelimit", include_in_schema=False)
    def freeroute_ratelimit(request: Request, identity: str = "", tier: str = "") -> dict[str, Any]:
        """FreeRoute token-budget snapshot for the caller (tiers + remaining).

        Formerly OpenFree; the old path stays as a hidden alias.

        The identity and tier come from the caller's credential, not from query
        parameters. Answering `?tier=local` for a free-tier holder reported
        6,000,000 tokens/min against a bucket that actually holds 40,000 — and
        Cortex consumes this number to decide whether it can afford a call.
        """
        caller = None
        with suppress(AuthRefusedError):
            caller = resolve_caller(request, api_keys=state_api_keys)
        if caller is not None and caller.api_key_id:
            return limiter.status(caller.identity, tier=caller.tier)
        _require_loopback(request, "read another identity's rate limit")
        return limiter.status(identity or "local", tier=tier or DEFAULT_TIER)

    @app.post("/v1/chat/completions", response_model=None)
    async def v1_chat(body: ChatBody, request: Request) -> JSONResponse | StreamingResponse:
        # OpenVault#201 slice B: the caller's in-flight slot is freed on every
        # exit here, unless a stream took it (then the stream frees it).
        slot = CallerSlot()
        try:
            return await _v1_chat_admitted(body, request, slot)
        finally:
            slot.release_unless_handed()

    async def _v1_chat_admitted(
        body: ChatBody, request: Request, slot: CallerSlot
    ) -> JSONResponse | StreamingResponse:
        try:
            caller = resolve_caller(request, api_keys=state_api_keys)
        except AuthRefusedError as refusal:
            return JSONResponse(status_code=refusal.status_code, content=refusal.payload)
        identity, tier = caller.identity, caller.tier
        started_at = time.time()
        trace = HopTrace()
        if caller.api_key_id:
            billable = billable_for_gate(state_usage, caller.api_key_id)
            blocked = seat_block(
                caller.api_key_id,
                str(body.model or ""),
                body.role,
                db_path=state_usage.db_path,
            )
            if blocked is not None:
                return JSONResponse(
                    status_code=blocked.status,
                    content={
                        "error": {
                            "message": blocked.message,
                            "type": blocked.error_type,
                            "reason": blocked.reason,
                            "seat_id": blocked.seat_id,
                            "cap": blocked.cap or None,
                        },
                        **empty_stamps(),
                    },
                )
            pack_gate = evaluate_pack(caller.api_key_id, billable)
            if not pack_gate.get("allowed"):
                return JSONResponse(
                    status_code=402,
                    content={
                        "error": {
                            "message": pack_gate.get("message"),
                            "type": pack_gate.get("error_type"),
                            "next_steps": pack_gate.get("stuck_next_steps"),
                            "remaining_usd_estimated": pack_gate.get("remaining_usd_estimated"),
                        },
                        **empty_stamps(),
                    },
                )
            maybe_capture_question(
                caller.api_key_id,
                body.messages,
                db_path=state_usage.db_path,
            )

        try:
            policy = policy_cache.load() if policy_cache is not None else load_route_policy()
        except RoutePolicyError as exc:
            # Fail closed: a cap file nobody can read is not "no caps".
            log.warning("route_policy_invalid", error=str(exc))
            return JSONResponse(status_code=503, content=policy_invalid_body(exc))
        # An issued key is its own budget scope; only loopback names a service.
        caller_id = caller.api_key_id or (body.service_id or "").strip() or identity
        spend = SpendGuard(
            policy=policy,
            ledger=state_usage,
            caller_id=caller_id,
            api_key_id=caller.api_key_id or "",
        )

        def _record_usage(
            *,
            status: int,
            total_tokens: int,
            estimated: bool,
            stream: bool,
            prompt_tokens_in: int = 0,
            completion_tokens_in: int = 0,
            tokens_in: int | None = None,
            tokens_out: int | None = None,
            limited_by: str = "",
            input_tokens_uncached: int = 0,
            cache_read_tokens: int = 0,
            cache_write_tokens: int = 0,
        ) -> None:
            """One ledger row per request. Never fails the request it describes."""
            keep_hold = False
            written = False
            try:
                state_usage.record(
                    UsageEvent(
                        identity=identity,
                        tier=tier,
                        api_key_id=caller.api_key_id,
                        model_requested=str(body.model or ""),
                        model_served=trace.model_served,
                        provider=trace.provider,
                        vault_key_id=trace.vault_key_id,
                        prompt_tokens=prompt_tokens_in,
                        completion_tokens=completion_tokens_in,
                        total_tokens=total_tokens,
                        estimated=estimated,
                        cache_hit=trace.cache_hit,
                        stream=stream,
                        status=status,
                        error_type=trace.error_type,
                        latency_ms=int((time.time() - started_at) * 1000),
                        limited_by=limited_by,
                        service_id=caller_id,
                        route_role=spend.route_role or "",
                        est_cost_usd=(
                            None
                            if spend.cost_status_for(trace.provider, trace.model_served)
                            == COST_UNKNOWN
                            else spend.cost_for(
                                trace.provider,
                                trace.model_served,
                                tokens_in,
                                tokens_out,
                                cache_read=cache_read_tokens,
                                cache_write=cache_write_tokens,
                            )
                        ),
                        cost_status=spend.cost_status_for(trace.provider, trace.model_served),
                        served_downgraded=trace.served_downgraded,
                        downgraded_from=trace.downgraded_from,
                        downgraded_to=trace.downgraded_to,
                        ask_id=spend.ask.ask_id if spend.ask is not None else "",
                        route_tier=spend.route_tier,
                        input_tokens_uncached=input_tokens_uncached,
                        cache_read_tokens=cache_read_tokens,
                        cache_write_tokens=cache_write_tokens,
                    )
                )
                written = True
            except Exception as exc:  # pragma: no cover - ledger must not 500 a good call
                # A served paid hop whose row is lost has only its hold left to
                # count against the caps. Keep it for this process lifetime
                # rather than let the spend vanish. No message: nothing from the
                # request belongs in this event.
                keep_hold = spend.holding and bool(trace.provider)
                if keep_hold:
                    log.error(
                        "usage_ledger_write_failed_hold_kept",
                        provider=trace.provider,
                        model=trace.model_served,
                        held_usd=spend.held_usd,
                        error_type=type(exc).__name__,
                    )
                else:
                    log.warning("usage_ledger_write_failed", error=str(exc))
            finally:
                # The row now carries this spend; the in-flight hold must go.
                if not keep_hold:
                    spend.release()
                if (
                    (status >= 400 or written)
                    and spend.route_tier == "escalated"
                    and spend.ask is not None
                ):
                    # Nothing served: the one escalation for this ask stays
                    # unused. Served and written: the ledger row counts it, so
                    # process memory holds only escalations still in flight.
                    release_escalation(spend.caller_id, spend.ask.ask_id, spend.route_role)

        def _record_failed_hop(hop: FailedHop) -> None:
            """A row of its own for a paid hop that failed before its first word.

            Raises when the row cannot be written: the guard then keeps the hold.
            """
            state_usage.record(
                UsageEvent(
                    identity=identity,
                    tier=tier,
                    api_key_id=caller.api_key_id,
                    model_requested=str(body.model or ""),
                    model_served=hop.model,
                    provider=hop.provider,
                    vault_key_id=hop.vault_key_id,
                    prompt_tokens=hop.prompt_tokens,
                    completion_tokens=hop.completion_tokens,
                    total_tokens=hop.total_tokens,
                    estimated=hop.estimated,
                    stream=True,
                    status=hop.status,
                    error_type=hop.error_type,
                    latency_ms=int((time.time() - started_at) * 1000),
                    service_id=caller_id,
                    route_role=spend.route_role or "",
                    est_cost_usd=hop.est_cost_usd,
                    cost_status=spend.cost_status_for(hop.provider, hop.model),
                    ask_id=spend.ask.ask_id if spend.ask is not None else "",
                    route_tier=spend.route_tier,
                    input_tokens_uncached=hop.input_tokens_uncached,
                    cache_read_tokens=hop.cache_read_tokens,
                    cache_write_tokens=hop.cache_write_tokens,
                )
            )

        spend.failed_hop_recorder = _record_failed_hop

        def _stamped(
            result: dict[str, Any],
            *,
            tokens_in: int | None = None,
            tokens_out: int | None = None,
            cache_read: int = 0,
            cache_write: int = 0,
        ) -> dict[str, Any]:
            return {
                **result,
                **spend.stamps(
                    provider=trace.provider,
                    model=trace.model_served,
                    tokens_in=tokens_in,
                    tokens_out=tokens_out,
                    cache_read=cache_read,
                    cache_write=cache_write,
                ),
            }

        try:
            spend.route_role = parse_route_role(body.role)
        except ValueError:
            trace.error_type = "openvault_unknown_role"
            _record_usage(status=422, total_tokens=0, estimated=False, stream=bool(body.stream))
            return JSONResponse(status_code=422, content=unknown_role_body(body.role))
        strict_requested = body.strict is True or strict_header_on(
            request.headers.get(STRICT_PIN_HEADER)
        )
        if spend.route_role is not None and (strict_requested or body.local_only is True):
            trace.error_type = "openvault_role_conflict"
            _record_usage(status=422, total_tokens=0, estimated=False, stream=bool(body.stream))
            flag = "strict" if strict_requested else "local_only"
            return JSONResponse(status_code=422, content=role_conflict_body(flag))
        if ask_budget_enabled():
            # COST-ROUTER-01: per-ask budget and one retry_heavier per ask.
            ask_refusal = bind_ask(
                request.headers,
                spend,
                state_usage,
                body_budget=(body.model_extra or {}).get(ASK_BUDGET_FIELD),
            )
            if ask_refusal is not None:
                ask_status, ask_body = ask_refusal
                trace.error_type = str(ask_body["error"]["type"])
                _record_usage(
                    status=ask_status, total_tokens=0, estimated=False, stream=bool(body.stream)
                )
                return JSONResponse(status_code=ask_status, content=ask_body)
            trace.route_tier = spend.route_tier
            trace.ask_id = spend.ask.ask_id if spend.ask is not None else ""

        payload = body.model_dump(exclude_none=True)
        # local_only and strict stay for the walk, which reads and then drops them.
        drop_gateway_fields(payload, keep_flags=True, ask_fields=ask_budget_enabled())
        requested_out, _present, _invalid = resolve_requested_budget(payload)
        token_block = spend.check_request_tokens(requested_out)
        if token_block is not None:
            trace.error_type = BUDGET_ERROR_TYPE
            _record_usage(status=402, total_tokens=0, estimated=False, stream=bool(body.stream))
            return JSONResponse(status_code=402, content=token_block.to_body())

        # Reserve request + (prompt + max_tokens) budget up front (denial-of-wallet guard).
        prompt_tokens = estimate_prompt_tokens(body.messages)
        max_tokens = body.max_tokens if body.max_tokens is not None else DEFAULT_MAX_OUTPUT_TOKENS
        # Reserve against what we will actually send, not what was asked for.
        # With an operator ceiling of 256, reserving a caller's 1,000,000 would
        # 429 them out of their own budget for tokens nobody could ever spend.
        for ceiling in (configured_ceiling(), spend.max_tokens_cap):
            if ceiling is not None:
                max_tokens = min(max_tokens, ceiling)
        if not slot.enter(limiter, identity, tier):
            # Fair share: this caller already has max_in_flight open. Other
            # callers are not touched, and no token budget was taken.
            trace.error_type = "rate_limited"
            _record_usage(
                status=429,
                total_tokens=0,
                estimated=False,
                stream=bool(body.stream),
                limited_by="in_flight",
            )
            return JSONResponse(
                status_code=429,
                content={
                    "error": {
                        "message": "too many concurrent requests for this caller; retry later",
                        "type": "rate_limited",
                        "limited_by": "in_flight",
                    },
                    **empty_stamps(),
                },
                headers={**limiter.headers_for(identity, tier=tier), "Retry-After": "1"},
            )
        decision = limiter.reserve(
            identity, tier=tier, prompt_tokens=prompt_tokens, max_tokens=max_tokens
        )
        if not decision.allowed:
            trace.error_type = "rate_limited"
            _record_usage(
                status=429,
                total_tokens=0,
                estimated=False,
                stream=bool(body.stream),
                limited_by=decision.limited_by,
            )
            return JSONResponse(
                status_code=429,
                content={
                    "error": {
                        "message": "FreeRoute token budget exceeded; retry later",
                        "type": "rate_limited",
                        "limited_by": decision.limited_by,
                    },
                    **empty_stamps(),
                },
                headers=decision.headers(),
            )
        if strict_header_on(request.headers.get(STRICT_PIN_HEADER)):
            payload["strict"] = True
        rate_headers = limiter.headers_for(identity, tier=tier)

        if body.stream:
            try:
                status, result = await prepare_chat_stream(
                    state_vault,
                    fallback,
                    payload,
                    trace=trace,
                    tenant=identity,
                    spend=spend,
                    caller_gone=request.is_disconnected,
                )
            except BaseException as exc:
                # Whatever raised, nothing may stay held: the token reservation is
                # settled, the row drops the spend hold, the caller slot goes back
                # in the outer finally and the key slot in the proxy's. The error
                # itself goes on as before.
                log.error("openvault_chat_stream_unhandled", error_type=type(exc).__name__)
                limiter.settle(
                    identity,
                    tier=tier,
                    reserved_tokens=decision.reserved_tokens,
                    actual_tokens=0,
                    reservation_id=decision.reservation_id,
                )
                trace.error_type = trace.error_type or type(exc).__name__
                _record_usage(status=500, total_tokens=0, estimated=False, stream=True)
                raise
            if isinstance(result, dict):
                limiter.settle(
                    identity,
                    tier=tier,
                    reserved_tokens=decision.reserved_tokens,
                    actual_tokens=0,
                    reservation_id=decision.reservation_id,
                )
                stamped_err = _stamped(result)
                _record_usage(status=status, total_tokens=0, estimated=False, stream=True)
                return JSONResponse(
                    status_code=status,
                    content=stamped_err,
                    headers=_chat_result_headers(limiter.headers_for(identity, tier=tier), trace),
                )

            # The caller's rate bucket settles from real usage only when the
            # client asked for it; otherwise it keeps the reservation. A paid hop
            # that holds a reservation was sent include_usage by the proxy, so
            # its frame is read whether or not the client asked.
            so = payload.get("stream_options")
            want_usage = (isinstance(so, dict) and bool(so.get("include_usage"))) or spend.holding

            release_caller = slot.hand_off()

            async def _stream() -> Any:
                # TestClient/ASGI can run generator cleanup more than once; settle
                # must be once-only or refunds stack and spent drops to ~0.
                # The capture always runs (OpenVault#190): the ledger row feeds
                # the provider's daily quota, and a usage frame the upstream sent
                # on its own (Groq's x_groq, OpenRouter) is what was really used.
                capture = SseUsageCapture()
                settled = False

                def _settle_once() -> None:
                    nonlocal settled
                    if settled:
                        return
                    settled = True
                    capture.finish()
                    measured = capture.total_tokens
                    limiter.settle(
                        identity,
                        tier=tier,
                        reserved_tokens=decision.reserved_tokens,
                        actual_tokens=(
                            measured
                            if want_usage and measured is not None
                            else decision.reserved_tokens
                        ),
                        reservation_id=decision.reservation_id,
                    )
                    # No usage frame at all: the row is the reservation, flagged,
                    # never a number we made up. A body that broke mid-way is a
                    # failed row (502), still billed at the reserved worst case.
                    broken = trace.error_type == UPSTREAM_STREAM_BROKEN
                    _record_usage(
                        status=502 if broken else status,
                        total_tokens=decision.reserved_tokens if measured is None else measured,
                        estimated=measured is None,
                        stream=True,
                        prompt_tokens_in=capture.prompt_tokens or 0,
                        completion_tokens_in=capture.completion_tokens or 0,
                        tokens_in=capture.prompt_tokens,
                        tokens_out=capture.completion_tokens,
                        # Cache reads and writes price differently from fresh
                        # input; the frame's split settles the hold exactly.
                        input_tokens_uncached=capture.input_tokens_uncached,
                        cache_read_tokens=capture.cache_read_tokens,
                        cache_write_tokens=capture.cache_write_tokens,
                    )

                try:
                    async for chunk in result:
                        capture.feed(chunk)
                        yield chunk
                finally:
                    try:
                        _settle_once()
                    finally:
                        release_caller()

            body_iter = _stream()
            # A client gone before the first chunk never starts the generator,
            # so its finally never runs. Collection frees the caller slot; the
            # proxy's ReleasingStream goes with it and frees the key slot.
            release_on_collect(body_iter, release_caller)
            return StreamingResponse(
                body_iter,
                status_code=status,
                media_type="text/event-stream",
                headers={
                    **_chat_result_headers(rate_headers, trace),
                    "Cache-Control": "no-cache",
                    "X-Accel-Buffering": "no",
                },
            )

        try:
            status, result = await chat_completions(
                state_vault, fallback, payload, trace=trace, tenant=identity, spend=spend
            )
        except VaultSealedError:
            limiter.settle(
                identity,
                tier=tier,
                reserved_tokens=decision.reserved_tokens,
                actual_tokens=0,
                reservation_id=decision.reservation_id,
            )
            trace.error_type = "openvault_vault_sealed"
            _record_usage(status=403, total_tokens=0, estimated=False, stream=False)
            return JSONResponse(
                status_code=403,
                content={
                    "error": {
                        "message": _VAULT_SEALED_DETAIL,
                        "type": "openvault_vault_sealed",
                    },
                    **empty_stamps(),
                },
                headers=rate_headers,
            )
        except Exception as exc:
            log.exception("openvault_chat_unhandled")
            limiter.settle(
                identity,
                tier=tier,
                reserved_tokens=decision.reserved_tokens,
                actual_tokens=0,
                reservation_id=decision.reservation_id,
            )
            trace.error_type = type(exc).__name__
            _record_usage(status=500, total_tokens=0, estimated=False, stream=False)
            return JSONResponse(
                status_code=500,
                content={
                    "error": {
                        "message": "OpenVault gateway error",
                        "type": type(exc).__name__,
                    },
                    **empty_stamps(),
                },
                headers=rate_headers,
            )
        # Refund the reservation down to actual usage (0 on upstream failure).
        measured = usage_total_tokens(result) if 200 <= status < 300 else 0
        actual = decision.reserved_tokens if measured is None else measured
        limiter.settle(
            identity,
            tier=tier,
            reserved_tokens=decision.reserved_tokens,
            actual_tokens=actual,
            reservation_id=decision.reservation_id,
        )
        usage_block = result.get("usage") if isinstance(result, dict) else None
        tokens_in, tokens_out = usage_pair(usage_block)
        uncached, cache_read, cache_write = usage_cache_counts(usage_block)
        if isinstance(result, dict):
            result = _stamped(
                result,
                tokens_in=tokens_in,
                tokens_out=tokens_out,
                cache_read=cache_read,
                cache_write=cache_write,
            )
        _record_usage(
            status=status,
            total_tokens=actual,
            estimated=measured is None,
            stream=False,
            prompt_tokens_in=int((usage_block or {}).get("prompt_tokens") or 0),
            completion_tokens_in=int((usage_block or {}).get("completion_tokens") or 0),
            tokens_in=tokens_in,
            tokens_out=tokens_out,
            input_tokens_uncached=uncached,
            cache_read_tokens=cache_read,
            cache_write_tokens=cache_write,
        )
        return JSONResponse(
            status_code=status,
            content=result,
            headers=_chat_result_headers(limiter.headers_for(identity, tier=tier), trace),
        )

    app_url = os.environ.get("OPENVAULT_APP_URL", "http://127.0.0.1:3010/")

    @app.get("/")
    def index() -> HTMLResponse:
        """Custody API root — send humans to the Next app on :3010."""
        return HTMLResponse(
            f"""<!doctype html><meta charset=utf-8>
<title>OpenVault</title>
<meta http-equiv="refresh" content="0;url={app_url}">
<body style="font-family:system-ui;background:#0c0c0e;color:#eee;padding:40px">
<p>OpenVault app → <a href="{app_url}">{app_url}</a></p>
<p style="opacity:.6">API health: <a href="/api/healthz">/api/healthz</a></p>
</body>"""
        )

    return app


def _chat_result_headers(rate_headers: dict[str, str], trace: HopTrace) -> dict[str, str]:
    """Rate-limit headers, the hop that actually served, and Retry-After on a park."""
    headers = {
        **rate_headers,
        **served_response_headers(
            provider=trace.provider,
            model=trace.model_served,
            served_local=trace.served_local,
        ),
        **downgrade_response_headers(
            downgraded=trace.served_downgraded,
            downgraded_from=trace.downgraded_from,
            downgraded_to=trace.downgraded_to,
        ),
        **output_cap_headers(tokens=trace.output_cap_tokens, source=trace.output_cap_source),
    }
    if trace.retry_after_s is not None:
        headers["Retry-After"] = str(trace.retry_after_s)
    if trace.route_tier:
        headers["X-OV-Route-Tier"] = trace.route_tier
    if trace.ask_id:
        headers["X-OV-Ask-Id"] = trace.ask_id
    if trace.tool_choice_asked:
        # The served hop cannot be forced to a tool: it was asked to use one.
        headers["X-OV-Tool-Choice"] = "asked"
    return headers


def run_console(
    *,
    host: str = "127.0.0.1",
    port: int = 5000,
    cortex_url: str | None = None,
    mock_health: bool = False,
    precheck_interval_s: float = 60.0,
) -> None:
    import uvicorn

    from openmw.openvault.dev_mode import dev_mode_requested, open_dev_vault
    from openmw.openvault.vault.system_plane import require_private_bind

    if cortex_url is None:
        cortex_url = cortex_base_url()
    host = require_private_bind(host)
    # OPENVAULT_DEV_MODE=1 only: loopback + no production marker, then a
    # throwaway vault that starts unsealed. Unset, the vault is the normal one.
    dev_vault = open_dev_vault(host) if dev_mode_requested() else None
    app = create_app(
        vault=dev_vault,
        cortex_url=cortex_url,
        mock_health=mock_health,
        precheck_interval_s=precheck_interval_s,
    )
    log.info("openvault_console_start", host=host, port=port, cortex_url=cortex_url)
    uvicorn.run(app, host=host, port=port, log_level="info", proxy_headers=False)
