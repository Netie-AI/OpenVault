"""Binding a vault ticket to one site (section 6, ``/work/context/SECURE_BOX_API.md``).

``POST /api/consumer/tickets`` takes an optional ``"site"``. When given, redeem only hands the
item's fields back when the item's own saved host equals it exactly; a mismatch burns the
ticket and refuses with ``why: "site_mismatch"``. An item with no saved site cannot be bound.

Every made-up secret below is planted, then searched for in each response, log line, audit
line and database file — the same discipline ``test_vault_items.py`` uses.
"""

from __future__ import annotations

import logging
from collections.abc import Iterator
from pathlib import Path
from typing import Any

import httpx
import pytest
from cryptography.fernet import Fernet
from fastapi import FastAPI
from fastapi.testclient import TestClient

from openmw.openvault.app import create_app
from openmw.openvault.vault import vault_items
from openmw.openvault.vault.crypto import Seal
from openmw.openvault.vault.service_catalog import Tried
from openmw.openvault.vault.store import KeyVault

SITE_PW = "fake-password-for-tests-only"
STRIPE = "rk_test_PLANTEDstripe0000000000"
PLANTED = (SITE_PW, STRIPE)
HELPERS = [{"helper": "mail", "until": None}]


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
        self, path: str, body: dict[str, Any] | None = None, code: int = 200
    ) -> dict[str, Any]:
        sent = {"Authorization": f"Bearer {self.token}"}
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


@pytest.fixture()
def world(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> Iterator[World]:
    home = tmp_path / "ovhome"
    monkeypatch.setenv("OPENVAULT_HOME", str(home))
    caplog.set_level(logging.DEBUG)
    vault = KeyVault(db_path=home / "keys.db", seal=Seal(Fernet.generate_key()))
    app = create_app(vault=vault, mock_health=True, enable_precheck_loop=False)
    app.state.vault_items._try = lambda _sid, _f: Tried(True, "It works.")
    made = World(app, home)
    made.token = made.join()
    yield made
    made.seen.append(caplog.text)


def leaks(world: World) -> list[str]:
    """Where a planted secret can be read: answers, logs, and every file OpenVault keeps."""
    found = [f"answer: {p}" for p in PLANTED for text in world.seen if p in text]
    for path in world.home.rglob("*"):
        if path.is_file():
            raw = path.read_bytes()
            found += [f"{path.name}: {p}" for p in PLANTED if p.encode() in raw]
    return found


def _add_website(world: World, site: str, *, password: str = SITE_PW) -> dict[str, Any]:
    fields = {"user": "person", "password": password, "site": site}
    return world.crew("items/add", {"service": "website", "fields": fields, "helpers": HELPERS})[
        "item"
    ]


def test_a_matching_site_redeems_and_keeps_returning_site(world: World) -> None:
    item = _add_website(world, "good.example")
    assert item["site"] == "good.example"
    ticket = world.crew("tickets", {"item": item["id"], "helper": "mail", "site": "good.example"})[
        "ticket"
    ]
    out = world.crew("tickets/redeem", {"ticket": ticket})
    assert out["fields"]["password"] == SITE_PW and out["site"] == "good.example"
    assert leaks(world) == []


@pytest.mark.parametrize("lookalike", ["example.com.evil.test", "examp1e.com"])
def test_a_lookalike_site_is_refused_and_the_ticket_is_burned(world: World, lookalike: str) -> None:
    item = _add_website(world, "example.com")
    ticket = world.crew("tickets", {"item": item["id"], "helper": "mail", "site": lookalike})[
        "ticket"
    ]
    refused = world.crew("tickets/redeem", {"ticket": ticket}, 403)
    assert refused["detail"]["why"] == "site_mismatch"
    again = world.crew("tickets/redeem", {"ticket": ticket}, 409)
    assert again["detail"]["why"] == "spent", "a mismatch burns the ticket, it does not stay live"
    assert leaks(world) == []


def test_a_missing_saved_site_cannot_be_bound(world: World) -> None:
    item = world.crew(
        "items/add", {"service": "stripe", "fields": {"key": STRIPE}, "helpers": HELPERS}
    )["item"]
    assert item["site"] == ""
    refused = world.crew(
        "tickets", {"item": item["id"], "helper": "mail", "site": "good.example"}, 422
    )
    assert refused["detail"]["why"] == "no_site"
    # No ticket was minted by the refused call: it is not sitting around to redeem later.
    assert world.me("uses")["uses"][0]["result"] == "refused"
    assert leaks(world) == []


def test_a_ticket_with_no_site_still_works_as_before(world: World) -> None:
    item = _add_website(world, "good.example")
    ticket = world.crew("tickets", {"item": item["id"], "helper": "mail"})["ticket"]
    out = world.crew("tickets/redeem", {"ticket": ticket})
    assert out["fields"]["password"] == SITE_PW and out["site"] == "good.example"


def test_a_reused_bound_ticket_is_refused(world: World) -> None:
    item = _add_website(world, "good.example")
    ask = {"item": item["id"], "helper": "mail", "site": "good.example"}
    ticket = world.crew("tickets", ask)["ticket"]
    assert world.crew("tickets/redeem", {"ticket": ticket})["fields"]["password"] == SITE_PW
    again = world.crew("tickets/redeem", {"ticket": ticket}, 409)
    assert again["detail"]["why"] == "spent"
    assert leaks(world) == []


def test_an_expired_bound_ticket_is_refused(world: World, monkeypatch: pytest.MonkeyPatch) -> None:
    item = _add_website(world, "good.example")
    ask = {"item": item["id"], "helper": "mail", "site": "good.example"}
    ticket = world.crew("tickets", ask)["ticket"]
    real = vault_items.time.time
    monkeypatch.setattr(vault_items.time, "time", lambda: real() + vault_items.TICKET_S + 1)
    expired = world.crew("tickets/redeem", {"ticket": ticket}, 409)
    assert expired["detail"]["why"] == "spent"
    assert leaks(world) == []


def test_a_bare_url_as_the_site_is_refused_not_silently_trimmed(world: World) -> None:
    item = _add_website(world, "good.example")
    refused = world.crew(
        "tickets", {"item": item["id"], "helper": "mail", "site": "https://good.example"}, 422
    )
    assert refused["detail"]["why"] == "site"


def test_no_response_or_audit_line_ever_carries_the_value(world: World) -> None:
    item = _add_website(world, "good.example")
    ok = {"item": item["id"], "helper": "mail", "site": "good.example"}
    world.crew("tickets/redeem", {"ticket": world.crew("tickets", ok)["ticket"]})
    bad = {"item": item["id"], "helper": "mail", "site": "good.example.evil.test"}
    world.crew("tickets/redeem", {"ticket": world.crew("tickets", bad)["ticket"]}, 403)
    assert leaks(world) == []
