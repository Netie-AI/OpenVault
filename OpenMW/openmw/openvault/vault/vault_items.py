"""One simple view over the one vault: what is saved, who may use it, and each use.

This is not a second store. A provider key stays a row in ``keys`` and a sign-in stays a
row in ``secrets``, sealed with the one master key. The tables here hold no secret:

* ``vault_items``: a steady id for a saved thing. Replacing a sign-in makes a new ``secrets``
  row (the old one is kept as ``rotated``, as always) and the item points at the new one, so
  a reference an app keeps does not break.
* ``vault_apps``: an app on this machine that was let in, with the SHA-256 of its own token.
* ``vault_item_grants``: this app, for this helper of the app, for this service, until this day.
* ``vault_tickets``: one release. Only its SHA-256 is kept. It works once, for 60 seconds,
  for the app that asked.
* ``vault_item_uses``: who used what, when, and what was refused.

A value leaves in one place only, :meth:`VaultItems.redeem`: ticket burned, use written, audit
line written, then the fields. A card, an identity number, a recovery code set, a TOTP seed and
an AI key are never released. An AI key is spent by OpenVault itself through FreeRoute.

The helper name is what the app says. OpenVault can tell apps apart by their token; it cannot
see inside one. See docs/SECRETS_CUSTODY.md section 7.
"""

from __future__ import annotations

import contextlib
import hashlib
import re
import secrets as token_source
import sqlite3
import time
import unicodedata
import uuid
from collections.abc import Callable, Iterator, Mapping, Sequence
from dataclasses import dataclass
from dataclasses import replace as with_changes
from datetime import date, datetime, timedelta
from typing import Any, cast
from urllib.parse import urlsplit

import httpx
import structlog

from openmw.openvault.vault import service_catalog
from openmw.openvault.vault.crypto import VaultSealedError
from openmw.openvault.vault.key_add import add_tested_key, key_fingerprint, probe_catalog_chat
from openmw.openvault.vault.providers import ProviderSpec, get_provider
from openmw.openvault.vault.secrets import (
    SecretChangedError,
    SecretStore,
    SecretValidationError,
)
from openmw.openvault.vault.service_catalog import Service, Tried, pick
from openmw.openvault.vault.site_binding import SITE_MISMATCH, normalize_site, site_matches
from openmw.openvault.vault.store import KeyRole, KeyVault, ProviderKind

log = structlog.get_logger()

TOKEN_PREFIX = "ovc_"
TICKET_PREFIX = "ovt_"
TICKET_S = 60
MAX_FIELDS = 24
MAX_FIELD_CHARS = 8000
MAX_DAYS = 3660
OWNER = ""  # the person on OpenVault's own page

SEALED = "The vault is locked. Unlock it, then try again."
UNKNOWN = "That is not in the vault any more."
_NAME = re.compile(r"\w[\w ._:@-]{0,79}")
_SERVICE = re.compile(r"[a-z0-9][a-z0-9_-]{0,39}")
_FIELD = re.compile(r"[a-z][a-z0-9_]{0,39}")
_SECRET_KINDS = {
    "password": "signin",
    "service": "key",
    "payment_card": "card",
    "identity": "identity",
    "totp": "codes",
    "recovery_codes": "codes",
}
_KIND_SERVICE = {
    "password": "website",
    "payment_card": "card",
    "identity": "identity",
    "totp": "codes",
    "recovery_codes": "codes",
}
_KIND_NAME = {"card": "Card", "identity": "Identity number", "codes": "Sign-in codes"}
_RELEASED = frozenset({"signin", "key"})
_KEEP_SPACES = frozenset({"password", "pass"})
#: Where a saved secret goes. When one of these changes, the secret is typed again.
_PLACES = ("host", "port", "site", "shop", "base", "url")
_ONE_LINE = frozenset({"user", "username", "email", "account", "imap_user", "password",
                       "app_password", "pass", "host", "imap_host", "server", "port",
                       "imap_port", "site", "shop", "base", "url"})  # fmt: skip

AuditFn = Callable[[dict[str, Any]], None]


class ItemError(ValueError):
    """One plain sentence and a short reason. Never holds a value a caller sent."""

    def __init__(self, text: str, status: int = 422, why: str = "refused") -> None:
        super().__init__(text)
        self.text = text
        self.status = status
        self.why = why


@dataclass(frozen=True)
class App:
    id: str
    name: str


@dataclass(frozen=True)
class _Live:
    """An item joined with the row that holds it now."""

    id: str
    store: str
    row_id: str
    service: str
    app_id: str
    kind: str
    label: str
    account: str
    site: str
    last4: str
    tested_at: float | None
    tested: str
    added_at: float


_SCHEMA = """
CREATE TABLE IF NOT EXISTS vault_items (
  id TEXT PRIMARY KEY, store TEXT NOT NULL, row_id TEXT NOT NULL, service TEXT NOT NULL,
  app_id TEXT NOT NULL DEFAULT '', last4 TEXT NOT NULL DEFAULT '', tested_at REAL,
  tested TEXT NOT NULL DEFAULT '', added_at REAL NOT NULL);
CREATE UNIQUE INDEX IF NOT EXISTS idx_vault_items_row ON vault_items(store, row_id);
CREATE TABLE IF NOT EXISTS vault_apps (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, token_sha256 TEXT NOT NULL UNIQUE,
  created_at REAL NOT NULL, ended_at REAL);
CREATE TABLE IF NOT EXISTS vault_item_grants (
  id TEXT PRIMARY KEY, item_id TEXT NOT NULL, app_id TEXT NOT NULL, helper TEXT NOT NULL,
  service TEXT NOT NULL, until_day TEXT, until_at REAL, created_at REAL NOT NULL, ended_at REAL);
CREATE INDEX IF NOT EXISTS idx_vault_grants_item ON vault_item_grants(item_id);
CREATE TABLE IF NOT EXISTS vault_tickets (
  digest TEXT PRIMARY KEY, item_id TEXT NOT NULL, app_id TEXT NOT NULL, grant_id TEXT NOT NULL,
  helper TEXT NOT NULL, service TEXT NOT NULL, why TEXT NOT NULL, expires_at REAL NOT NULL,
  spent_at REAL, site TEXT NOT NULL DEFAULT '');
CREATE TABLE IF NOT EXISTS vault_item_uses (
  n INTEGER PRIMARY KEY AUTOINCREMENT, at REAL NOT NULL, item_id TEXT NOT NULL,
  label TEXT NOT NULL, service TEXT NOT NULL, app_id TEXT NOT NULL, app TEXT NOT NULL,
  helper TEXT NOT NULL, why TEXT NOT NULL, result TEXT NOT NULL,
  for_app TEXT NOT NULL DEFAULT '');
CREATE INDEX IF NOT EXISTS idx_vault_uses_item ON vault_item_uses(item_id, n);
"""


def _digest(token: str) -> str:
    return hashlib.sha256(token.encode("utf-8", "replace")).hexdigest()


def _text(value: object, what: str, limit: int) -> str:
    text = " ".join(str(value or "").split()) if isinstance(value, str) else ""
    if not text or len(text) > limit or not text.isprintable():
        raise ItemError(f"Please give {what}.")
    return text


def clean_name(value: object, what: str = "the helper's name") -> str:
    text = " ".join(str(value or "").split())
    if _NAME.fullmatch(text) is None:
        raise ItemError(f"Please give {what}, in plain letters and numbers.")
    scripts = {unicodedata.name(c, "").split(" ")[0] for c in text if c.isalpha()}
    if len(scripts & {"LATIN", "CYRILLIC", "GREEK"}) > 1:  # letters that only look like others
        raise ItemError(f"Please give {what} in the letters of one alphabet.")
    return text


def clean_fields(raw: object) -> dict[str, object]:
    """Field names are checked, values are only bounded. A refusal names no value."""
    if not isinstance(raw, Mapping) or not raw or len(raw) > MAX_FIELDS:
        raise ItemError("There is nothing to save.")
    out: dict[str, object] = {}
    for name, value in raw.items():
        if not isinstance(name, str) or _FIELD.fullmatch(name) is None:
            raise ItemError("One of the fields has a name that cannot be used.")
        if isinstance(value, str):
            if len(value) > MAX_FIELD_CHARS:
                raise ItemError(f"The field {name} is too long.")
            # A chosen password may start or end with a space. A pasted line end is an accident.
            value = value.strip("\r\n") if name in _KEEP_SPACES else value.strip()
            if name in _ONE_LINE and re.search(r"[\x00-\x1f\x7f]", value):
                raise ItemError(f"The field {name} has a line break in it. Type it again.")
        elif not isinstance(value, bool | int):
            raise ItemError(f"The field {name} is not text.")
        if value != "":
            out[name] = value
    if any(re.fullmatch(r"cvv2?|cvc2?|security_code|card_number|pan", n) for n in out):
        raise ItemError("A card is added on OpenVault's own page, and its CVV is never kept.")
    if not out:
        raise ItemError("There is nothing to save.")
    if len({_one_name(k) for k in out}) != len(out):
        # Which of the two would be used is not something to guess about a secret.
        raise ItemError("One thing was given under two names. Give it once.")
    return out


def _one_name(field: str) -> str:
    """``pass``, ``app_password`` and ``password`` are one thing, and so are the other aliases."""
    known = service_catalog.ALIASES
    return next((name for name, aliases in known.items() if field in aliases), field)


def last_four(service: Service | None, fields: Mapping[str, object]) -> str:
    """The end of a long machine-made key. A password a person chose shows nothing at all."""
    if service is not None and service.id == "website":
        return ""
    made = pick(fields, "key") or pick(fields, "password")
    made = "".join(made.split())
    return made[-4:] if len(made) >= 16 else ""


def _look(name: str) -> str:
    return unicodedata.normalize("NFKC", name).casefold()


def _until(day: object) -> tuple[str | None, float | None]:
    if day in (None, ""):
        return None, None
    try:
        when = date.fromisoformat(str(day))
    except ValueError:
        raise ItemError("Please give the last day as year-month-day.") from None
    today = date.today()
    if when < today:
        raise ItemError("That day has already passed.")
    if when > today + timedelta(days=MAX_DAYS):
        raise ItemError("That day is too far away.")
    return when.isoformat(), _day_end(when)


def _day_end(day: date) -> float:
    return datetime.combine(day + timedelta(days=1), datetime.min.time()).timestamp()


def _place(fields: Mapping[str, object]) -> str:
    """The host name only, and only when it is one: people paste secrets into the wrong box."""
    site = pick(fields, "site")
    with contextlib.suppress(ValueError):
        name = pick(fields, "host") or (urlsplit(site).hostname if "://" in site else "") or ""
        if "." in name and service_catalog.is_host(name):
            return name
    return ""


def _bind_site(site: object) -> str:
    """Empty when none was asked for. A site that was given but does not parse is refused."""
    if site in (None, ""):
        return ""
    normalized = normalize_site(site)
    if not normalized:
        raise ItemError(
            "Please give the site as a plain host name, with no scheme or path.", 422, "site"
        )
    return normalized


class VaultItems:
    def __init__(
        self,
        vault: KeyVault,
        secrets: SecretStore,
        *,
        audit: AuditFn,
        client: httpx.Client | None = None,
        try_service: Callable[..., Tried] = service_catalog.try_service,
    ) -> None:
        self._vault = vault
        self._secrets = secrets
        self._audit = audit
        self._client = client
        self._try = try_service
        with self._db() as db:
            db.executescript(_SCHEMA)
        with self._db(write=True) as db:
            cols = {row["name"] for row in db.execute("PRAGMA table_info(vault_tickets)")}
            if "site" not in cols:
                db.execute("ALTER TABLE vault_tickets ADD COLUMN site TEXT NOT NULL DEFAULT ''")

    @contextlib.contextmanager
    def _db(self, *, write: bool = False) -> Iterator[sqlite3.Connection]:
        db = sqlite3.connect(str(self._vault.db_path), timeout=20, isolation_level=None)
        db.row_factory = sqlite3.Row
        try:
            if write:
                db.execute("BEGIN IMMEDIATE")
            try:
                yield db
            except BaseException:
                if write:
                    db.execute("ROLLBACK")
                raise
            if write:
                db.execute("COMMIT")
        finally:
            db.close()

    def require_open(self) -> None:
        if self._vault.seal.is_sealed:
            raise ItemError(SEALED, 423, "sealed")

    # -- apps -----------------------------------------------------------------

    def let_in(self, name: str) -> tuple[str, str]:
        """A new app and its token. The token is returned once and only its hash is kept."""
        asked = clean = clean_name(name, "the app's name")
        app_id, token = uuid.uuid4().hex, TOKEN_PREFIX + token_source.token_urlsafe(32)
        with self._db(write=True) as db:
            used = {
                _look(r["name"])
                for r in db.execute("SELECT name FROM vault_apps WHERE ended_at IS NULL")
            }
            n = 2
            while _look(clean) in used:  # two apps of one name could not be told apart on the page
                clean, n = f"{asked[:70]} {n}", n + 1
            db.execute(
                "INSERT INTO vault_apps VALUES (?, ?, ?, ?, NULL)",
                (app_id, clean, _digest(token), time.time()),
            )
        return app_id, token

    def app_for(self, token: str) -> App | None:
        """The app this token belongs to. The lookup is by hash, so timing says nothing about it."""
        if not token.startswith(TOKEN_PREFIX):
            return None
        with self._db() as db:
            row = db.execute(
                "SELECT id, name FROM vault_apps WHERE token_sha256 = ? AND ended_at IS NULL",
                (_digest(token),),
            ).fetchone()
        return App(row["id"], row["name"]) if row else None

    def apps(self) -> list[dict[str, Any]]:
        with self._db() as db:
            rows = db.execute(
                "SELECT a.id, a.name, a.created_at, (SELECT MAX(at) FROM vault_item_uses u"
                " WHERE u.app_id = a.id AND u.result = 'used') AS last_used_at"
                " FROM vault_apps a WHERE a.ended_at IS NULL ORDER BY a.created_at"
            ).fetchall()
        return [dict(r) for r in rows]

    def shut_out(self, app_id: str) -> None:
        """The app's token stops working now, and everything it was allowed ends with it."""
        now = time.time()
        with self._db(write=True) as db:
            row = db.execute(
                "UPDATE vault_apps SET ended_at = ? WHERE id = ? AND ended_at IS NULL",
                (now, app_id),
            )
            if not row.rowcount:
                raise ItemError("That app is not on the list any more.", 404, "unknown")
            db.execute(
                "UPDATE vault_item_grants SET ended_at = ? WHERE app_id = ? AND ended_at IS NULL",
                (now, app_id),
            )

    # -- reading --------------------------------------------------------------

    def _catch_up(self, db: sqlite3.Connection) -> None:
        """Rows that other pages added get an item, and an item follows a rotated row."""
        for store, kind in (("keys", "provider"), ("secrets", "kind")):
            follow = db.execute(
                f"SELECT i.id, r.replaced_by FROM vault_items i JOIN {store} r ON r.id = i.row_id"
                f" JOIN {store} n ON n.id = r.replaced_by"
                " WHERE i.store = ? AND r.lifecycle = 'rotated'",
                (store,),
            ).fetchall()
            for row in follow:
                # The new row may have been given an item of its own by an earlier read.
                db.execute(
                    "DELETE FROM vault_items WHERE store = ? AND row_id = ?",
                    (store, row["replaced_by"]),
                )
                db.execute(
                    "UPDATE vault_items SET row_id = ?, last4 = '', tested_at = NULL,"
                    " tested = '' WHERE id = ?",
                    (row["replaced_by"], row["id"]),
                )
            fresh = db.execute(
                f"SELECT r.id, r.{kind} AS what, r.created_at FROM {store} r"
                " LEFT JOIN vault_items i ON i.store = ? AND i.row_id = r.id"
                " WHERE i.id IS NULL AND r.lifecycle = 'active'",
                (store,),
            ).fetchall()
            for row in fresh:
                service = row["what"]
                if store == "secrets":
                    service = _KIND_SERVICE.get(service, "other")
                db.execute(
                    "INSERT OR IGNORE INTO vault_items (id, store, row_id, service, added_at)"
                    " VALUES (?, ?, ?, ?, ?)",
                    (row["id"], store, row["id"], service, row["created_at"]),
                )

    def _live(self, db: sqlite3.Connection) -> list[_Live]:
        out: list[_Live] = []
        for r in db.execute(
            "SELECT i.*, k.label, k.enabled, k.precheck_status, k.last_precheck_at"
            " FROM vault_items i JOIN keys k ON i.store = 'keys' AND k.id = i.row_id"
            " WHERE k.lifecycle = 'active'"
        ):
            tested_at, tested = r["tested_at"], r["tested"]
            if (r["last_precheck_at"] or 0) > (tested_at or 0):
                tested_at, tested = r["last_precheck_at"], r["precheck_status"]
            ai = r["service"] != "custom" and get_provider(r["service"]) is not None
            out.append(
                _Live(
                    r["id"], "keys", r["row_id"], r["service"], r["app_id"],
                    "ai" if ai else "kept", r["label"], "", "", r["last4"],
                    tested_at, "off" if not r["enabled"] else tested, r["added_at"],
                )
            )  # fmt: skip
        for r in db.execute(
            "SELECT i.*, s.kind, s.label, s.username, s.url, s.last4 AS s4 FROM vault_items i"
            " JOIN secrets s ON i.store = 'secrets' AND s.id = i.row_id"
            " WHERE s.lifecycle = 'active'"
        ):
            out.append(
                _Live(
                    r["id"], "secrets", r["row_id"], r["service"], r["app_id"],
                    _SECRET_KINDS.get(r["kind"], "kept"), r["label"], r["username"], r["url"],
                    r["last4"] or r["s4"], r["tested_at"], r["tested"], r["added_at"],
                )
            )  # fmt: skip
        return out

    def _find(self, db: sqlite3.Connection, item_id: object) -> _Live:
        self._catch_up(db)
        found = next((i for i in self._live(db) if i.id == str(item_id or "")), None)
        if found is None:
            raise ItemError(UNKNOWN, 404, "unknown")
        return found

    def _grants(self, db: sqlite3.Connection, app: App | None) -> dict[str, list[dict[str, Any]]]:
        rows = db.execute(
            "SELECT g.*, a.name AS app FROM vault_item_grants g"
            " JOIN vault_apps a ON a.id = g.app_id"
            " WHERE g.ended_at IS NULL AND a.ended_at IS NULL ORDER BY g.created_at"
        ).fetchall()
        out: dict[str, list[dict[str, Any]]] = {}
        now = time.time()
        for g in rows:
            if app is not None and g["app_id"] != app.id:
                continue
            out.setdefault(g["item_id"], []).append(
                {
                    "id": g["id"],
                    "helper": g["helper"],
                    "app": g["app"],
                    "app_id": g["app_id"],
                    "service": g["service"],
                    "until": g["until_day"],
                    "over": g["until_at"] is not None and g["until_at"] <= now,
                }
            )
        return out

    def _last_uses(self, db: sqlite3.Connection, app: App | None) -> dict[str, dict[str, Any]]:
        mine = "" if app is None else " AND app_id = ?"
        args = () if app is None else (app.id,)
        rows = db.execute(
            "SELECT * FROM vault_item_uses WHERE n IN (SELECT MAX(n) FROM vault_item_uses"
            f" WHERE result = 'used'{mine} GROUP BY item_id)",
            args,
        ).fetchall()
        return {r["item_id"]: self._use_row(r) for r in rows}

    def _spent(self, db: sqlite3.Connection) -> dict[str, float]:
        """When FreeRoute last spent each provider key. The ledger may not exist yet."""
        try:
            rows = db.execute(
                "SELECT vault_key_id AS k, MAX(created_at) AS at FROM usage_events"
                " WHERE vault_key_id != '' AND status BETWEEN 200 AND 299 GROUP BY vault_key_id"
            ).fetchall()
        except sqlite3.OperationalError:
            return {}
        return {r["k"]: r["at"] for r in rows}

    @staticmethod
    def _use_row(r: sqlite3.Row) -> dict[str, Any]:
        keep = ("at", "item_id", "label", "service", "app", "helper", "why", "result")
        return {k: r[k] for k in keep}

    def _public(
        self,
        item: _Live,
        app: App | None,
        grants: Mapping[str, list[dict[str, Any]]],
        used: Mapping[str, dict[str, Any]],
        spent: Mapping[str, float],
    ) -> dict[str, Any]:
        service = service_catalog.get_service(item.service)
        last = used.get(item.id)
        if last is None and item.store == "keys" and item.row_id in spent:
            last = {"at": spent[item.row_id], "helper": "", "app": "", "why": "", "result": "used"}
        return {
            "id": item.id,
            "kind": item.kind,
            "service": item.service,
            "service_name": (
                service.name if service else _KIND_NAME.get(item.kind, item.service.title())
            ),
            "label": item.label,
            "account": item.account,
            "site": item.site,
            "last4": item.last4,
            "tested_at": item.tested_at,
            "tested": item.tested,
            "added_at": item.added_at,
            "yours": app is None or item.app_id == app.id,
            "can_replace": service is not None and item.kind in {"ai", *_RELEASED},
            "helpers": grants.get(item.id, []),
            "last_used": last,
        }

    def _one(self, db: sqlite3.Connection, item_id: str, app: App | None) -> dict[str, Any]:
        item = self._find(db, item_id)
        return self._public(
            item, app, self._grants(db, app), self._last_uses(db, app), self._spent(db)
        )

    def items(self, app: App | None = None) -> list[dict[str, Any]]:
        """Everything for the person. For an app: what it added, what it was given, and AI keys."""
        with self._db(write=True) as db:
            self._catch_up(db)
            grants, used, spent = self._grants(db, app), self._last_uses(db, app), self._spent(db)
            rows = [
                i
                for i in self._live(db)
                if app is None or i.app_id == app.id or i.id in grants or i.kind == "ai"
            ]
        rows.sort(key=lambda i: i.added_at, reverse=True)
        return [self._public(i, app, grants, used, spent) for i in rows]

    def item(self, item_id: object, app: App | None = None) -> dict[str, Any]:
        with self._db(write=True) as db:
            return self._visible(db, item_id, app)

    def _visible(self, db: sqlite3.Connection, item_id: object, app: App | None) -> dict[str, Any]:
        """For an app, an item it has nothing to do with is the same as one that is gone."""
        row = self._one(db, str(item_id or ""), app)
        if app is not None and not row["yours"] and not row["helpers"] and row["kind"] != "ai":
            raise ItemError(UNKNOWN, 404, "unknown")
        return row

    def _own(self, db: sqlite3.Connection, item_id: object, app: App | None) -> _Live:
        row = self._visible(db, item_id, app)
        if not row["yours"]:
            raise ItemError(
                "This was added in OpenVault. Change it on OpenVault's own page.", 403, "not_yours"
            )
        return self._find(db, item_id)

    def uses(
        self, app: App | None = None, item_id: str = "", limit: int = 100
    ) -> list[dict[str, Any]]:
        where, args = ["1 = 1"], []
        if app is not None:
            where.append("app_id = ?")
            args.append(app.id)
        if item_id:
            where.append("item_id = ?")
            args.append(item_id)
        sql = f"SELECT * FROM vault_item_uses WHERE {' AND '.join(where)} ORDER BY n DESC LIMIT ?"
        with self._db() as db:
            rows = db.execute(
                sql,
                (*args, max(1, min(int(limit), 1000))),
            ).fetchall()
        return [self._use_row(r) for r in rows]

    def _note(
        self,
        db: sqlite3.Connection,
        item_id: str,
        label: str,
        service: str,
        app: App | None,
        result: str,
        *,
        helper: str = "",
        why: str = "",
        for_app: str = "",
    ) -> None:
        db.execute(
            "INSERT INTO vault_item_uses (at, item_id, label, service, app_id, app, helper, why,"
            " result, for_app) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            (
                time.time(), item_id, label, service, app.id if app else OWNER,
                app.name if app else "You", helper, why, result, for_app,
            ),
        )  # fmt: skip

    # -- saving ---------------------------------------------------------------

    def add(
        self,
        service_id: object,
        label: object,
        raw_fields: object,
        *,
        app: App | None = None,
        helpers: Sequence[Mapping[str, object]] = (),
        untested: bool = False,
    ) -> dict[str, Any]:
        """Test, then save. A service that says no saves nothing."""
        self.require_open()
        wanted = str(service_id or "").strip().lower()
        if _SERVICE.fullmatch(wanted) is None:
            raise ItemError("Please choose a service.")
        fields, service = clean_fields(raw_fields), service_catalog.get_service(wanted)
        name = _text(label, "a name for it", 80) if label else (service.name if service else wanted)
        hidden = [str(v) for v in _hidden(service, fields)]
        if any(v == name or (len(v) >= 8 and v in name) for v in hidden):
            raise ItemError("The name holds the secret itself. Give it a plain name.")
        # A wrong helper or day must not leave a saved secret behind.
        given = [
            (clean_name(h.get("helper")), _until(h.get("until")), str(h.get("app_id") or ""))
            for h in helpers
        ]
        if app is None and given:
            with self._db() as db:
                for _, _, app_id in given:
                    self._joined(db, app_id)
        # Raises when the audit file cannot be written: then nothing is tried and nothing kept.
        self._audit({"event": "vault_item_adding", "service": wanted})
        if service is not None and service.kind == "ai":
            row_id, last4, tried = self._add_ai(service, name, fields)
            store = "keys"
        else:
            tried = self._tried(service, wanted, fields, untested)
            last4 = last_four(service, fields)
            row_id, store = self._save_secret(service, name, fields, last4), "secrets"
        now = time.time()
        try:
            with self._db(write=True) as db:
                # A read between the two writes may have made the item already.
                db.execute(
                    "DELETE FROM vault_items WHERE store = ? AND row_id = ?", (store, row_id)
                )
                db.execute(
                    "INSERT INTO vault_items VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
                    (
                        row_id, store, row_id, wanted, app.id if app else OWNER, last4,
                        now if tried.ok else None, "ok" if tried.ok else "", now,
                    ),
                )  # fmt: skip
                self._note(db, row_id, name, wanted, app, "added")
                if service is None or service.kind != "ai":
                    for helper, until, app_id in given:
                        self._grant(db, row_id, wanted, app, app_id, helper, until)
                self._audit({"event": "vault_item_added", "item_id": row_id, "service": wanted})
                return self._one(db, row_id, app)
        except BaseException:
            # The person was told that it failed. If this fails too, the page lists it as
            # "Something else", where it can be taken away.
            self._forget(store, row_id)
            raise

    def _forget(self, store: str, row_id: str) -> None:
        with self._db(write=True) as db:
            db.execute("PRAGMA secure_delete = ON")
            db.execute(f"DELETE FROM {store} WHERE id = ?", (row_id,))
            db.execute("DELETE FROM vault_items WHERE store = ? AND row_id = ?", (store, row_id))

    @staticmethod
    def _joined(db: sqlite3.Connection, app_id: str) -> None:
        if not db.execute(
            "SELECT 1 FROM vault_apps WHERE id = ? AND ended_at IS NULL", (app_id,)
        ).fetchone():
            raise ItemError("Please choose an app that is joined to this vault.")

    def _tried(
        self, service: Service | None, wanted: str, fields: Mapping[str, object], untested: bool
    ) -> Tried:
        problem = service_catalog.shape_problem(wanted, fields)
        if problem:
            raise ItemError(problem)
        tried = self._try(wanted, fields)
        if tried.ok is False:
            raise ItemError(f"{tried.text} Nothing was saved.", 422, "test_failed")
        testable = service is not None and bool(service.to_dict()["tested"])
        if tried.ok is None and testable and not untested:
            raise ItemError(f"{tried.text} Nothing was saved.", 422, "no_answer")
        return tried

    def _save_secret(
        self, service: Service | None, name: str, fields: dict[str, object], last4: str
    ) -> str:
        account, site = pick(fields, "user"), pick(fields, "site") or pick(fields, "host")
        try:
            if service is not None and service.id == "website":
                return self._secrets.create_password(
                    label=name, password=pick(fields, "password"), username=account, url=site
                ).id
            return self._secrets.create_service(
                label=name, fields=fields, username=account, url=site, last4=last4
            ).id
        except VaultSealedError:
            raise ItemError(SEALED, 423, "sealed") from None

    def _add_ai(
        self, service: Service, name: str, fields: Mapping[str, object]
    ) -> tuple[str, str, Tried]:
        """A provider key goes to ``keys``; FreeRoute spends it. Order and caps are untouched."""
        key = "".join(pick(fields, "key").split())
        if not key:
            raise ItemError("Key is missing.")
        _printable(key)
        last4 = last_four(service, fields)
        if service.id != "anthropic":
            made = add_tested_key(self._vault, service.id, key, client=self._client)
            if made.duplicate:
                raise ItemError(f"This key is already here as {made.label}.", 409, "duplicate")
            if not made.ok:
                raise ItemError(_plain_probe(service.name, made.error), 422, "test_failed")
            self._vault.update(made.key_id, label=name)
            return made.key_id, last4, Tried(True, "")
        # key_add cannot test this provider: its chat is not an OpenAI-shaped call.
        fp = key_fingerprint(key, self._vault.get_or_create_fingerprint_secret())
        held = self._vault.find_by_fingerprint(fp)
        if held is not None:
            raise ItemError(f"This key is already here as {held.label}.", 409, "duplicate")
        tried = self._try(service.id, {"key": key})
        if not tried.ok:
            raise ItemError(f"{tried.text} Nothing was saved.", 422, "test_failed")
        spec = get_provider(service.id)
        assert spec is not None
        record = self._vault.create(
            label=name,
            provider=cast(ProviderKind, spec.id),
            secret=key,
            role=cast(KeyRole, spec.default_role),
            base_url=spec.base_url,
            key_fp=fp,
        )
        self._vault.set_precheck(record.id, status="ok", latency_ms=None, error=None)
        return record.id, last4, tried

    def replace(
        self, item_id: object, raw_fields: object, *, app: App | None = None, untested: bool = False
    ) -> dict[str, Any]:
        """A new secret under the same id. Who may use it stays."""
        self.require_open()
        with self._db(write=True) as db:
            item = self._own(db, item_id, app)
        service, fields = service_catalog.get_service(item.service), clean_fields(raw_fields)
        before = self._secrets.release(item.row_id) or {} if item.kind in _RELEASED else {}
        if before:
            self._same_place(service, before, fields)
        # Written first: when the audit file cannot be written, nothing is sent and nothing kept.
        self._audit(
            {
                "event": "vault_item_replacing",
                "item_id": item.id,
                "app": app.name if app else "",
            }
        )
        if item.kind == "ai" and service is not None:
            tested = self._replace_ai(item, service, fields)
            row_id = item.row_id
        elif item.kind in _RELEASED:
            # What is not secret may be left out: it stays as it was.
            # By meaning, not by spelling: a typed ``pass`` takes the place of a saved ``password``.
            typed = {_one_name(k) for k in fields}
            kept = {k: v for k, v in before.items() if v != "" and _one_name(k) not in typed}
            fields = {**kept, **fields}
            tested = bool(self._tried(service, item.service, fields, untested).ok)
            account, site = pick(fields, "user"), pick(fields, "site") or pick(fields, "host")
            try:
                record = self._secrets.rotate(
                    item.row_id,
                    new_password=pick(fields, "password") if item.service == "website" else None,
                    new_fields=None if item.service == "website" else fields,
                    username=account,
                    url=site,
                    last4=last_four(service, fields),
                    label_suffix="",
                )
            except SecretChangedError:
                raise ItemError(
                    "This was changed a moment ago. Look at it again first.", 409, "changed"
                ) from None
            if record is None:
                raise ItemError(UNKNOWN, 404, "unknown")
            row_id = record.id
        else:
            raise ItemError("Replace this one on OpenVault's detailed page.", 409, "not_here")
        with self._db(write=True) as db:
            db.execute(
                "DELETE FROM vault_items WHERE store = ? AND row_id = ? AND id != ?",
                (item.store, row_id, item.id),
            )
            db.execute(
                "UPDATE vault_items SET row_id = ?, last4 = ?, tested_at = ?, tested = ?"
                " WHERE id = ?",
                (
                    row_id, last_four(service, fields), time.time() if tested else None,
                    "ok" if tested else "", item.id,
                ),
            )  # fmt: skip
            # A ticket for the old secret must not open the new one.
            db.execute("DELETE FROM vault_tickets WHERE item_id = ?", (item.id,))
            self._note(db, item.id, item.label, item.service, app, "replaced")
            # The host only now: what was typed there has been tried, so it is a host and not a
            # secret that went into the wrong box.
            to = _place(fields) if tested else ""
            self._audit({"event": "vault_item_replaced", "item_id": item.id, "to": to})
            return self._one(db, item.id, app)

    def _same_place(
        self, service: Service | None, before: Mapping[str, object], given: Mapping[str, object]
    ) -> None:
        """A saved secret never follows a new address: whoever changes that has to know it."""
        if not any(pick(given, p) and pick(given, p) != pick(before, p) for p in _PLACES):
            return
        plain = (
            {*_PLACES, "user", *(f.id for f in service.fields if not f.secret)}
            if (service)
            else {*_PLACES, "user"}
        )
        typed = {_one_name(k) for k in given}
        if any(_one_name(k) not in plain | typed for k, v in before.items() if v != ""):
            raise ItemError(
                "The address changed. Type the password or key again too, so that it only goes"
                " where you say.",
                422,
                "secret_needed",
            )

    def _ai_spec(self, item: _Live, service: Service) -> ProviderSpec:
        """The provider at the address this row was saved with: a gateway stays the gateway."""
        spec, row = get_provider(service.id), self._vault.get(item.row_id)
        assert spec is not None
        return with_changes(spec, base_url=(row.base_url if row else "") or spec.base_url)

    def _replace_ai(self, item: _Live, service: Service, fields: Mapping[str, object]) -> bool:
        key = "".join(pick(fields, "key").split())
        if not key:
            raise ItemError("Key is missing.")
        _printable(key)
        spec = self._ai_spec(item, service)
        if service.id == "anthropic":
            tried = self._try(service.id, {"key": key, "gateway": spec.base_url})
            ok, said = bool(tried.ok), tried.text
        else:
            probe = probe_catalog_chat(spec, key, client=self._client)
            ok, said = probe.ok, _plain_probe(service.name, probe.error)
        if not ok:
            raise ItemError(f"{said} The old key is still in place.", 422, "test_failed")
        fp = key_fingerprint(key, self._vault.get_or_create_fingerprint_secret())
        self._vault.update(item.row_id, secret=key, key_fp=fp)
        self._vault.set_precheck(item.row_id, status="ok", latency_ms=None, error=None)
        return True

    def test(self, item_id: object, *, app: App | None = None) -> dict[str, Any]:
        """Try what is saved, here, and remember how it went. Nothing is handed out."""
        self.require_open()
        with self._db(write=True) as db:
            item = self._own(db, item_id, app)
            # Written first: when the audit file cannot be written, nothing is sent.
            self._audit({"event": "vault_item_testing", "item_id": item.id})
        service = service_catalog.get_service(item.service)
        if item.kind == "ai" and service is not None:
            key, spec = self._vault.get_secret(item.row_id) or "", self._ai_spec(item, service)
            if service.id == "anthropic":
                tried = self._try(service.id, {"key": key, "gateway": spec.base_url})
            else:
                probe = probe_catalog_chat(spec, key, client=self._client)
                tried = Tried(probe.ok, "" if probe.ok else _plain_probe(service.name, probe.error))
        elif item.kind in _RELEASED:
            tried = self._try(item.service, self._secrets.release(item.row_id) or {})
        else:
            raise ItemError("There is no test for this one.", 409, "no_test")
        with self._db(write=True) as db:
            if tried.ok is not None:
                db.execute(
                    "UPDATE vault_items SET tested_at = ?, tested = ? WHERE id = ?",
                    (time.time(), "ok" if tried.ok else "failed", item.id),
                )
            self._note(
                db, item.id, item.label, item.service, app,
                {True: "tested", False: "test failed", None: "not tested"}[tried.ok],
            )  # fmt: skip
            return {**self._one(db, item.id, app), "said": tried.text}

    def remove(self, item_id: object, *, app: App | None = None) -> None:
        """Delete the secret and every earlier one it replaced. The log of uses stays."""
        self.require_open()
        with self._db(write=True) as db:
            item = self._own(db, item_id, app)
            db.execute("PRAGMA secure_delete = ON")
            chain, todo = {item.row_id}, [item.row_id]
            while todo:
                rows = db.execute(
                    f"SELECT id FROM {item.store} WHERE replaced_by = ?", (todo.pop(),)
                ).fetchall()
                for row in rows:
                    if row["id"] not in chain:
                        chain.add(row["id"])
                        todo.append(row["id"])
            for row_id in chain:
                db.execute(f"DELETE FROM {item.store} WHERE id = ?", (row_id,))
            now = time.time()
            db.execute("DELETE FROM vault_items WHERE id = ?", (item.id,))
            db.execute("DELETE FROM vault_tickets WHERE item_id = ?", (item.id,))
            db.execute(
                "UPDATE vault_item_grants SET ended_at = ? WHERE item_id = ? AND ended_at IS NULL",
                (now, item.id),
            )
            self._note(db, item.id, item.label, item.service, app, "taken away")
            self._audit({"event": "vault_item_removed", "item_id": item.id, "rows": len(chain)})

    # -- who may use it -------------------------------------------------------

    def _grant(
        self,
        db: sqlite3.Connection,
        item_id: str,
        service: str,
        app: App | None,
        app_id: str,
        helper: str,
        until: tuple[str | None, float | None],
    ) -> None:
        """An app allows only its own helpers. The person names the app."""
        target = app.id if app is not None else app_id
        self._joined(db, target)
        now = time.time()
        db.execute(
            "UPDATE vault_item_grants SET ended_at = ? WHERE item_id = ? AND app_id = ?"
            " AND helper = ? AND ended_at IS NULL",
            (now, item_id, target, helper),
        )
        db.execute(
            "INSERT INTO vault_item_grants VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL)",
            (uuid.uuid4().hex, item_id, target, helper, service, until[0], until[1], now),
        )

    def allow(
        self,
        item_id: object,
        helper: object,
        until: object,
        *,
        app: App | None = None,
        app_id: str = "",
        service: str = "",
    ) -> dict[str, Any]:
        self.require_open()
        who, day = clean_name(helper), _until(until)
        with self._db(write=True) as db:
            item = self._own(db, item_id, app)
            if item.kind == "ai":
                raise ItemError(
                    "An AI key is spent by OpenVault for every helper. It is never handed out.",
                    409,
                    "spent_here",
                )
            if item.kind not in _RELEASED:
                raise ItemError("This one is never given to an app.", 409, "never")
            if service and service != item.service:
                raise ItemError("This is for another service.", 422, "service")
            target = app.id if app else app_id
            if app is not None:
                self._person_first(db, item.id, target, who, day[1])
            self._grant(db, item.id, item.service, app, app_id, who, day)
            self._note(
                db, item.id, item.label, item.service, app, "allowed", helper=who, for_app=target,
                why=f"until {day[0]}" if day[0] else "until taken away",
            )  # fmt: skip
            self._audit({"event": "vault_item_allowed", "item_id": item.id, "helper": who})
            return self._one(db, item.id, app)

    def _person_first(
        self, db: sqlite3.Connection, item_id: str, app_id: str, helper: str, until: float | None
    ) -> None:
        """What the person last said on OpenVault's own page about this helper holds for the app.

        The app's own rows in between change nothing: it may give less, never more.
        """
        last = db.execute(
            "SELECT result, why FROM vault_item_uses WHERE item_id = ? AND helper = ?"
            " AND for_app = ? AND app_id = ? AND result IN ('allowed', 'stopped')"
            " ORDER BY n DESC LIMIT 1",
            (item_id, helper, app_id, OWNER),
        ).fetchone()
        if last is None:
            return
        if last["result"] == "stopped":
            raise ItemError(
                f"You stopped {helper} on OpenVault's own page. Allow it again there.",
                403,
                "stopped_here",
            )
        day = re.fullmatch(r"until (\d{4}-\d\d-\d\d)", last["why"])
        if day and (until is None or until > _day_end(date.fromisoformat(day[1]))):
            raise ItemError(
                f"The last day for {helper} was set on OpenVault's own page. Change it there.",
                403,
                "set_here",
            )

    def disallow(
        self, item_id: object, grant_id: object, *, app: App | None = None
    ) -> dict[str, Any]:
        """Works while locked too: taking a right away must never wait."""
        with self._db(write=True) as db:
            row = self._visible(db, item_id, app)
            held = next((g for g in row["helpers"] if g["id"] == str(grant_id)), None)
            if held is None:
                raise ItemError("That is not on the list any more.", 404, "unknown")
            ended = db.execute(
                "UPDATE vault_item_grants SET ended_at = ? WHERE id = ? RETURNING app_id",
                (time.time(), held["id"]),
            ).fetchone()
            self._note(
                db,
                row["id"],
                row["label"],
                row["service"],
                app,
                "stopped",
                helper=held["helper"],
                for_app=ended["app_id"],
            )
            self._audit(
                {"event": "vault_item_stopped", "item_id": row["id"], "helper": held["helper"]}
            )
            return self._one(db, row["id"], app)

    # -- one use --------------------------------------------------------------

    def _standing(
        self, db: sqlite3.Connection, item: _Live, app: App, helper: str, service: str
    ) -> sqlite3.Row | None:
        if service and service != item.service:
            return None
        return cast(
            "sqlite3.Row | None",
            db.execute(
                "SELECT * FROM vault_item_grants WHERE item_id = ? AND app_id = ? AND helper = ?"
                " AND service = ? AND ended_at IS NULL AND (until_at IS NULL OR until_at > ?)",
                (item.id, app.id, helper, item.service, time.time()),
            ).fetchone(),
        )

    def ticket(
        self,
        item_id: object,
        helper: object,
        *,
        app: App,
        service: str = "",
        why: str = "",
        site: object = "",
    ) -> dict[str, Any]:
        """Leave to read one item once. Refusals are written down too.

        ``site``, when given, binds the ticket to one host (section 6,
        ``/work/context/SECURE_BOX_API.md``): redeem later refuses unless the item's saved site
        equals it exactly. An item with no saved site cannot be bound, so a page-fill request
        for one is refused here rather than left to fail at redeem.
        """
        self.require_open()
        who, reason = clean_name(helper), " ".join(str(why or "").split())[:120]
        bound = _bind_site(site)
        with self._db(write=True) as db:
            self._visible(db, item_id, app)
            item = self._find(db, item_id)
            no_site = bool(bound) and not item.site
            grant = None
            if item.kind in _RELEASED and not no_site:
                grant = self._standing(db, item, app, who, service)
            if grant is None:
                self._note(
                    db, item.id, item.label, item.service, app, "refused", helper=who, why=reason
                )
            else:
                token = TICKET_PREFIX + token_source.token_urlsafe(32)
                now = time.time()
                db.execute("DELETE FROM vault_tickets WHERE expires_at < ?", (now - 3600,))
                db.execute(
                    "INSERT INTO vault_tickets VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)",
                    (
                        _digest(token), item.id, app.id, grant["id"], who, item.service, reason,
                        now + TICKET_S, bound,
                    ),
                )  # fmt: skip
        if grant is None:
            if no_site:
                raise ItemError(
                    "This item has no saved site. It cannot be bound for a page fill.",
                    422,
                    "no_site",
                )
            if item.kind == "ai":
                raise ItemError(
                    "An AI key is spent by OpenVault. It is never handed out.", 403, "spent_here"
                )
            raise ItemError(
                f"{who} may not use this. Allow it on the Vault page.", 403, "not_allowed"
            )
        return {"ticket": token, "service": item.service, "expires_in": TICKET_S}

    def redeem(self, token: object, *, app: App) -> dict[str, Any]:
        """The one place a value leaves. Burned, written down, audited, and only then returned.

        A ticket bound to a site (``ticket(..., site=...)``) is burned here too on a mismatch:
        it is a refusal, not something worth a retry. ``site`` is always the item's own saved
        host, never the value, so Crew can check again at fill time (section 6).
        """
        self.require_open()
        dead = ItemError("That was used already, or it is too late. Ask again.", 409, "spent")
        refusal: ItemError | None = None
        result: dict[str, Any] | None = None
        with self._db(write=True) as db:
            row = db.execute(
                "SELECT * FROM vault_tickets WHERE digest = ? AND app_id = ?",
                (_digest(str(token or "")), app.id),
            ).fetchone()
            now = time.time()
            if row is None or row["spent_at"] is not None or row["expires_at"] <= now:
                raise dead
            item = self._find(db, row["item_id"])
            grant = self._standing(db, item, app, row["helper"], row["service"])
            if grant is None or grant["id"] != row["grant_id"]:
                raise ItemError(f"{row['helper']} may not use this any more.", 403, "not_allowed")
            # Burned now, win or lose: a site mismatch must not leave a ticket to try again.
            db.execute(
                "UPDATE vault_tickets SET spent_at = ? WHERE digest = ?", (now, row["digest"])
            )
            bound = row["site"] or ""
            if bound and not site_matches(item.site, bound):
                self._note(
                    db, item.id, item.label, item.service, app, "refused", helper=row["helper"],
                    why=SITE_MISMATCH,
                )  # fmt: skip
                refusal = ItemError(
                    f"{row['helper']} asked for a different site than this was saved for.",
                    403,
                    SITE_MISMATCH,
                )
            else:
                try:
                    fields = self._secrets.release(item.row_id)
                except SecretValidationError:
                    fields = None
                if fields is None:
                    raise ItemError(UNKNOWN, 404, "unknown")
                self._note(
                    db, item.id, item.label, item.service, app, "used", helper=row["helper"],
                    why=row["why"],
                )  # fmt: skip
                # Raises when the audit file cannot be written: nothing is spent, nothing leaves.
                self._audit(
                    {
                        "event": "vault_item_used",
                        "item_id": item.id,
                        "service": item.service,
                        "app": app.name,
                        "helper": row["helper"],
                    }
                )
                result = {"fields": fields, "service": item.service, "site": item.site}
        if refusal is not None:
            raise refusal
        assert result is not None
        return result


def _printable(key: str) -> None:
    if re.fullmatch(r"[\x21-\x7e]{8,500}", key) is None:
        raise ItemError("Key does not look right. Copy it again in full.")


def _hidden(service: Service | None, fields: Mapping[str, object]) -> list[object]:
    if service is None:
        return [v for v in fields.values() if isinstance(v, str)]
    return [v for f in service.fields if f.secret and (v := pick(fields, f.id))]


def _plain_probe(name: str, error: str) -> str:
    """``key_add`` says "test call failed (HTTP 401)". A person needs the next step."""
    if "HTTP 401" in error or "HTTP 403" in error:
        return f"{name} did not accept this key. Copy it again in full."
    if "HTTP 402" in error:
        return f"{name} says this key has no credit left."
    if "HTTP 429" in error:
        return f"{name} says this key is over its limit just now. Try again in a few minutes."
    if "timeout" in error or "unreachable" in error:
        return f"{name} did not answer. Check the internet, then try again."
    if "sealed" in error:
        raise ItemError(SEALED, 423, "sealed")
    return f"{name} did not accept the test."
