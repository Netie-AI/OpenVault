"""Binding a vault ticket to one site: the host a saved item may be filled into.

Section 6 of the Secure box contract (``/work/context/SECURE_BOX_API.md``): ``POST
/api/consumer/tickets`` takes an optional ``"site"``. When given, redeem succeeds only if the
item's saved host equals it exactly; a lookalike host (``example.com.evil.test``,
``examp1e.com``) is a different string and so never matches. Per the contract's "Words"
section, a site is a host name, lower case, no scheme, no port, no path, and IDN hosts are
compared in punycode (ASCII).

This module holds only the comparison. The ticket row and the refusal path are in
``vault_items.py``, which is the one place a value leaves.
"""

from __future__ import annotations

from urllib.parse import urlsplit

from openmw.openvault.vault.service_catalog import is_host

#: The wire ``why`` for a bound ticket whose site no longer matches the item.
SITE_MISMATCH = "site_mismatch"


def normalize_site(value: object) -> str:
    """A bare host, lower case, in punycode. Empty when it is not a plain host at all.

    No scheme, no userinfo, no port, no path: a caller that sends ``https://x.example`` or
    ``x.example:443`` meant a URL, not a site, and gets refused rather than silently trimmed.
    This is what a ``site`` on the wire (a ticket request, a request_secret call) must already
    look like, per the contract's "Words" section.
    """
    text = str(value or "").strip()
    if not text or any(c in text for c in ("://", "/", "@", "?", "#", ":")):
        return ""
    return _ascii_host(text)


def host_of(value: object) -> str:
    """The host of a saved address, whether it was typed as a bare host or a full URL.

    An item's saved ``site``/``host`` field may be either, depending on what the person or the
    secure box typed in when the item was added. Both are reduced to the same normal form so
    they compare the same way ``normalize_site`` does for the ticket's requested site.
    """
    text = str(value or "").strip()
    if "://" in text:
        try:
            text = urlsplit(text).hostname or ""
        except ValueError:
            return ""
    elif any(c in text for c in ("/", "@", "?", "#")):
        return ""
    return _ascii_host(text)


def _ascii_host(host: str) -> str:
    host = host.rstrip(".").lower()
    if ":" in host:  # a port, with no scheme in front of it to have carried it separately
        return ""
    if not host.isascii():
        try:
            host = host.encode("idna").decode("ascii")
        except UnicodeError:
            return ""
    return host if is_host(host) else ""


def site_matches(saved: object, requested: object) -> bool:
    """Exact match only, after both sides are brought to the same normal form.

    ``example.com`` does not match ``example.com.evil.test`` or ``examp1e.com``: both are
    simply a different string once normalized, with no partial or suffix comparison anywhere.
    """
    a, b = host_of(saved), normalize_site(requested)
    return bool(a) and a == b
