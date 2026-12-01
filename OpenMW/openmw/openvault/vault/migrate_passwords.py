"""Move password-shaped KeyVault rows into SecretStore.

SITE_* / *_PASSWORD rows that already landed as ``provider=custom`` with an
empty base_url are not LLM hops. New ingest refuses them on ``POST /api/keys``;
this module repairs the rows that got in before that gate. Real custom LLM hops
(empty base_url but not password-shaped) stay keys.
"""

from __future__ import annotations

import threading
from typing import Any

import structlog

from openmw.openvault.vault.crypto import VaultCryptoError, VaultSealedError
from openmw.openvault.vault.free_keys_onboard import looks_like_site_password_key
from openmw.openvault.vault.secrets import SecretStore, SecretValidationError
from openmw.openvault.vault.store import KeyVault

log = structlog.get_logger()

#: The sweep runs only on an explicit operator action: the Vault page button
#: (with a confirm) or ``openvault secret migrate --yes``. Two at once could
#: still both write one label, so one sweep runs at a time.
_MIGRATE_LOCK = threading.Lock()


def _key_ref(key_id: str) -> str:
    return key_id[:8] if key_id else ""


def site_password_candidates(vault: KeyVault) -> dict[str, Any]:
    """What a sweep would touch. Reads labels only: no decrypt, works sealed."""
    active: list[dict[str, str]] = []
    inactive: list[dict[str, str]] = []
    for record in vault.list_keys():
        if not looks_like_site_password_key(
            label=record.label, provider=record.provider, base_url=record.base_url
        ):
            continue
        row = {"key_ref": _key_ref(record.id), "label": record.label}
        (active if record.lifecycle == "active" else inactive).append(row)
    return {
        "dry_run": True,
        "candidates": active,
        "inactive": inactive,
        "count": len(active),
    }


def migrate_site_password_keys(vault: KeyVault, secrets: SecretStore) -> dict[str, Any]:
    """Copy matching passwords into secrets, then delete those key rows.

    Fail closed when sealed: no decrypt, no silent skip that leaves hops.
    One sweep runs at a time in this process.

    A hop whose label already exists as an active password secret is deleted
    only when a stored secret holds the same password for the same account (a
    true duplicate). A different password or account under that label is a
    ``conflict``: the hop is kept
    and nothing is overwritten, so no password is lost. ``ok`` is False while a
    conflict or a failure remains.

    Only ``lifecycle == "active"`` hops migrate. A revoked, rotated or
    compromised hop is retained encrypted for audit and may hold a dead or
    leaked password; copying it would mint an ACTIVE secret under its label and
    deleting it would destroy the audit row. Those hops are never decrypted,
    never written, never deleted, and are counted as ``skipped_inactive``.

    ``remaining_site_keys`` still counts every password-shaped row left in
    KeyVault, so it now includes the ``skipped_inactive`` hops: ``ok`` can be
    True with ``remaining_site_keys > 0``. ``ok`` means "no failures", not "no
    rows left".
    """
    with _MIGRATE_LOCK:
        return _migrate(vault, secrets)


def _migrate(vault: KeyVault, secrets: SecretStore) -> dict[str, Any]:
    if vault.seal.is_sealed:
        raise VaultSealedError("vault is sealed; POST /api/vault/unseal with the passphrase first")

    existing = {
        row.label for row in secrets.list_secrets(kind="password") if row.lifecycle == "active"
    }
    migrated = 0
    already = 0
    failed = 0
    conflicts = 0
    skipped_inactive = 0
    refs: dict[str, list[str]] = {
        "moved_refs": [],
        "already_refs": [],
        "conflict_refs": [],
        "skipped_refs": [],
        "failed_refs": [],
    }
    for record in list(vault.list_keys()):
        if not looks_like_site_password_key(
            label=record.label,
            provider=record.provider,
            base_url=record.base_url,
        ):
            continue
        ref = _key_ref(record.id)
        if record.lifecycle != "active":
            skipped_inactive += 1
            refs["skipped_refs"].append(ref)
            log.info(
                "openvault_site_password_migrate_skipped_inactive",
                key_ref=ref,
                lifecycle=record.lifecycle,
            )
            continue
        try:
            password = vault.get_secret(record.id)
        except VaultSealedError:
            raise
        except VaultCryptoError:
            failed += 1
            refs["failed_refs"].append(ref)
            log.warning("openvault_site_password_migrate_decrypt_failed", key_ref=ref)
            continue
        if not password:
            failed += 1
            refs["failed_refs"].append(ref)
            log.warning("openvault_site_password_migrate_empty", key_ref=ref)
            continue
        # The hop is deleted only after a positive check: either this sweep just
        # wrote its password, or an active secret already holds the same password
        # for the same account. Anything else keeps the hop.
        match = (
            secrets.active_password_matches(record.label, password, account_id=record.account_id)
            if record.label in existing
            else None
        )
        if match is None:
            # No active password carries this label (it may have been revoked
            # since the sweep started), so write one.
            try:
                secrets.create_password(
                    label=record.label,
                    password=password,
                    account_id=record.account_id,
                )
            except SecretValidationError:
                failed += 1
                refs["failed_refs"].append(ref)
                log.warning("openvault_site_password_migrate_write_failed", key_ref=ref)
                continue
            existing.add(record.label)
            migrated += 1
            refs["moved_refs"].append(ref)
        elif match is False:
            conflicts += 1
            refs["conflict_refs"].append(ref)
            log.warning("openvault_site_password_migrate_conflict", key_ref=ref)
            continue
        else:
            already += 1
            refs["already_refs"].append(ref)
        if not vault.delete(record.id):
            failed += 1
            refs["failed_refs"].append(ref)
            log.warning("openvault_site_password_migrate_delete_failed", key_ref=ref)

    remaining = sum(
        1
        for record in vault.list_keys()
        if looks_like_site_password_key(
            label=record.label,
            provider=record.provider,
            base_url=record.base_url,
        )
    )
    log.info(
        "openvault_site_password_migrate",
        migrated=migrated,
        already_in_secrets=already,
        failed=failed,
        conflicts=conflicts,
        skipped_inactive=skipped_inactive,
        remaining_site_keys=remaining,
    )
    return {
        "ok": failed == 0 and conflicts == 0,
        "migrated": migrated,
        "already_in_secrets": already,
        "failed": failed,
        "conflicts": conflicts,
        "skipped_inactive": skipped_inactive,
        "remaining_site_keys": remaining,
        **refs,
    }
