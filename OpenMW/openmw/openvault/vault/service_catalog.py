"""Services a person can add to the vault, and the one small test each of them gets.

A service says which fields it needs, which of them are secret, where a person finds
the key, and how to try it. AI providers come from ``PROVIDER_CATALOG`` and are tested by
``key_add`` (one token of chat), or by a models list where that is the provider's own
authenticated read (Anthropic). Everything else is one GET, or one IMAP sign-in, to the
service's own address. Certificates are always checked and no redirect is followed.

A test answers in one plain sentence. What the service said back is never repeated, logged
or stored: it can hold what was sent.
"""

from __future__ import annotations

import contextlib
import imaplib
import re
import ssl
from collections.abc import Callable, Mapping
from dataclasses import dataclass, field

import httpx
import structlog

from openmw.openvault.vault.providers import PROVIDER_CATALOG, ProviderSpec, get_provider

log = structlog.get_logger()

TIMEOUT_S = 20.0
#: Names different callers use for the same field.
ALIASES: dict[str, tuple[str, ...]] = {
    "user": ("user", "username", "email", "account", "imap_user"),
    "password": ("password", "app_password", "pass"),
    "host": ("host", "imap_host", "server"),
    "port": ("port", "imap_port"),
    "key": ("key", "token", "api_key", "secret"),
}
_HOST = re.compile(r"(?=.{1,253}\Z)[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9-]+)*")


def is_host(name: str) -> bool:
    return _HOST.fullmatch(name) is not None


@dataclass(frozen=True)
class Field:
    id: str
    label: str
    secret: bool = False
    hint: str = ""
    optional: bool = False


@dataclass(frozen=True)
class Service:
    """``kind``: ``ai`` is spent by OpenVault. ``key`` and ``signin`` may be released."""

    id: str
    name: str
    kind: str
    fields: tuple[Field, ...]
    steps: tuple[str, ...] = ()
    link: str = ""
    url: str = ""
    header: str = "Authorization"
    scheme: str = "Bearer "
    patterns: Mapping[str, str] = field(default_factory=dict)

    def to_dict(self) -> dict[str, object]:
        return {
            "id": self.id,
            "name": self.name,
            "kind": self.kind,
            "fields": [
                {
                    "id": f.id,
                    "label": f.label,
                    "secret": f.secret,
                    "hint": f.hint,
                    "optional": f.optional,
                }
                for f in self.fields
            ],
            "steps": list(self.steps),
            "link": self.link,
            "tested": self.id in {"mail"} or self.kind == "ai" or bool(self.url),
        }


@dataclass(frozen=True)
class Tried:
    """``ok`` True or False when the service answered, None when it could not be asked."""

    ok: bool | None
    text: str


KEY = Field("key", "Key", secret=True)

_OWN: tuple[Service, ...] = (
    Service(
        "mail",
        "Mailbox",
        "signin",
        (
            Field("user", "Email address"),
            Field("password", "App password", secret=True, hint="not your normal password"),
            Field("host", "Mail server", hint="for Gmail: imap.gmail.com"),
            Field("port", "Port", hint="993", optional=True),
        ),
        (
            "Turn on 2-step sign-in for the mailbox.",
            "Open the account's security page and make an app password.",
            "Copy it and paste it here.",
        ),
    ),
    Service(
        "hubspot",
        "HubSpot",
        "key",
        (KEY,),
        (
            "In HubSpot open Settings, Integrations, Private apps.",
            "Make an app that can only read, then copy its access token.",
        ),
        "https://app.hubspot.com/",
        "https://api.hubapi.com/crm/v3/objects/companies?limit=1",
    ),
    Service(
        "stripe",
        "Stripe",
        "key",
        (KEY,),
        (
            "In Stripe open Developers, API keys.",
            "Make a restricted key with Read for customers and invoices only.",
        ),
        "https://dashboard.stripe.com/apikeys",
        "https://api.stripe.com/v1/customers?limit=1",
    ),
    Service(
        "shopify",
        "Shopify",
        "key",
        (Field("shop", "Shop name", hint="the part before .myshopify.com"), KEY),
        (
            "In Shopify admin open Settings, Apps, Develop apps.",
            "Make an app that can only read, then copy its Admin API access token.",
        ),
        url="https://{shop}.myshopify.com/admin/api/2026-10/shop.json",
        header="X-Shopify-Access-Token",
        scheme="",
        patterns={"shop": r"[a-z0-9][a-z0-9-]{0,59}"},
    ),
    Service(
        "airtable",
        "Airtable",
        "key",
        (KEY, Field("base", "Base id", hint="starts with app", optional=True)),
        (
            "In Airtable open Builder hub, Personal access tokens.",
            "Make a token that can only read records of one base.",
        ),
        "https://airtable.com/create/tokens",
        "https://api.airtable.com/v0/meta/whoami",
    ),
    Service(
        "github",
        "GitHub",
        "key",
        (KEY, Field("owner", "Organisation or user", optional=True)),
        (
            "In GitHub open Settings, Developer settings, Fine-grained tokens.",
            "Make a token with read-only access.",
        ),
        "https://github.com/settings/personal-access-tokens",
        "https://api.github.com/user",
    ),
    Service(
        "website",
        "A website sign-in",
        "signin",
        (
            Field("user", "User name or email"),
            Field("password", "Password", secret=True),
            Field("site", "Web address", hint="https://", optional=True),
        ),
    ),
    Service("other", "Something else", "key", (KEY, Field("site", "Web address", optional=True))),
)

#: Runtimes on this computer. They have no key to add.
_NOT_HERE = frozenset({"cortex", "litellm", "ollama", "local_qwen"})


def _ai(spec: ProviderSpec) -> Service:
    steps = (f"Open {spec.name}, make a key, copy it and paste it here.",)
    return Service(spec.id, spec.name, "ai", (KEY,), steps, spec.register_url)


def services() -> tuple[Service, ...]:
    """What the Add button offers: AI providers that can be tested, then everything else."""
    ai = [
        _ai(spec)
        for spec in PROVIDER_CATALOG
        if spec.id not in _NOT_HERE and spec.tier != "local" and spec.chat_models
    ]
    return (*ai, *_OWN)


def get_service(service_id: str) -> Service | None:
    return next((s for s in services() if s.id == service_id), None)


def pick(fields: Mapping[str, object], name: str) -> str:
    """The value of a field under any of the names callers use for it."""
    for alias in ALIASES.get(name, (name,)):
        value = fields.get(alias)
        if value not in (None, ""):
            return str(value)
    return ""


def _shape_problem(service: Service, fields: Mapping[str, object]) -> str:
    for f in service.fields:
        value = pick(fields, f.id)
        if not value and not f.optional:
            return f"{f.label} is missing."
        rule = service.patterns.get(f.id)
        if value and rule and re.fullmatch(rule, value) is None:
            return f"{f.label} does not look right."
    return ""


def shape_problem(service_id: str, fields: Mapping[str, object]) -> str:
    """A sentence when a needed field is missing or malformed, else empty. Never with a value."""
    service = get_service(service_id)
    return "" if service is None else _shape_problem(service, fields)


ImapOpen = Callable[[str, int], imaplib.IMAP4]


def _imap(host: str, port: int) -> imaplib.IMAP4:
    if port == 143:  # begins in the open, so the lock goes on before anything is sent
        box = imaplib.IMAP4(host, port, timeout=TIMEOUT_S)
        box.starttls(ssl_context=ssl.create_default_context())
        return box
    return imaplib.IMAP4_SSL(
        host, port, ssl_context=ssl.create_default_context(), timeout=TIMEOUT_S
    )


def _try_mail(fields: Mapping[str, object], open_imap: ImapOpen) -> Tried:
    host, port = pick(fields, "host"), pick(fields, "port") or "993"
    if _HOST.fullmatch(host) is None:
        return Tried(False, "The mail server name does not look right.")
    if re.fullmatch(r"[0-9]{1,5}", port) is None or not 0 < int(port) < 65536:
        return Tried(False, "The port does not look right.")
    if re.search(r"[\x00-\x1f\x7f]", pick(fields, "user") + pick(fields, "password")):
        return Tried(False, "The address or password has a line break in it. Type it again.")
    try:
        box = open_imap(host, int(port))
    except ssl.SSLCertVerificationError:
        return Tried(False, "The mail server's certificate could not be checked. Nothing was sent.")
    except (OSError, imaplib.IMAP4.error):
        return Tried(None, "The mail server did not answer. Check its name, then try again.")
    try:
        box.login(pick(fields, "user"), pick(fields, "password"))
        return Tried(True, "The mailbox let us in.")
    except (imaplib.IMAP4.error, UnicodeEncodeError):
        # The server's own words can repeat the sign-in line, so they go nowhere.
        return Tried(False, "The mail server did not accept this address and app password.")
    except OSError:
        return Tried(None, "The mail server stopped answering. Try again.")
    finally:
        with contextlib.suppress(OSError, imaplib.IMAP4.error):
            box.logout()


def _try_http(name: str, url: str, headers: dict[str, str], client: httpx.Client | None) -> Tried:
    http = client or httpx.Client(timeout=TIMEOUT_S, follow_redirects=False, trust_env=False)
    try:
        # Status only. The body is never read into a message or a log line.
        code = http.get(url, headers=headers).status_code
    except (httpx.HTTPError, ValueError, UnicodeError):
        return Tried(None, f"{name} did not answer. Check the internet, then try again.")
    finally:
        if client is None:
            http.close()
    if 200 <= code < 300:
        return Tried(True, f"{name} accepted it.")
    if code == 401:
        return Tried(False, f"{name} did not accept this key. Copy it again in full.")
    if code == 403:
        return Tried(False, f"{name} knows this key, but it may not read. Add read access for it.")
    if code == 429:
        return Tried(None, f"{name} asks to slow down. Try again in a few minutes.")
    if code < 500:
        return Tried(False, f"{name} answered with error {code}.")
    return Tried(None, f"{name} has a problem just now ({code}). Try again later.")


def try_service(
    service_id: str,
    fields: Mapping[str, object],
    *,
    client: httpx.Client | None = None,
    open_imap: ImapOpen = _imap,
) -> Tried:
    """One small real call. ``ok`` is None when there is nothing to ask, or nobody answered."""
    service = get_service(service_id)
    if service is None:
        return Tried(None, "Not tested: there is no test for this service.")
    problem = _shape_problem(service, fields)
    if problem:
        return Tried(False, problem)
    key = pick(fields, "key")
    if service.id == "mail":
        tried = _try_mail(fields, open_imap)
    elif service.id == "anthropic":
        spec = get_provider("anthropic")
        assert spec is not None
        headers = {"x-api-key": key, "anthropic-version": "2023-06-01"}
        # ``gateway`` is the saved row's own address. A form cannot set it.
        base = (pick(fields, "gateway") or spec.base_url).rstrip("/")
        tried = _try_http(service.name, f"{base}/v1/models", headers, client)
    elif service.url:
        if re.fullmatch(r"[\x21-\x7e]{8,500}", key) is None:
            return Tried(False, "Key does not look right.")
        url = service.url.format(**{name: pick(fields, name) for name in service.patterns})
        headers = {service.header: f"{service.scheme}{key}", "User-Agent": "openvault-key-test"}
        tried = _try_http(service.name, url, headers, client)
    else:
        return Tried(None, "Not tested: there is no test for this one.")
    log.info("vault_service_tried", service=service.id, ok=tried.ok)
    return tried
