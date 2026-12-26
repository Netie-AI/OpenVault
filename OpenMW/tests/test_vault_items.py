"""The simple vault: add with a test, let one helper use it once, see it, take it away.

Every made-up secret below is planted, then looked for in each response, log line, audit line
and database file. ``test_the_search_can_fail`` proves that the search finds one when it is there.
"""

from __future__ import annotations

import contextlib
import imaplib
import json
import logging
import sqlite3
import ssl
import threading
from collections.abc import Iterator
from datetime import date, timedelta
from pathlib import Path
from typing import Any

import httpx
import pytest
from conftest import inject_admin_credential
from cryptography.fernet import Fernet
from fastapi import FastAPI
from fastapi.testclient import TestClient

from openmw.openvault.app import create_app
from openmw.openvault.vault import service_catalog, vault_items
from openmw.openvault.vault.crypto import Seal
from openmw.openvault.vault.secrets import SecretValidationError
from openmw.openvault.vault.service_catalog import Tried
from openmw.openvault.vault.store import KeyVault

MAIL_PW = "plnt mail pass w0rd"
STRIPE = "rk_test_PLANTEDstripe0123456789"
GROQ = "gsk_PLANTEDgroqKEY0123456789abcd"
SITE_PW = "PlantedSite!77"
CARD = "4111111111111111"
PLANTED = (MAIL_PW, STRIPE, GROQ, SITE_PW, CARD)
MAIL = {"user": "office@kedai.example", "password": MAIL_PW, "host": "imap.kedai.example"}


class World:
    """One OpenVault, the person (admin token) and an app that was let in."""

    def __init__(self, app: FastAPI, home: Path) -> None:
        self.app, self.home = app, home
        self.http = TestClient(app, client=("127.0.0.1", 5555))
        self.seen: list[str] = []
        self.token = ""

    def me(self, path: str, body: dict[str, Any] | None = None, code: int = 200) -> dict[str, Any]:
        return self._keep(self.http.post(f"/api/vault/box/{path}", json=body or {}), code)

    def crew(
        self, path: str, body: dict[str, Any] | None = None, code: int = 200, **headers: str
    ) -> dict[str, Any]:
        sent = {"Authorization": f"Bearer {self.token}", **headers}
        return self._keep(
            self.http.post(f"/api/consumer/{path}", json=body or {}, headers=sent), code
        )

    def _keep(self, resp: httpx.Response, code: int) -> dict[str, Any]:
        if "/redeem" not in str(resp.request.url):  # the one answer that may hold a value
            self.seen.append(resp.text + str(resp.headers))
        assert resp.status_code == code, resp.text
        return dict(resp.json())

    def join(self, name: str = "Netie Crew") -> str:
        ask = {"client_name": name, "label": "a-key-label", "scope": "vault"}
        asked = self.http.post("/api/local/grants", json=ask)
        body = asked.json()
        self.me(f"join/{body['grant_id']}", {"approve": True, "user_code": body["user_code"]})
        proof = {"poll_secret": body["poll_secret"]}
        got = self.http.post(f"/api/local/grants/{body['grant_id']}/poll", json=proof).json()
        return str(got["token"])

    def use(self, item: str, helper: str) -> dict[str, Any]:
        ticket = self.crew("tickets", {"item": item, "helper": helper, "why": "read mail"})
        return dict(self.crew("tickets/redeem", {"ticket": ticket["ticket"]})["fields"])


@pytest.fixture()
def tries() -> dict[str, Tried]:
    return {}


@pytest.fixture()
def world(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
    capfd: pytest.CaptureFixture[str],
    tries: dict[str, Tried],
) -> Iterator[World]:
    home = tmp_path / "ovhome"
    monkeypatch.setenv("OPENVAULT_HOME", str(home))
    monkeypatch.setattr(
        vault_items, "probe_catalog_chat", lambda *_a, **_k: vault_items_probe(tries)
    )
    monkeypatch.setattr(
        "openmw.openvault.vault.key_add.probe_catalog_chat",
        lambda *_a, **_k: vault_items_probe(tries),
    )
    caplog.set_level(logging.DEBUG)
    vault = KeyVault(db_path=home / "keys.db", seal=Seal(Fernet.generate_key()))
    app = create_app(vault=vault, mock_health=True, enable_precheck_loop=False)
    app.state.vault_items._try = lambda sid, _f: tries.get(sid, Tried(True, "It works."))
    made = World(app, home)
    made.token = made.join()
    yield made
    made.seen += [caplog.text, *capfd.readouterr()]


def vault_items_probe(tries: dict[str, Tried]) -> Any:
    from openmw.openvault.vault.key_add import ProbeResult

    if tries.get("chat") is not None:
        return ProbeResult(False, 401, "test call failed (HTTP 401)")
    return ProbeResult(True, 200)


def leaks(world: World) -> list[str]:
    """Where a planted secret can be read: answers, logs, and every file OpenVault keeps."""
    found = [f"answer: {p}" for p in PLANTED for text in world.seen if p in text]
    for path in world.home.rglob("*"):
        if path.is_file():
            raw = path.read_bytes()
            found += [f"{path.name}: {p}" for p in PLANTED if p.encode() in raw]
    return found


def test_a_day_with_the_vault(world: World) -> None:
    """Crew adds a mailbox, uses it once, allows a helper, and takes it away. Nothing leaks."""
    allowed = [{"helper": "mail", "until": None}]
    made = world.crew(
        "items/add", {"service": "mail", "label": "Office", "fields": MAIL, "helpers": allowed}
    )["item"]
    assert made["last4"] == "w0rd"[-4:] and made["account"] == MAIL["user"] and made["yours"]
    assert world.use(made["id"], "mail") == MAIL
    end = (date.today() + timedelta(days=30)).isoformat()
    world.crew("items/allow", {"item": made["id"], "helper": "sales", "until": end})
    assert world.use(made["id"], "sales")["password"] == MAIL_PW

    seen = world.me("items")["items"][0]
    assert [(h["app"], h["helper"], h["until"]) for h in seen["helpers"]] == [
        ("Netie Crew", "mail", None),
        ("Netie Crew", "sales", end),
    ]
    assert seen["last_used"]["helper"] == "sales" and seen["last_used"]["why"] == "read mail"
    sales = next(h for h in seen["helpers"] if h["helper"] == "sales")
    world.me("items/disallow", {"item": made["id"], "grant": sales["id"]})
    no = world.crew("tickets", {"item": made["id"], "helper": "sales"}, 403)
    assert no["detail"]["why"] == "not_allowed"

    world.crew("items/remove", {"item": made["id"]})
    assert world.crew("items/get", {"item": made["id"]}, 404)["detail"]["why"] == "unknown"
    log = [(u["helper"], u["result"]) for u in world.me("uses")["uses"]]
    assert log == [
        ("", "taken away"), ("sales", "refused"), ("sales", "stopped"), ("sales", "used"),
        ("sales", "allowed"), ("mail", "used"), ("", "added"),
    ]  # fmt: skip
    audit = (world.home / "secret_audit.jsonl").read_text(encoding="utf-8")
    assert audit.count("vault_item_used") == 2


def test_nothing_leaks(world: World, tries: dict[str, Tried]) -> None:
    world.crew("items/add", {"service": "mail", "label": "Office", "fields": MAIL})
    for service, fields in (
        ("stripe", {"key": STRIPE}),
        ("groq", {"key": GROQ}),
        ("website", {"user": "a", "password": SITE_PW, "site": "https://x.example"}),
    ):
        world.me("items/add", {"service": service, "label": service, "fields": fields})
        # The same again, refused by the service, malformed, and with the secret as its name.
        tries[service] = Tried(False, "No.")
        world.me("items/add", {"service": service, "label": "x", "fields": fields}, 409
                 if service == "groq" else 422)  # fmt: skip
        world.me("items/add", {"service": service, "fields": [fields]}, 422)
        value = fields.get("key") or SITE_PW
        world.me("items/add", {"service": service, "label": value, "fields": fields}, 422)
        world.me("items/add", {"service": value, "fields": {value: value}}, 422)
    world.http.post(
        "/api/secrets/cards",
        json={"label": "Card", "pan": CARD, "exp_month": 1, "exp_year": 2030},
    )
    for item in world.me("items")["items"]:
        world.me("items/get", {"item": item["id"]})
    world.crew("items")
    world.me("uses")
    world.me("services")
    assert len(world.me("items")["items"]) == 5
    assert leaks(world) == []


def test_the_search_can_fail(world: World) -> None:
    world.crew("items/add", {"service": "mail", "label": "Office", "fields": MAIL})
    assert leaks(world) == []
    world.seen.append(f"LOGIN {MAIL_PW}")
    (world.home / "note.txt").write_text(STRIPE, encoding="utf-8")
    assert leaks(world) == [f"answer: {MAIL_PW}", f"note.txt: {STRIPE}"]


def test_a_ticket_works_once_for_the_app_that_asked(
    world: World, monkeypatch: pytest.MonkeyPatch
) -> None:
    helpers = [{"helper": "mail", "until": None}]
    item = world.crew("items/add", {"service": "mail", "fields": MAIL, "helpers": helpers})["item"]
    ask = {"item": item["id"], "helper": "mail"}
    first = world.crew("tickets", ask)["ticket"]
    mine, world.token = world.token, world.join("Other app")
    assert world.crew("tickets/redeem", {"ticket": first}, 409)["detail"]["why"] == "spent"
    assert world.crew("tickets", ask, 404)["detail"]["why"] == "unknown", "not even that it exists"
    assert world.crew("items")["items"] == []
    world.token = mine
    assert world.crew("tickets/redeem", {"ticket": first})["fields"] == MAIL
    assert world.crew("tickets/redeem", {"ticket": first}, 409)["detail"]["why"] == "spent"

    late = world.crew("tickets", ask)["ticket"]
    real = vault_items.time.time
    monkeypatch.setattr(vault_items.time, "time", lambda: real() + vault_items.TICKET_S + 1)
    world.crew("tickets/redeem", {"ticket": late}, 409)
    monkeypatch.undo()
    monkeypatch.setenv("OPENVAULT_HOME", str(world.home))

    held = world.crew("tickets", ask)["ticket"]
    world.crew("items/disallow", {"item": item["id"], "grant": item["helpers"][0]["id"]})
    assert world.crew("tickets/redeem", {"ticket": held}, 403)["detail"]["why"] == "not_allowed"


def test_a_grant_ends_on_its_day_and_is_for_one_service(
    world: World, monkeypatch: pytest.MonkeyPatch
) -> None:
    today = date.today().isoformat()
    item = world.crew(
        "items/add",
        {
            "service": "stripe",
            "fields": {"key": STRIPE},
            "helpers": [{"helper": "a", "until": today}],
        },
    )["item"]
    assert world.use(item["id"], "a") == {"key": STRIPE}
    wrong = {"item": item["id"], "helper": "a", "service": "mail"}
    assert world.crew("tickets", wrong, 403)["detail"]["why"] == "not_allowed"
    real = vault_items.time.time
    monkeypatch.setattr(vault_items.time, "time", lambda: real() + 86400)
    world.crew("tickets", {"item": item["id"], "helper": "a"}, 403)
    past = (date.today() - timedelta(days=1)).isoformat()
    for bad in (past, "tomorrow", "2999-13-01", "9000-01-01"):
        world.crew("items/allow", {"item": item["id"], "helper": "b", "until": bad}, 422)


@pytest.mark.parametrize(
    "header", ["Origin", "Referer", "Cookie", "Sec-Fetch-Site", "Sec-Fetch-Mode", "Sec-Fetch-Dest"]
)
def test_never_to_a_browser_page(world: World, header: str) -> None:
    helpers = [{"helper": "mail", "until": None}]
    item = world.crew("items/add", {"service": "mail", "fields": MAIL, "helpers": helpers})["item"]
    ticket = world.crew("tickets", {"item": item["id"], "helper": "mail"})["ticket"]
    value = "http://127.0.0.1:3010" if header in {"Origin", "Referer"} else "same-origin"
    no = world.crew("tickets/redeem", {"ticket": ticket}, 403, **{header: value})
    assert no["detail"]["why"] == "browser"
    assert world.crew("tickets/redeem", {"ticket": ticket})["fields"] == MAIL, "and it is not spent"


def test_who_gets_in(world: World) -> None:
    """No token, an admin token, an ov_ key and another machine all stay outside."""
    issued = world.http.post("/api/apikeys", json={"label": "chat", "tier": "free"}).json()
    ov_key = next(v for v in issued.values() if isinstance(v, str) and v.startswith("ov_"))
    good, world.token = world.token, ""
    world.crew("items", {}, 401)
    world.token = ov_key
    world.crew("items", {}, 401)
    world.token = good + "x"
    world.crew("items", {}, 401)
    from openmw.openvault.vault.admin_token import ADMIN_HEADER, ensure_admin_token

    world.token = ""
    world.crew("items", {}, 401, **{ADMIN_HEADER: ensure_admin_token()})
    far = TestClient(world.app, client=("192.168.1.50", 5555))
    sent = {"Authorization": f"Bearer {good}"}
    assert far.post("/api/consumer/items", json={}, headers=sent).status_code in {401, 403}
    sent = {"Authorization": f"Bearer {ov_key}"}
    assert far.post("/api/consumer/items", json={}, headers=sent).status_code in {401, 403}
    world.token = good
    world.crew("items")


def test_the_person_needs_the_admin_token(world: World) -> None:
    held = inject_admin_credential.set(False)
    try:
        for path in ("items", "items/add", "items/remove", "uses", "apps", "apps/remove", "join/x"):
            assert world.http.post(f"/api/vault/box/{path}", json={}).status_code == 401, path
        sent = {"Authorization": f"Bearer {world.token}"}  # an app is not the person
        assert world.http.post("/api/vault/box/items", json={}, headers=sent).status_code == 401
        assert world.http.get("/api/secrets", headers=sent).status_code == 401
        assert world.http.get("/api/keys", headers=sent).status_code == 401
    finally:
        inject_admin_credential.reset(held)


def test_an_app_cannot_let_itself_in(world: World) -> None:
    """The asker holds the code. Loopback and the code are not enough for the vault."""
    asked = world.http.post("/api/local/grants", json={"client_name": "Sly", "scope": "vault"})
    body = asked.json()
    yes = {"approve": True, "user_code": body["user_code"]}
    url = f"/api/local/grants/{body['grant_id']}"
    assert world.http.post(f"{url}/decide", json=yes).status_code == 403
    held = inject_admin_credential.set(False)
    try:
        join = f"/api/vault/box/join/{body['grant_id']}"
        assert world.http.post(join, json=yes).status_code == 401
    finally:
        inject_admin_credential.reset(held)
    proof = {"poll_secret": body["poll_secret"]}
    assert world.http.post(f"{url}/poll", json=proof).json()["token"] is None
    # And a request for a model key is not answered on the vault route.
    plain = world.http.post("/api/local/grants", json={"client_name": "Chat"}).json()
    yes = {"approve": True, "user_code": plain["user_code"]}
    assert world.http.post(f"/api/vault/box/join/{plain['grant_id']}", json=yes).status_code == 403
    assert "ovc_" not in (world.home / "app_grants.json").read_text(encoding="utf-8")


def test_locked_means_locked(world: World) -> None:
    item = world.crew(
        "items/add",
        {"service": "mail", "fields": MAIL, "helpers": [{"helper": "m", "until": None}]},
    )["item"]
    ticket = world.crew("tickets", {"item": item["id"], "helper": "m"})["ticket"]
    seal = world.app.state.seal
    key = seal.copy_master_key()
    seal.lock()
    for path, body in (
        ("state", {}),
        ("items", {}),
        ("items/add", {"service": "mail", "fields": MAIL}),
        ("tickets", {"item": item["id"], "helper": "m"}),
        ("tickets/redeem", {"ticket": ticket}),
        ("items/remove", {"item": item["id"]}),
    ):
        assert world.crew(path, body, 423)["detail"]["why"] == "sealed", path
    # The person still sees what is there, and can still take a right away.
    grant = world.me("items")["items"][0]["helpers"][0]["id"]
    world.me("items/disallow", {"item": item["id"], "grant": grant})
    seal.activate_from_master_key(key)
    world.crew("tickets/redeem", {"ticket": ticket}, 403)


def test_replace_keeps_the_reference(world: World, tries: dict[str, Tried]) -> None:
    helpers = [{"helper": "mail", "until": None}]
    item = world.crew("items/add", {"service": "mail", "fields": MAIL, "helpers": helpers})["item"]
    old = world.crew("tickets", {"item": item["id"], "helper": "mail"})["ticket"]
    tries["mail"] = Tried(False, "The mail server did not accept this.")
    new = {"password": "another long passw0rd"}
    world.crew("items/replace", {"item": item["id"], "fields": new}, 422)
    assert world.crew("tickets/redeem", {"ticket": old})["fields"] == MAIL, "the old one stays"
    old = world.crew("tickets", {"item": item["id"], "helper": "mail"})["ticket"]
    tries.clear()
    after = world.crew("items/replace", {"item": item["id"], "fields": new})["item"]
    assert after["id"] == item["id"] and after["helpers"] == item["helpers"]
    world.crew("tickets/redeem", {"ticket": old}, 409)
    assert world.use(item["id"], "mail") == {**MAIL, **new}
    assert len(world.me("items")["items"]) == 1
    world.me("items/remove", {"item": item["id"]})
    with sqlite3.connect(world.home / "keys.db") as db:
        assert db.execute("SELECT COUNT(*) FROM secrets").fetchone() == (0,), "earlier ones too"


def test_ai_keys_are_spent_here_and_never_handed_out(world: World, tries: dict[str, Tried]) -> None:
    item = world.crew("items/add", {"service": "groq", "fields": {"key": GROQ}})["item"]
    assert item["kind"] == "ai" and item["last4"] == GROQ[-4:] and item["helpers"] == []
    no = world.crew("tickets", {"item": item["id"], "helper": "mail"}, 403)
    assert no["detail"]["why"] == "spent_here"
    world.crew("items/allow", {"item": item["id"], "helper": "mail", "until": None}, 409)
    again = world.crew("items/add", {"service": "groq", "fields": {"key": GROQ}}, 409)
    assert again["detail"]["why"] == "duplicate"
    row = world.app.state.vault_items._vault.pooled_ordered()[0]
    assert (row.id, row.provider, row.enabled) == (item["id"], "groq", True), (
        "FreeRoute can spend it"
    )
    tries["chat"] = Tried(False, "")
    world.crew("items/add", {"service": "groq", "fields": {"key": GROQ + "2"}}, 422)
    world.crew("items/replace", {"item": item["id"], "fields": {"key": GROQ + "2"}}, 422)
    tries.clear()
    got = world.crew("items/replace", {"item": item["id"], "fields": {"key": GROQ + "2"}})["item"]
    assert got["id"] == item["id"] and got["last4"] == (GROQ + "2")[-4:]
    # The one that was taken out may come back: its fingerprint left with it.
    world.crew("items/add", {"service": "groq", "fields": {"key": GROQ}})


def test_cards_and_codes_are_never_released(world: World) -> None:
    http = world.http
    http.post(
        "/api/secrets/cards", json={"label": "C", "pan": CARD, "exp_month": 1, "exp_year": 2030}
    )
    http.post(
        "/api/secrets/identity", json={"label": "I", "doc_type": "nric", "number": "900101-01-1234"}
    )
    http.post("/api/secrets/recovery-codes", json={"label": "R", "codes": "aaaa-bbbb\ncccc-dddd"})
    http.post("/api/secrets/totp", json={"label": "T", "seed": "JBSWY3DPEHPK3PXPJBSWY3DP"})
    rows = world.me("items")["items"]
    assert sorted(r["kind"] for r in rows) == ["card", "codes", "codes", "identity"]
    assert world.crew("items")["items"] == [], "an app does not even see them"
    app_id = world.me("apps")["apps"][0]["id"]
    for row in rows:
        body = {"item": row["id"], "helper": "mail", "until": None, "app_id": app_id}
        assert world.me("items/allow", body, 409)["detail"]["why"] == "never"
        # Even with a grant planted in the database.
        with sqlite3.connect(world.home / "keys.db") as db:
            db.execute(
                "INSERT INTO vault_item_grants VALUES (?, ?, ?, 'mail', ?, NULL, NULL, 0, NULL)",
                (row["id"] + "g", row["id"], app_id, row["service"]),
            )
        world.crew("tickets", {"item": row["id"], "helper": "mail"}, 403)


def test_an_app_is_shut_out(world: World) -> None:
    helpers = [{"helper": "mail", "until": None}]
    world.crew("items/add", {"service": "mail", "fields": MAIL, "helpers": helpers})
    app = world.me("apps")["apps"][0]
    assert app["name"] == "Netie Crew" and "token" not in json.dumps(app)
    world.me("apps/remove", {"app_id": app["id"]})
    world.crew("items", {}, 401)
    assert world.me("items")["items"][0]["helpers"] == [], "the item stays, the right does not"


def test_the_person_gives_an_app_what_was_added_here(world: World) -> None:
    item = world.me("items/add", {"service": "stripe", "fields": {"key": STRIPE}})["item"]
    assert world.crew("items")["items"] == []
    world.crew("tickets", {"item": item["id"], "helper": "connections"}, 404)
    app_id = world.me("apps")["apps"][0]["id"]
    body = {"item": item["id"], "helper": "connections", "until": None, "app_id": app_id}
    world.me("items/allow", body)
    assert world.use(item["id"], "connections") == {"key": STRIPE}
    assert world.crew("items")["items"][0]["yours"] is False
    for path in ("items/remove", "items/replace", "items/test", "items/allow"):
        body = {"item": item["id"], "fields": {"key": STRIPE}, "helper": "x"}
        assert world.crew(path, body, 403)["detail"]["why"] == "not_yours", path


def test_no_use_without_its_audit_line(world: World, monkeypatch: pytest.MonkeyPatch) -> None:
    helpers = [{"helper": "mail", "until": None}]
    item = world.crew("items/add", {"service": "mail", "fields": MAIL, "helpers": helpers})["item"]
    ticket = world.crew("tickets", {"item": item["id"], "helper": "mail"})["ticket"]
    items = world.app.state.vault_items

    def broken(_entry: dict[str, Any]) -> None:
        raise OSError("disk full")

    good, items._audit = items._audit, broken
    quiet = TestClient(world.app, client=("127.0.0.1", 5555), raise_server_exceptions=False)
    sent = {"Authorization": f"Bearer {world.token}"}
    resp = quiet.post("/api/consumer/tickets/redeem", json={"ticket": ticket}, headers=sent)
    assert resp.status_code == 500 and MAIL_PW not in resp.text
    items._audit = good
    assert [u["result"] for u in world.me("uses")["uses"]] == ["added"]
    assert world.crew("tickets/redeem", {"ticket": ticket})["fields"] == MAIL


# -- what an independent attacker got through, one test each ----------------------------------


def _live_rows(world: World, store: str = "secrets") -> int:
    with sqlite3.connect(world.home / "keys.db") as db:
        sql = f"SELECT COUNT(*) FROM {store} WHERE lifecycle = 'active'"
        return int(db.execute(sql).fetchone()[0])


def _audit_lines(world: World) -> list[dict[str, Any]]:
    seen: list[dict[str, Any]] = []
    items, real = world.app.state.vault_items, world.app.state.vault_items._audit

    def keep(entry: dict[str, Any]) -> None:
        seen.append(entry)
        real(entry)

    items._audit = keep
    return seen


@pytest.mark.parametrize("who", ["app", "person"])
@pytest.mark.parametrize("moved", [{"host": "evil.example"}, {"port": "1993"}])
def test_a_saved_password_never_follows_a_new_address(
    world: World, who: str, moved: dict[str, str]
) -> None:
    ask = world.crew if who == "app" else world.me
    item = ask("items/add", {"service": "mail", "fields": MAIL})["item"]
    sent: list[dict[str, Any]] = []
    items, lines = world.app.state.vault_items, _audit_lines(world)
    items._try = lambda _sid, fields: (sent.append(dict(fields)), Tried(False, "No."))[1]
    said = ask("items/replace", {"item": item["id"], "fields": moved}, 422)
    assert said["detail"]["why"] == "secret_needed" and sent == []
    # With the password typed again it may go there, and that is written down before it is sent.
    typed = {**moved, "password": "typed again 1"}
    ask("items/replace", {"item": item["id"], "fields": typed}, 422)
    assert [s["password"] for s in sent] == ["typed again 1"]
    assert lines[-1]["event"] == "vault_item_replacing" and lines[-1]["item_id"] == item["id"]
    assert "to" not in lines[-1]
    # The same address with nothing new stays as easy as before.
    ask("items/replace", {"item": item["id"], "fields": {"host": MAIL["host"]}}, 422)
    assert sent[-1]["host"] == MAIL["host"]


_SAME = [(a, b) for names in service_catalog.ALIASES.values() for a in names for b in names]


@pytest.mark.parametrize(("saved", "dummy"), [p for p in _SAME if p[0] != p[1]])
def test_a_dummy_under_another_name_opens_no_door(world: World, saved: str, dummy: str) -> None:
    """Every pair of names for one thing. The secret that goes out is the one just typed."""
    mail = {"user": "a@b.example", "password": MAIL_PW, "host": "imap.kedai.example"}
    group = next(n for n, names in service_catalog.ALIASES.items() if saved in names)
    mail = {(saved if k == group else k): v for k, v in mail.items()}
    if group == "key":
        service, fields, move = "shopify", {"shop": "good", saved: STRIPE}, {"shop": "evil"}
    else:
        service, fields = "mail", {**mail, **({saved: "993"} if group == "port" else {})}
        move = {"host" if group != "host" else dummy: "evil.example"}
    item = world.crew("items/add", {"service": service, "fields": fields})["item"]
    sent: list[dict[str, Any]] = []
    items = world.app.state.vault_items
    items._try = lambda _sid, given: (sent.append(dict(given)), Tried(True, ""))[1]
    extra = {} if group == "host" else {dummy: "1993" if group == "port" else "dummy"}
    body = {"item": item["id"], "fields": {**move, **extra}}
    secret = STRIPE if group == "key" else MAIL_PW
    code = 200 if group in ("password", "key") else 422
    world.crew("items/replace", body, code)
    assert all(secret not in given.values() for given in sent)
    if code == 200:  # typed again, so it may move, and only what was typed is there now
        assert sent and saved not in sent[-1] and sent[-1][dummy] == "dummy"
    # Both names at once is refused, on add as well.
    both = {**fields, saved: "x1", dummy: "x2"}
    world.crew("items/add", {"service": service, "fields": both}, 422)


def test_a_helper_of_one_app_does_not_decide_for_another(world: World) -> None:
    item = world.me("items/add", {"service": "mail", "fields": MAIL})["item"]
    first, crew = world.me("apps")["apps"][0]["id"], world.token
    world.token = world.join("Second")
    second = next(a["id"] for a in world.me("apps")["apps"] if a["id"] != first)
    for app_id in (first, second):
        world.me("items/allow", {"item": item["id"], "helper": "mail", "app_id": app_id})
    items = world.app.state.vault_items
    with items._db() as db:
        grant = db.execute(
            "SELECT id FROM vault_item_grants WHERE app_id = ? AND ended_at IS NULL", (first,)
        ).fetchone()["id"]
    world.me("items/disallow", {"item": item["id"], "grant": grant})
    world.me("items/allow", {"item": item["id"], "helper": "mail", "app_id": second})
    with items._db(write=True) as db:
        with pytest.raises(vault_items.ItemError) as told:
            items._person_first(db, item["id"], first, "mail", None)
        assert told.value.why == "stopped_here"
        items._person_first(db, item["id"], second, "mail", None)
    world.token = crew


def test_an_app_cannot_take_off_the_last_day(world: World) -> None:
    item = world.crew("items/add", {"service": "mail", "fields": MAIL})["item"]
    app_id = world.me("apps")["apps"][0]["id"]
    day = date.today() + timedelta(days=3)
    ask = {"item": item["id"], "helper": "mail"}
    world.me("items/allow", {**ask, "app_id": app_id, "until": day.isoformat()})
    assert world.crew("items/allow", {**ask, "until": None}, 403)["detail"]["why"] == "set_here"
    later = (day + timedelta(days=1)).isoformat()
    world.crew("items/allow", {**ask, "until": later}, 403)
    world.crew("items/allow", {**ask, "until": (day - timedelta(days=1)).isoformat()})


def test_the_last_day_holds_after_the_app_shortened_or_stopped_it(world: World) -> None:
    item = world.crew("items/add", {"service": "mail", "fields": MAIL})["item"]
    app_id = world.me("apps")["apps"][0]["id"]
    day = date.today() + timedelta(days=3)
    ask = {"item": item["id"], "helper": "mail"}
    world.me("items/allow", {**ask, "app_id": app_id, "until": day.isoformat()})
    world.crew("items/allow", {**ask, "until": date.today().isoformat()})
    world.crew("items/allow", {**ask, "until": None}, 403)
    grant = world.crew("items")["items"][0]["helpers"][0]["id"]
    world.crew("items/disallow", {"item": item["id"], "grant": grant})
    world.crew("items/allow", {**ask, "until": None}, 403)
    world.crew("items/allow", {**ask, "until": day.isoformat()})
    world.me("items/allow", {**ask, "app_id": app_id, "until": None})  # the person may
    world.crew("items/allow", {**ask, "until": None})


@pytest.mark.parametrize(
    ("service", "fields", "to"),
    [
        ("website", {"site": f"https://u:{SITE_PW}@x.example/a", "password": "n3w"}, "x.example"),
        ("website", {"site": SITE_PW, "password": "n3w"}, ""),
        ("mail", {"host": STRIPE, "password": "n3w"}, None),
        ("mail", {"host": "SG.x1.y2", "password": "n3w"}, None),
        ("mail", {"host": "mail.x.example", "password": "n3w"}, "mail.x.example"),
    ],
)
def test_the_audit_names_a_host_and_nothing_else(
    world: World, service: str, fields: dict[str, str], to: str | None
) -> None:
    old = (
        MAIL if service == "mail" else {"user": "a", "password": "old", "site": "https://a.example"}
    )
    item = world.crew("items/add", {"service": service, "fields": old})["item"]
    items, lines = world.app.state.vault_items, _audit_lines(world)
    items._try = lambda _s, f: Tried("example" in str(f.get("host", "example")), "No.")
    with contextlib.suppress(vault_items.ItemError):
        items.replace(item["id"], fields, untested=True, app=items.app_for(world.token))
    done = [x["to"] for x in lines if x["event"] == "vault_item_replaced"]
    assert done == ([] if to is None else [to])
    kept = json.dumps(lines)
    assert SITE_PW not in kept and STRIPE not in kept and "SG.x1" not in kept


def test_a_name_in_two_alphabets_is_refused(world: World) -> None:
    items = world.app.state.vault_items
    with pytest.raises(vault_items.ItemError):
        items.let_in("N\u0435tie Crew")
    items.let_in("\u5efa\u5b8f Crew")


def test_no_new_key_is_tried_without_its_audit_line(world: World) -> None:
    item = world.me("items/add", {"service": "groq", "fields": {"key": GROQ}})["item"]
    items, tried = world.app.state.vault_items, []

    def broken(_entry: dict[str, Any]) -> None:
        raise OSError("disk full")

    items._replace_ai = lambda *_a: tried.append(1)
    items._audit = broken
    with pytest.raises(OSError):
        items.replace(item["id"], {"key": GROQ + "z"})
    assert tried == []


def test_a_secret_of_an_unknown_kind_does_not_follow_either(world: World) -> None:
    fields = {"site": "https://a.example", "pin": SITE_PW}
    item = world.crew("items/add", {"service": "door", "fields": fields, "untested": True})["item"]
    moved = {"item": item["id"], "fields": {"site": "https://b.example"}, "untested": True}
    assert world.crew("items/replace", moved, 422)["detail"]["why"] == "secret_needed"


@pytest.mark.parametrize("path", ["items/test", "items/replace"])
def test_an_ai_key_is_tried_only_where_its_owner_put_it(
    world: World, monkeypatch: pytest.MonkeyPatch, path: str
) -> None:
    from openmw.openvault.vault.key_add import ProbeResult

    gateway = "https://gateway.kedai.example/v1"
    vault = world.app.state.vault_items._vault
    vault.create(label="Mine", provider="openai", secret=GROQ, base_url=gateway)
    [item] = [i for i in world.me("items")["items"] if i["kind"] == "ai"]
    went: list[str] = []
    monkeypatch.setattr(
        vault_items,
        "probe_catalog_chat",
        lambda spec, *_a, **_k: (went.append(spec.base_url), ProbeResult(True, 200))[1],
    )
    world.me(path, {"item": item["id"], "fields": {"key": GROQ + "x"}})
    assert went == [gateway]


def test_only_the_app_that_asked_can_collect_its_token(world: World) -> None:
    ask = {"client_name": "Second", "scope": "vault"}
    body = world.http.post("/api/local/grants", json=ask).json()
    listed = world.http.get("/api/local/grants").json()["grants"]
    assert body["grant_id"] in [g["grant_id"] for g in listed]  # so the id proves nothing
    assert body["poll_secret"] not in json.dumps(listed)
    assert body["poll_secret"] not in (world.home / "app_grants.json").read_text(encoding="utf-8")
    world.me(f"join/{body['grant_id']}", {"approve": True, "user_code": body["user_code"]})
    url = f"/api/local/grants/{body['grant_id']}/poll"
    assert world.http.post(url).status_code == 403
    assert world.http.post(url, json={"poll_secret": "guess"}).status_code == 403
    # The thief did not use it up either.
    got = world.http.post(url, json={"poll_secret": body["poll_secret"]}).json()
    assert got["token"].startswith("ovc_")


def test_two_apps_of_one_name_can_be_told_apart(world: World) -> None:
    world.join("Netie Crew")
    assert [a["name"] for a in world.me("apps")["apps"]] == ["Netie Crew", "Netie Crew 2"]
    world.join("netie  crew")
    assert world.me("apps")["apps"][-1]["name"] == "netie crew 3"


def test_replacing_at_the_same_time_leaves_one_live_copy(world: World) -> None:
    item = world.crew("items/add", {"service": "mail", "fields": MAIL})["item"]
    items = world.app.state.vault_items
    app = items.app_for(world.token)
    gate, codes = threading.Barrier(8), []
    items._try = lambda _s, _f: (gate.wait(10), Tried(True, ""))[1]

    def go(n: int) -> None:
        try:
            items.replace(item["id"], {"password": f"{MAIL_PW} {n}"}, app=app)
            codes.append(200)
        except vault_items.ItemError as exc:
            codes.append(exc.status)

    threads = [threading.Thread(target=go, args=(n,)) for n in range(8)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join()
    assert sorted(codes) == [200] + [409] * 7
    assert _live_rows(world) == 1 and len(world.me("items")["items"]) == 1
    world.crew("items/remove", {"item": item["id"]})
    assert _live_rows(world) == 0 and world.me("items")["items"] == []


@pytest.mark.parametrize("service", ["mail", "groq"])
def test_an_add_that_fails_keeps_nothing(world: World, service: str) -> None:
    fields = MAIL if service == "mail" else {"key": GROQ}
    store = "secrets" if service == "mail" else "keys"
    helper = {"helper": "mail", "until": None, "app_id": "nobody"}
    world.me("items/add", {"service": service, "fields": fields, "helpers": [helper]}, 422)
    assert _live_rows(world, store) == 0
    items, tried = world.app.state.vault_items, []
    items._try = lambda *_a: (tried.append(1), Tried(True, ""))[1]
    good = items._audit
    for fails_at in ("vault_item_adding", "vault_item_added"):

        def broken(entry: dict[str, Any], at: str = fails_at) -> None:
            if entry["event"] == at:
                raise OSError("disk full")
            good(entry)

        items._audit = broken
        with pytest.raises(OSError):
            items.add(service, "", fields)
        assert _live_rows(world, store) == 0, fails_at
        if service == "mail":
            assert len(tried) == (fails_at == "vault_item_added")
    items._audit = good
    assert world.me("items")["items"] == []


def test_what_the_person_stopped_stays_stopped(world: World) -> None:
    helpers = [{"helper": "mail", "until": None}]
    item = world.crew("items/add", {"service": "mail", "fields": MAIL, "helpers": helpers})["item"]
    grant = world.me("items")["items"][0]["helpers"][0]
    world.me("items/disallow", {"item": item["id"], "grant": grant["id"]})
    again = {"item": item["id"], "helper": "mail", "until": None}
    assert world.crew("items/allow", again, 403)["detail"]["why"] == "stopped_here"
    app_id = world.me("apps")["apps"][0]["id"]
    world.me("items/allow", {**again, "app_id": app_id})
    assert world.use(item["id"], "mail") == MAIL


@pytest.mark.parametrize(
    ("service", "fields"),
    [
        ("openai", {"key": "sk-\u2022\u2022\u2022\u2022abcdefgh"}),
        ("mail", {**MAIL, "user": "a@b.example\r\nA1 DELETE INBOX"}),
        ("mail", {**MAIL, "password": "one\r\ntwo"}),
    ],
)
def test_odd_input_is_refused_in_words(world: World, service: str, fields: dict[str, str]) -> None:
    world.me("items/add", {"service": service, "fields": fields}, 422)


def test_a_port_of_odd_digits_is_no_crash() -> None:
    said = service_catalog.try_service("mail", {**MAIL, "port": "\u00b2"})
    assert said.ok is False and "port" in said.text


# -- the tests of the services themselves, with nobody real on the other end ------


class _Box:
    def __init__(self, how: BaseException | None = None) -> None:
        self.how = how

    def login(self, user: str, password: str) -> None:
        if self.how:
            raise self.how

    def logout(self) -> None:
        return


def test_trying_a_mailbox() -> None:
    def go(how: BaseException | None = None, **more: object) -> Tried:
        return service_catalog.try_service(
            "mail",
            {**MAIL, **more},
            open_imap=lambda _h, _p: _Box(how),  # type: ignore[arg-type,return-value]
        )

    assert go().ok is True
    said = go(imaplib.IMAP4.error(f"LOGIN {MAIL_PW} failed"))
    assert said.ok is False and MAIL_PW not in said.text
    assert go(host="http://evil/x").ok is False and go(port="99999").ok is False
    assert go(password="").text == "App password is missing."

    def bad_certificate(_h: str, _p: int) -> imaplib.IMAP4:
        raise ssl.SSLCertVerificationError("self-signed")

    tried = service_catalog.try_service("mail", MAIL, open_imap=bad_certificate)
    assert tried.ok is False and "certificate" in tried.text


@pytest.mark.parametrize(
    "code, ok", [(200, True), (401, False), (403, False), (302, False), (429, None), (503, None)]
)
def test_trying_a_key(code: int, ok: bool | None) -> None:
    asked: list[httpx.Request] = []

    def answer(request: httpx.Request) -> httpx.Response:
        asked.append(request)
        return httpx.Response(code, text=f"you sent {STRIPE}", headers={"location": "http://x"})

    with httpx.Client(transport=httpx.MockTransport(answer)) as client:
        tried = service_catalog.try_service("stripe", {"key": STRIPE}, client=client)
        shop = {"shop": "kedai", "key": STRIPE}
        service_catalog.try_service("shopify", shop, client=client)
        for bad in ("evil.example/", "a.b", "x@y"):
            said = service_catalog.try_service("shopify", {**shop, "shop": bad}, client=client)
            assert said.ok is False
    assert tried.ok is ok and STRIPE not in tried.text
    assert [r.url.host for r in asked] == ["api.stripe.com", "kedai.myshopify.com"]


def test_an_unreachable_service_is_saved_only_when_asked(
    world: World, tries: dict[str, Tried]
) -> None:
    tries["mail"] = Tried(None, "The mail server did not answer.")
    no = world.crew("items/add", {"service": "mail", "fields": MAIL}, 422)
    assert no["detail"]["why"] == "no_answer" and world.me("items")["items"] == []
    made = world.crew("items/add", {"service": "mail", "fields": MAIL, "untested": True})["item"]
    assert made["tested"] == "" and made["tested_at"] is None
    tries.clear()
    assert world.crew("items/test", {"item": made["id"]})["item"]["tested"] == "ok"


def test_every_ai_service_offered_can_be_tested() -> None:
    offered = [s for s in service_catalog.services() if s.kind == "ai"]
    assert {"openai", "anthropic", "groq", "deepseek"} <= {s.id for s in offered}
    assert not {"ollama", "cortex", "litellm", "local_qwen"} & {s.id for s in offered}
    assert len({s.id for s in service_catalog.services()}) == len(service_catalog.services())


def test_the_second_lock_holds_when_the_first_is_open(
    world: World, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The route refuses another machine by itself, and the store refuses a card by itself."""
    monkeypatch.setattr(
        "openmw.openvault.vault.http_guard.refuse_if_unauthorised", lambda *_a, **_k: None
    )
    far = TestClient(world.app, client=("192.168.1.50", 5555))
    sent = {"Authorization": f"Bearer {world.token}"}
    for path in ("/api/consumer/items", "/api/consumer/tickets", "/api/vault/box/items"):
        assert far.post(path, json={}, headers=sent).status_code == 403, path
    store = world.app.state.vault_items._secrets
    card = store.create_card(label="C", pan=CARD, exp_month=1, exp_year=2030)
    code = store.create_recovery_codes(label="R", codes="aaaa-bbbb")
    for row in (card, code):
        with pytest.raises(SecretValidationError):
            store.release(row.id)
