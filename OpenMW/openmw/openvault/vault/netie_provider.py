"""NETIE_PROVIDER: who answers an Anthropic hop or key check.

One setting picks the endpoint. The rest of the path (DMS, Cortex, the route
walk, caps, the Messages translation) is the same code for all three:

  api         https://api.anthropic.com      the real API, unchanged
  mock        http://127.0.0.1:8790          fixture replay, one test key only
  claude-cli  http://127.0.0.1:8791          ``claude -p`` on a local plan login

``NETIE_PROVIDER_URL`` overrides the stand-in base and must be loopback, so a
key only ever goes to api.anthropic.com or to this machine, never to a stored
or remote base_url. A missing or unknown ``NETIE_PROVIDER`` refuses the hop
with a typed error that ends the walk. Nothing falls back to another provider.

The stand-ins stamp ``x-netie-provider`` on every answer and the real API
never does, so an answer from the wrong process is refused, not credited.
Provider selection lives here, apart from ``anthropic_messages`` (the
translator), so the key check and the gateway headers can use it without
importing the translator.
"""

from __future__ import annotations

import ipaddress
import os
from typing import Any
from urllib.parse import urlsplit

ANTHROPIC_API_BASE = "https://api.anthropic.com"
ANTHROPIC_VERSION = "2023-06-01"
NETIE_PROVIDERS: tuple[str, ...] = ("mock", "claude-cli", "api")
NETIE_PROVIDER_HEADER = "x-netie-provider"
_STANDIN_BASES: dict[str, str] = {
    "mock": "http://127.0.0.1:8790",
    "claude-cli": "http://127.0.0.1:8791",
}
NETIE_PROVIDER_INVALID = "openvault_netie_provider_invalid"
NETIE_PROVIDER_MISMATCH = "openvault_netie_provider_mismatch"


class NetieProviderError(RuntimeError):
    """NETIE_PROVIDER is missing, unknown, or points a stand-in off this machine."""


def netie_provider() -> str:
    """The configured provider. Raises ``NetieProviderError``; never guesses."""
    raw = os.environ.get("NETIE_PROVIDER")
    if raw is None or not raw.strip():
        raise NetieProviderError(
            "NETIE_PROVIDER is not set. Set it to mock, claude-cli or api "
            "(api is the real Anthropic API)."
        )
    value = raw.strip().lower()
    if value not in NETIE_PROVIDERS:
        raise NetieProviderError(
            f"NETIE_PROVIDER={raw.strip()!r} is not one of mock, claude-cli, api."
        )
    return value


def _require_loopback_base(base: str) -> str:
    parsed = urlsplit(base)
    host = (parsed.hostname or "").strip()
    loopback = host == "localhost"
    if not loopback:
        try:
            loopback = ipaddress.ip_address(host).is_loopback
        except ValueError:
            loopback = False
    if parsed.scheme not in ("http", "https") or not loopback:
        raise NetieProviderError(
            "NETIE_PROVIDER_URL must be an http(s) URL on loopback "
            "(127.0.0.1, ::1 or localhost); a key is never sent off this machine "
            "to a stand-in."
        )
    return base.rstrip("/")


def provider_base(provider: str) -> str:
    """API base for ``provider``: ``/v1/messages`` and ``/v1/models`` hang off it."""
    if provider == "api":
        return ANTHROPIC_API_BASE
    if provider not in _STANDIN_BASES:
        raise NetieProviderError(
            f"NETIE_PROVIDER={provider!r} is not one of mock, claude-cli, api."
        )
    override = os.environ.get("NETIE_PROVIDER_URL", "").strip()
    return _require_loopback_base(override or _STANDIN_BASES[provider])


def messages_url(provider: str) -> str:
    return f"{provider_base(provider)}/v1/messages"


def served_label(provider: str) -> str:
    """``served_provider`` for an Anthropic hop. Production keeps ``anthropic``."""
    return "anthropic" if provider == "api" else provider


def identity_mismatch(provider: str, headers: Any) -> str | None:
    """Why the answer did not come from ``provider``, or ``None`` when it did.

    The stand-ins stamp ``x-netie-provider``; the real API never does. A missing
    or different stamp means another process answered on that port, so the
    answer is refused instead of being credited to the wrong provider.
    """
    try:
        stamp = str(headers.get(NETIE_PROVIDER_HEADER) or "").strip().lower()
    except AttributeError:
        stamp = ""
    if provider == "api":
        return f"a {stamp} stand-in answered an api hop" if stamp else None
    if stamp != provider:
        return f"expected {provider}, the endpoint answered as {stamp or 'unstamped'}"
    return None


def provider_refusal(
    message: str, *, kind: str = NETIE_PROVIDER_INVALID
) -> tuple[int, dict[str, Any]]:
    """Typed refusal for a provider setting or identity problem. Ends the walk."""
    status = 500 if kind == NETIE_PROVIDER_INVALID else 502
    return status, {"error": {"message": message, "type": kind, "provider": "anthropic"}}
