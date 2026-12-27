"""Service-scoped CRUD on ``custody: "tenant"`` keys owned by that service.

HttpGuard admits a verified service Bearer on a narrow ``/api/keys`` surface
(see ``tenant_key_crud``). These helpers enforce the custody and ownership
bars inside the route handlers so a service never sees or mutates pooled,
admin, or another service's keys. Admin callers are unchanged.
"""

from __future__ import annotations

import re
from dataclasses import dataclass
from typing import Literal

from starlette.requests import Request

from openmw.openvault.vault.admin_token import ADMIN_HEADER, admin_token_matches
from openmw.openvault.vault.store import KeyRecord
from openmw.openvault.vault.trust import TrustStore, space_from_service_id

#: Exact collection path. List is GET; create is POST.
TENANT_KEYS_COLLECTION = "/api/keys"
#: One kid (uuid4 hex). PATCH update, DELETE remove.
_TENANT_KEY_ITEM = re.compile(r"\A/api/keys/[0-9a-f]{32}\Z")
#: Plaintext reveal for one owned kid. GET only.
_TENANT_KEY_SECRET = re.compile(r"\A/api/keys/[0-9a-f]{32}/secret\Z")

ERR_NOT_TENANT = "tenant_key_not_tenant"
ERR_NOT_OWNER = "tenant_key_not_owner"
ERR_CUSTODY_REQUIRED = "tenant_key_custody_required"

CallerKind = Literal["admin", "service"]


@dataclass(frozen=True)
class KeyCrudCaller:
    """Who HttpGuard already admitted onto a tenant-key CRUD path."""

    kind: CallerKind
    service_id: str = ""


def tenant_key_crud(method: str, path: str) -> bool:
    """True for the service-Bearer ``/api/keys`` CRUD surface only.

    Exact ``GET``/``POST`` ``/api/keys``. ``PATCH``/``DELETE`` on one kid.
    ``GET`` ``/api/keys/{kid}/secret``. Near paths (leases, owner, quota,
    cards, revoke, rotate, trailing slash, uppercase hex) stay on the admin
    gate.
    """
    verb = method.upper()
    if path == TENANT_KEYS_COLLECTION:
        return verb in {"GET", "POST"}
    if _TENANT_KEY_ITEM.fullmatch(path) is not None:
        return verb in {"PATCH", "DELETE"}
    if _TENANT_KEY_SECRET.fullmatch(path) is not None:
        return verb == "GET"
    return False


def presented_service_bearer(request: Request) -> str:
    """Authorization Bearer value, or empty. ``X-API-Key`` is not this credential."""
    authorization = request.headers.get("authorization") or ""
    scheme, _, token = authorization.partition(" ")
    if scheme.lower() != "bearer":
        return ""
    return token.strip()


def resolve_key_crud_caller(request: Request) -> KeyCrudCaller | None:
    """Admin header wins; else a Bearer that ``service_id_for_active_bearer`` accepts.

    Returns None when neither credential verifies. Does not log the bearer.
    """
    presented = (request.headers.get(ADMIN_HEADER) or "").strip()
    if presented and admin_token_matches(presented):
        return KeyCrudCaller("admin")
    token = presented_service_bearer(request)
    if not token:
        return None
    seal = getattr(request.app.state, "seal", None)
    service_id = TrustStore(seal=seal).service_id_for_active_bearer(token)
    if not service_id:
        return None
    return KeyCrudCaller("service", service_id)


def service_owns_tenant_key(record: KeyRecord, service_id: str) -> str:
    """Empty when ``service_id`` may manage ``record``; else a named refuse code.

    The kid must be ``custody == "tenant"`` and ``owner_service_id`` must equal
    the verified service. Pooled, unbound, and other-service kids are refused.
    """
    owner = (service_id or "").strip()
    if not owner:
        return ERR_NOT_OWNER
    if record.custody != "tenant":
        return ERR_NOT_TENANT
    if (record.owner_service_id or "").strip() != owner:
        return ERR_NOT_OWNER
    return ""


def owner_space_for_service(service_id: str) -> str | None:
    """Space derived from a canonical ``dms:<space>`` id, else None."""
    space = space_from_service_id(service_id)
    return space or None


__all__ = [
    "ERR_CUSTODY_REQUIRED",
    "ERR_NOT_OWNER",
    "ERR_NOT_TENANT",
    "TENANT_KEYS_COLLECTION",
    "KeyCrudCaller",
    "owner_space_for_service",
    "presented_service_bearer",
    "resolve_key_crud_caller",
    "service_owns_tenant_key",
    "tenant_key_crud",
]
