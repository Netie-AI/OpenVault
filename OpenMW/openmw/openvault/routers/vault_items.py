"""The simple Vault page, and the door for an app that was let in.

``/api/vault/items*`` and ``/api/vault/apps*`` are for the person. They sit under ``/api/vault``,
so the HTTP guard already asks for the admin token on each of them.

``/api/consumer/*`` is for an app on this machine, with its own ``ovc_`` token. Loopback only, POST
only, and never for a browser page: a request that carries any header a browser adds is refused.
An admin token does not open it, and an ``ov_`` model key does not either.

Bodies are read by hand. FastAPI's own validation error repeats the input, and here the input is
a secret.
"""

from __future__ import annotations

import asyncio
import json
from collections.abc import Callable, Mapping
from typing import Any

from fastapi import APIRouter, Request
from fastapi.responses import JSONResponse

from openmw.openvault.vault import service_catalog
from openmw.openvault.vault.app_grants import GrantRefusedError, decide_grant
from openmw.openvault.vault.vault_items import App, ItemError, VaultItems

MAX_BODY = 200_000
#: A browser adds at least one of these to a script's request, and a page cannot take it off.
BROWSER_HEADERS = (
    "origin",
    "referer",
    "cookie",
    "sec-fetch-site",
    "sec-fetch-mode",
    "sec-fetch-dest",
)
Guard = Callable[[Request, str], None]
Act = Callable[[dict[str, Any], "App | None"], dict[str, Any]]


async def _body(request: Request) -> dict[str, Any]:
    raw = await request.body()
    if len(raw) > MAX_BODY:
        raise ItemError("That is too long.", 413, "too_long")
    if not raw:
        return {}
    try:
        got = json.loads(raw)
    except (UnicodeError, ValueError):
        raise ItemError("That could not be read.", 400, "body") from None
    if not isinstance(got, dict):
        raise ItemError("That could not be read.", 400, "body")
    return got


def _refusal(exc: ItemError) -> JSONResponse:
    return JSONResponse(
        status_code=exc.status,
        content={"detail": {"why": exc.why, "text": exc.text}},
        headers={"Cache-Control": "no-store"},
    )


def _helpers(body: Mapping[str, Any]) -> list[Mapping[str, object]]:
    raw = body.get("helpers") or []
    if not isinstance(raw, list) or len(raw) > 50 or not all(isinstance(h, Mapping) for h in raw):
        raise ItemError("The list of helpers does not look right.")
    return raw


def build_vault_items_router(
    items: VaultItems, *, guard: Guard, audit: Callable[..., None]
) -> APIRouter:
    router = APIRouter(tags=["vault-items"])

    def services(_body: dict[str, Any], _app: App | None) -> dict[str, Any]:
        return {"services": [s.to_dict() for s in service_catalog.services()]}

    def listing(_body: dict[str, Any], app: App | None) -> dict[str, Any]:
        return {"items": items.items(app)}

    def one(body: dict[str, Any], app: App | None) -> dict[str, Any]:
        return {"item": items.item(body.get("item"), app)}

    def add(body: dict[str, Any], app: App | None) -> dict[str, Any]:
        return {
            "item": items.add(
                body.get("service"),
                body.get("label"),
                body.get("fields"),
                app=app,
                helpers=_helpers(body),
                untested=body.get("untested") is True,
            )
        }

    def replace(body: dict[str, Any], app: App | None) -> dict[str, Any]:
        untested = body.get("untested") is True
        return {
            "item": items.replace(body.get("item"), body.get("fields"), app=app, untested=untested)
        }

    def test(body: dict[str, Any], app: App | None) -> dict[str, Any]:
        return {"item": items.test(body.get("item"), app=app)}

    def remove(body: dict[str, Any], app: App | None) -> dict[str, Any]:
        items.remove(body.get("item"), app=app)
        return {"removed": True}

    def allow(body: dict[str, Any], app: App | None) -> dict[str, Any]:
        return {
            "item": items.allow(
                body.get("item"),
                body.get("helper"),
                body.get("until"),
                app=app,
                app_id=str(body.get("app_id") or ""),
                service=str(body.get("service") or ""),
            )
        }

    def disallow(body: dict[str, Any], app: App | None) -> dict[str, Any]:
        return {"item": items.disallow(body.get("item"), body.get("grant"), app=app)}

    def uses(body: dict[str, Any], app: App | None) -> dict[str, Any]:
        limit = body.get("limit")
        return {
            "uses": items.uses(
                app, str(body.get("item") or ""), limit if isinstance(limit, int) else 100
            )
        }

    shared: dict[str, Act] = {
        "services": services,
        "items": listing,
        "items/get": one,
        "items/add": add,
        "items/replace": replace,
        "items/test": test,
        "items/remove": remove,
        "items/allow": allow,
        "items/disallow": disallow,
        "uses": uses,
    }

    # -- an app on this machine -------------------------------------------------

    def _app(request: Request) -> App:
        guard(request, "vault release")
        if any(request.headers.get(name) is not None for name in BROWSER_HEADERS):
            raise ItemError("This is for an app here, not for a web page.", 403, "browser")
        scheme, _, token = (request.headers.get("authorization") or "").partition(" ")
        app = items.app_for(token.strip()) if scheme.lower() == "bearer" else None
        if app is None:
            raise ItemError("This app is not joined to this vault.", 401, "not_joined")
        items.require_open()
        return app

    def app_state(_body: dict[str, Any], app: App | None) -> dict[str, Any]:
        assert app is not None
        return {"state": "ready", "app": app.name}

    def ticket(body: dict[str, Any], app: App | None) -> dict[str, Any]:
        assert app is not None
        return items.ticket(
            body.get("item"),
            body.get("helper"),
            app=app,
            service=str(body.get("service") or ""),
            why=str(body.get("why") or ""),
            site=body.get("site"),
        )

    def redeem(body: dict[str, Any], app: App | None) -> dict[str, Any]:
        assert app is not None
        return items.redeem(body.get("ticket"), app=app)

    def mount(path: str, act: Act, *, person: bool) -> None:
        async def run(request: Request) -> JSONResponse:
            try:
                app = None if person else _app(request)
                if person:
                    guard(request, "vault items")
                got = await asyncio.to_thread(act, await _body(request), app)
            except ItemError as exc:
                return _refusal(exc)
            return JSONResponse(got, headers={"Cache-Control": "no-store"})

        router.add_api_route(path, run, methods=["POST"], response_model=None, name=path)

    for name, act in shared.items():
        mount(f"/api/consumer/{name}", act, person=False)
        mount(f"/api/vault/box/{name}", act, person=True)
    mount("/api/consumer/state", app_state, person=False)
    mount("/api/consumer/tickets", ticket, person=False)
    mount("/api/consumer/tickets/redeem", redeem, person=False)

    # -- the person: which apps are let in --------------------------------------

    def apps(_body: dict[str, Any], _app: App | None) -> dict[str, Any]:
        return {"apps": items.apps()}

    def shut_out(body: dict[str, Any], _app: App | None) -> dict[str, Any]:
        items.shut_out(str(body.get("app_id") or ""))
        return {"apps": items.apps()}

    mount("/api/vault/box/apps", apps, person=True)
    mount("/api/vault/box/apps/remove", shut_out, person=True)

    @router.post("/api/vault/box/join/{grant_id}", response_model=None)
    async def join(grant_id: str, request: Request) -> JSONResponse:
        """Yes or no to an app that asked to use the vault. Needs the admin token and the code."""
        try:
            guard(request, "decide vault join")
            body = await _body(request)
            code, approve = str(body.get("user_code") or ""), body.get("approve") is True
            row = decide_grant(
                grant_id, approve=approve, user_code=code, issue=items.let_in, scope="vault"
            )
        except ItemError as exc:
            return _refusal(exc)
        except KeyError:
            return _refusal(ItemError("That request is not here any more.", 404, "unknown"))
        except GrantRefusedError as exc:
            audit("app_grant_code_refused", request, grant_id=grant_id, scope="vault")
            return JSONResponse(status_code=403, content={"detail": str(exc)})
        except ValueError as exc:
            return JSONResponse(status_code=400, content={"detail": str(exc)})
        audit(
            "app_grant_decided",
            request,
            grant_id=grant_id,
            approve=approve,
            client_name=row.get("client_name"),
            scope="vault",
        )
        return JSONResponse({"ok": True, **row}, headers={"Cache-Control": "no-store"})

    return router
