# OpenVault secrets custody — keys, passwords, payment cards

**Date:** 2026-07-27
**Scope:** `OpenMW/openmw/openvault/app.py` `/api/keys*` + `/api/secrets*`,
`vault/store.py`, `vault/secrets.py`, `vault/crypto.py`.
**Contract:** [`PRODUCT_ROLES.md`](../PRODUCT_ROLES.md) ownership lock 1 — keys SoT is
OpenVault. Netie Space and AirGPT are thin clients with offline caches, never
second vaults.
**Companion:** [`BACKEND_HONESTY_AUDIT.md`](BACKEND_HONESTY_AUDIT.md) §1, which
this file partially closes and partially updates.

---

## 1. Audit of `/api/keys*` — what the gates actually covered

There is still no authentication on any route in this app. The reveal route
compensated with three cheap controls: loopback, a custom intent header, and an
audit line. **Every other custody route had none of them.**

| Route | Before | After |
|-------|--------|-------|
| `GET /api/keys` | open, masked values | unchanged — masks only, no decrypt on this path |
| `POST /api/keys` | **open** | loopback + audit |
| `PATCH /api/keys/{id}` | **open** (can replace a secret) | loopback + audit (`secret_replaced`) |
| `DELETE /api/keys/{id}` | **open** (irreversible) | loopback + audit |
| `POST /api/keys/{id}/revoke` | **open** | loopback + audit |
| `POST /api/keys/{id}/rotate` | **open** | loopback + audit |
| `POST /api/accounts/{id}/keys` | **open** | loopback + audit |
| `POST /api/accounts/{id}/incident` | **open** (kills every key on an account) | loopback + audit |
| `POST /api/keyvault/upsert` | **open** (same write, different door) | loopback + audit |
| `POST /api/vault/ingest-env` | **open** | loopback + audit (non-dry-run only) |
| `POST /api/vault/ingest-pm` | **n/a (new)** | loopback + audit (non-dry-run only); dry-run default |
| `GET /api/keys/{id}/secret` | loopback + intent + audit | unchanged |

### Why mutations get loopback + audit but not the intent header

The header exists to defeat drive-by *reads* from a page the user has open: a
browser cannot attach a custom header cross-origin without surviving a
preflight. Mutations are already largely protected from that specific attack —
they take a JSON body, and `application/json` is not a CORS-simple content type,
so a form-based CSRF post cannot reach them either. Meanwhile the shipped
consoles (`webui/index.html`, the Next app) issue `DELETE` and `PATCH` without
the header, and a gate that breaks the only UI gets deleted within a week.

Loopback is the control that was genuinely missing. A remote `DELETE
/api/keys/{id}` destroys a credential the user may have no other copy of; a
remote rotate silently swaps the secret every other surface is about to fetch.
The bind address defaults to `127.0.0.1`, but a default is a preference, not a
control.

### Gaps found and fixed alongside

- **`webui/index.html` "copy secret" was broken.** It fetched
  `/api/keys/{id}/secret` with no header, got a 428, and copied `""` to the
  clipboard — silently, since it never checked `res.ok`. Now sends the header
  and surfaces the status. This is the failure mode a gate without a matching
  client always produces, and it is worth checking for on every new gate.
- **Test clients were not loopback.** `TestClient`'s default peer host is the
  literal string `testclient`, so the new guard correctly rejected it. The
  fixtures in `test_openvault.py`, `test_accounts_custody.py`, and
  `test_env_ingest.py` now pass `client=("127.0.0.1", 5555)`. The guard was not
  weakened to accommodate them — adding `"testclient"` to `_LOOPBACK_HOSTS`
  would have shipped a bypass string in production code.

### Gaps found and NOT fixed (deliberate, tracked)

- **`crypto.mask_secret` shows the first 4 characters** (`sk-a…********`), never
  the last 4. Netie's Setup UI shows `first4…last4`, which it derives from the
  plaintext it already holds in `user.env`, not from this API. Nothing to change
  in OpenVault; noted so the two masks are not confused for the same thing.
- **precheck egress / 404-as-ok** remain open in `BACKEND_HONESTY_AUDIT.md` §1.
  Item 2/3 (no KDF / no unseal) are closed by the sealed-state rows below when a
  passphrase is configured. Item 5 (GitHub PAT plaintext `pat.json`) is closed:
  the ship PAT is a sealed KeyVault row (`github-ship-pat`); legacy `pat.json` is
  migrated once then deleted. DPAPI alone still auto-unseals on process start —
  that is intentional until an operator sets a passphrase.

---

## 1b. Sealed-state gates (passphrase unseal)

When `master.key` is wrapped with `passphrase-scrypt`, the process starts
**sealed**: the Fernet master key is not in memory. DPAPI/`plain` wraps without
a passphrase keep the previous auto-unseal behaviour (copy-protection only).

| Route | Gate when passphrase configured |
|-------|----------------------------------|
| `GET /api/vault/status` | open — reports `sealed`, `passphrase_configured`, `wrap_method`, `plaintext_backup_present` |
| `POST /api/vault/passphrase` | loopback + unsealed (rewraps live master key; warns if bak present, does not refuse) |
| `POST /api/vault/unseal` | loopback — loads key; wrong passphrase → 401 |
| `POST /api/vault/lock` | loopback — drops in-process key material |
| `POST /api/vault/backup/retire` | loopback + unsealed — unwrap live key, byte-compare bak, delete on match (DR-0010 c) |
| `GET /api/keys/{id}/secret` | loopback + intent + **unsealed** + audit |
| `GET /api/secrets/{id}/reveal` | loopback + intent + **unsealed** + audit |
| `POST/PATCH/DELETE` keys + secrets + keyvault upsert + account incident | loopback + **unsealed** + audit |
| `POST /api/vault/ingest-env` (non-dry-run) | loopback + **unsealed** + audit |
| `POST /api/vault/ingest-pm` (non-dry-run) | loopback + **unsealed** + audit; dry-run default writes nothing |
| `POST/DELETE /api/ship/github/pat` | loopback + **unsealed** (PAT in KeyVault row `github-ship-pat`; no `pat.json` token) |
| `GET /api/keys`, `GET /api/secrets` | open, masks only — no decrypt when masks are stored |

While sealed, reveal/mutate return **403** with an honest `vault is sealed…`
detail — they do not attempt decrypt and do not return plaintext.

### 1c. `master.key.v0.bak` (DR-0010, proposed)

v0 migration still writes `master.key.v0.bak` (raw Fernet key) so wrap failure
stays recoverable. That file is a copy-open hole until retired.

- `GET /api/vault/status` reports `plaintext_backup_present` even when the vault
  is unsealed. The `:3010` vault panel warning is **not** gated on `sealed`.
- `POST /api/vault/backup/retire` unwraps the live wrap via `keywrap.unwrap`,
  byte-compares to the bak, and deletes only on match. Loopback + unsealed.
  Mismatch refuses. Audit event: `vault_backup_retired`.
- Load **never** treats the bak as `master.key`. A folder of `keys.db` + bak
  with no live wrapped key must not yield plaintext.
- Do not dump live password CSVs until status shows `plaintext_backup_present`
  false after retire.

---

## 2. Password + payment-card secrets (`vault/secrets.py`)

New table `secrets` in the **same** `keys.db`, sealed with the **same** master
key. One master key, one thing to back up, one thing to lose — the "no second
key vault" lock is about custody, not table count.

Separate table rather than a `kind` column on `keys` because `keys` is
load-bearing for routing (provider, role, priority, precheck, fallback
breakers). A card has none of those, and every consumer of `/api/keys` —
AirGPT, FreeIDE, Netie — would have had to learn to skip rows it had never seen
before. Nothing in fallback, precheck, or the proxy can reach a card.

### Kinds

| Kind | Sealed payload | Clear metadata |
|------|----------------|----------------|
| `api_key` | existing `keys` table, unchanged | label, provider, role, base_url, priority |
| `password` | the password | label, username, url |
| `payment_card` | the PAN, and only the PAN | label, brand, last4, exp_month, exp_year, cardholder |

Lifecycle mirrors keys: `active` → `revoked` \| `rotated` \| `compromised`, with
`replaced_by` chaining a rotated record to its replacement.

### PCI posture

- **CVV/CVC is never accepted or stored**, encrypted or otherwise. PCI DSS
  forbids retaining it after authorization, and OpenVault does not authorize
  anything, so there is no window in which holding it is legitimate. `POST
  /api/secrets/cards` with a `cvv` field returns **400 with the reason**, rather
  than dropping the field silently — a caller that believes it stored a CVV will
  build a checkout flow on a field that is not there.
- **`brand` / `last4` / expiry are stored in the clear on purpose.** They are
  what a chooser UI needs, and they cannot be used to charge a card.
- **No public record type carries plaintext.** `SecretRecord` holds a mask only,
  so `asdict()` into a JSON response, a log line, or a traceback cannot leak a
  PAN by accident. Plaintext leaves the module through exactly one function,
  `SecretStore.reveal`.
- **PAN is Luhn-checked and normalized on write**, brand detected from the IIN.
  A rejected PAN is never echoed back in the error, never logged, never audited.
- **Password masks reveal nothing but a rough length** (`••••••••`), unlike API
  key masks. For an API key `sk-a…` is a useful non-secret discriminator between
  two rows; for a password the first four characters are a meaningful head start
  on guessing the rest.
- **Payload changes are `rotate`, not `update`.** `PATCH /api/secrets/{id}`
  touches metadata only. Replacing a PAN in place would erase that the old one
  ever existed, and "which card was on file in March" is exactly the question an
  audit has to answer. Same reason `revoke` keeps the ciphertext until an
  explicit `DELETE`.

### Routes

| Route | Gate |
|-------|------|
| `GET /api/secrets?kind=&account_id=` | open, masks only — no decryption on this path |
| `POST /api/secrets/passwords` | loopback + audit |
| `POST /api/secrets/cards` | loopback + audit (`brand`, `last4` only) |
| `PATCH /api/secrets/{id}` | loopback + audit |
| `DELETE /api/secrets/{id}` | loopback + audit |
| `POST /api/secrets/{id}/revoke` | loopback + audit |
| `POST /api/secrets/{id}/rotate` | loopback + audit |
| `GET /api/secrets/{id}/reveal` | **loopback + `X-OpenVault-Reveal: intentional` + audit** |

A reveal also stamps `last_revealed_at` on the record itself, so deleting
`secret_audit.jsonl` is not a clean slate.

### Audit trail

One file, `~/.openvault/secret_audit.jsonl`, one JSON object per line. Events:
`secret_reveal`, `key_create`, `key_update`, `key_delete`, `key_revoke`,
`key_rotate`, `account_incident_kill`, `keyvault_upsert`, `env_ingest`,
`password_create`, `card_create`, `secret_update`, `secret_delete`,
`secret_revoke`, `secret_rotate`, `gate_denied`, `gate_bypass_attempt`,
`ship_inject`, `ship_inject_refused`.

Gate deny events (`gate_denied` from `/api/gate/check` or leave-machine execute
refusals; `gate_bypass_attempt` when the client sends `bypass` / `bypass_gate` /
`force` / `skip_rules` / `ignore_gate`) record action, reason class, and client
host only — never secret material. `ship_inject` records env names + source ids
only (OpenVault#28); values never enter the audit file.

Writes are best-effort by design: a failed audit write must not deny the user an
operation they are entitled to, but it logs at `error`. The audit file is not a
second place a secret is allowed to exist — card events record `brand` and
`last4` only, and tests assert the PAN and password never appear in the file.

---

## 3. Offline key piles (import staging)

OpenVault is SoT. A desktop folder of pasted keys is **not** a second vault —
it is a temporary import source, same class as process env (`vault/env_ingest.py`).

| Location | Role |
|----------|------|
| `OPENVAULT_HOME/keys.db` | Encrypted custody (live SoT) |
| `OPENVAULT_HOME/import/*.keys.env` | Operator staging only; path is under `.openvault/` so git ignores it |
| `OPENVAULT_HOME/import/*.csv` | Official Google / Apple / Chrome password-manager dumps; ingest via `POST /api/vault/ingest-pm` (dry-run default) |
| AirGPT `env.local` / Netie `user.env` | Offline **cache** synced *from* OpenVault — never the paste target for a new pile |
| Provider doc scrapes (`Free API.txt`, etc.) | Catalog notes only — never live secrets |

Paste format for the next pile: env-style lines (`PROVIDER_API_KEY=...`). A
human-readable template lives with the operator notes at
`D:\Netie\Free APIs for OpenVault Free\KEYS_PILE_FORMAT.md` (outside this repo).
After ingest + precheck `ok`, delete the staging `.env`. Do not leave secrets in
curl examples or markdown tables.

Bulk UI ingest (`POST /api/keys/ingest`) stays gated on AirGPT ClipDrop —
[`CLIPDROP_CONTRACT.md`](CLIPDROP_CONTRACT.md). Until that ships, loopback
`POST /api/keyvault/upsert` / `POST /api/keys` is the supported path.

### Password-manager CSV (`POST /api/vault/ingest-pm`)

Google Password Manager, Apple Passwords, and Chrome export shapes. Dry-run
defaults **true**. Non-dry-run is loopback + unsealed and writes sealed
`password` rows (and `payment_card` without CVV) through `SecretStore`. CVV /
security-code columns are stripped with an explicit reason and never stored.
Empty passwords are skipped. Synthetic fixtures only in git — never commit a
real dump. No scraping Google/iCloud. No autofill.

### Another laptop you own (`openvault home pack`)

Not CSV. Not a cloud export. Not decrypt. Copies the **already sealed**
`OPENVAULT_HOME` into a zip (`openvault-home.ovpack.zip`).

- Allowed only when `master.key` is `passphrase-scrypt` and `master.key.v0.bak`
  is gone.
- DPAPI / plain wrap is refused (that pair is this Windows user only).
- `import/` staging is left out (those files are plaintext).
- Windows Hello / iPhone passkey does **not** travel. Unseal on laptop 2 with
  the same passphrase, then register a passkey on that box.

```
python apps/cli/openvault_cli.py home pack --out D:\openvault-home.ovpack.zip
python apps/cli/openvault_cli.py home unpack D:\openvault-home.ovpack.zip --to C:\Users\You\.openvault
```

Then on laptop 2: clone this repo, `cd OpenMW && uv sync`, npm in `apps/web`,
`OPENVAULT_HOME` = the unpacked folder, `openvault up`, unseal.

---

## 4. Netie Space retrieve contract

Netie is a thin client. `OpenVaultKeySync.SyncApiKeysAsync` does exactly three
things, all pinned by `tests/test_netie_thin_client_sync.py`:

1. `GET /api/healthz` — soft-fail to local keys when the vault is down.
2. `GET /api/keys` — keep only `enabled` **and** `lifecycle == "active"`.
3. `GET /api/keys/{id}/secret` with the intent header, per surviving key.

**Rotation is why that filter matters.** Rotating mints a new row and disables
the old one. If the filter and the lifecycle values ever drift apart, Netie
silently keeps writing a dead key into `user.env` and every AI call fails with
an auth error that looks like a Netie bug. `test_rotate_then_resync_yields_only_
the_new_secret` pins the whole loop.

**Cards and passwords never reach Netie.** They are not in `/api/keys`, so the
list Netie iterates cannot hand it a PAN. Structurally,
`EnvLoader.SaveUserApiKeys` also takes four fixed provider slots — there is no
parameter a card could occupy. When Netie needs card autofill later, the shape
is a deep-link into the OpenVault UI or a per-use `GET /api/secrets/{id}/reveal`
that is never written to disk. Not `user.env`.

### 4b. Agent thin-client retrieve (`openvault secret get`)

Grok / Claude Code retrieve keys and site passwords over loopback HTTP, using
the existing reveal gates (`X-OpenVault-Reveal: intentional`). The client
**hard-denies `payment_card` / PAN** even if a naive agent asks — it never
calls reveal for a card row. Retrieved passwords are never written under
`OPENVAULT_HOME`. A sealed vault fails closed with a sealed/locked error.

```
openvault secret get <id-or-label> --kind password
openvault secret get <id-or-label> --kind key
```

---

## 5. Threat notes

### 4.1 The `127.0.0.1:5000` trust boundary

Loopback HTTP, no TLS, no auth. What it does and does not buy:

- **Does:** keeps the vault off the LAN. Combined with the intent header it
  stops a web page the user has open from reading keys, and it stops a device on
  the same network from deleting them.
- **Does not:** separate processes. **Any process running as the user can read
  every secret** — it can call the API with the header, or just read
  `master.key` and `keys.db` directly. Adding cards does not change this
  boundary; it changes what is behind it. That is the honest reason cards must
  not also be copied into a second location.
- **Does not:** survive a port-forward or a `--host 0.0.0.0` override. The
  loopback guard is now enforced in code rather than left to the bind default,
  so a misconfigured bind fails closed on custody routes instead of exposing
  them.

Next step if this needs to be real: a Windows named pipe or a Unix socket
instead of a TCP port, which gets peer-process identity for free. TLS on
loopback would encrypt a channel that is not the weak part.

### 4.1a App grants: the pairing code is the process boundary

`POST /api/local/grants/{id}/decide` used to need only loopback plus
`{"approve": true}`, so any process on the box could approve any other app's
grant and take the `ov_` token. The grant now mints a pairing code that is
returned **once**, to the app that asked, and the decision must carry it back
(`hmac.compare_digest`, so a rejected guess does not report how much of the
code was right). `GET /api/local/grants` and `GET /api/local/grants/{id}` no
longer include the code -- if they did, a second process would just read it and
replay it. Five wrong codes burn the grant, because 4 hex characters is 65536
guesses and loopback rate-limits nothing.

What this does **not** fix: a hostile process running as the user still reads
`master.key` and `keys.db` off disk, and can still start grants of its own that
the human might approve. The code binds *which asking process an approval
belongs to*. It is not a sandbox. See KB `A-0009`.

### 4.2 Netie's offline cache is plaintext, not DPAPI

The handoff assumed "DPAPI cache = AI keys only". Half of that is right and the
important half is backwards:

| Netie store | Protection |
|-------------|------------|
| `%LOCALAPPDATA%\NetieSpace\user.env` (AI provider keys) | **plaintext lines on disk** |
| `PasswordVaultService` (offline password fallback) | DPAPI, `CurrentUser` |
| `LicenseStore` entitlement + session | DPAPI, `CurrentUser` |
| `UsageFootprintStore` | DPAPI, `CurrentUser` |

So the one cache that holds live cloud-provider API keys is the one that is not
DPAPI-wrapped. This is a Netie-side fix (`EnvLoader` should `ProtectedData.
Protect` the file the way `LicenseStore` already does), listed here because it
is the weakest link in the custody chain this document describes and it is not
visible from inside OpenVault. Until it lands, treat `user.env` as equivalent to
having the keys in a text file — because it is one.

### 4.3 Cards stay in OpenVault

No Netie surface stores card data, and no OpenVault surface exports it. The
enforcement is structural, not conventional: cards are not in `/api/keys`,
`SecretRecord` has no plaintext field, and `SaveUserApiKeys` has four fixed
provider parameters. Any future card autofill in Netie must reveal per use and
hold the value in memory only.

### 4.4 Leave-machine gate

Cards and passwords are custody-only. They are not routable credentials, so they
never enter the proxy, fallback, or precheck paths, and nothing ships them
upstream. Any future flow that would move a card off the machine goes through
the OpenVault deploy/leave-machine gate (`OpenMW/openmw/openvault/ship/gate.py`), same as any other
secret — PRODUCT_ROLES ownership lock 3.

---

## 6. Tests

| File | Pins |
|------|------|
| `tests/test_secrets_custody.py` (21) | PAN/password never in the DB file, never in a list response, never in the audit log; reveal denied without the header (428) and off loopback (403); CVV refused; Luhn and expiry validation; rejected PAN not echoed; brand detection; mutations loopback-only; rotate chains old→new; metadata patch cannot replace a payload |
| `tests/test_master_key_backup_custody.py` | DR-0010 (c): bak present on status while unsealed; retire verifies then deletes; mismatch refuses; copy-open of bak+db yields no plaintext |
| `tests/test_pm_csv_import.py` | Google/Apple/Chrome dialects; dry-run writes nothing; CVV stripped; sealed fails closed |
| `tests/test_agent_secret_retrieve.py` | key+password reveal; payment_card hard-deny; sealed fail-closed; no password cache file |
| `tests/test_netie_thin_client_sync.py` (6) | Netie's exact sync loop; rotate → re-sync yields only the new secret; revoked stops syncing; masks never carry the full secret; cards/passwords invisible to the key sync; missing header fails closed |
| `tests/test_secret_reveal_gate.py` (4, pre-existing) | the original three controls on the key reveal route |
| `tests/test_secure_box_site_ticket.py` | ticket site binding (section 7a): matching site, lookalike host, missing saved site, reused and expired ticket, value never in a response or audit line |

Run: `cd OpenMW && .venv/Scripts/python -m pytest tests/test_secrets_custody.py
tests/test_netie_thin_client_sync.py tests/test_secret_reveal_gate.py -q`

---

## 7. The simple Vault page, and one use at a time (`vault/vault_items.py`)

One list over the same two tables. A provider key stays in `keys`, a sign-in stays in `secrets`
(new kind `service` for a sign-in with several fields, such as a mailbox). Same `keys.db`, same
master key. The new tables (`vault_items`, `vault_apps`, `vault_item_grants`, `vault_tickets`,
`vault_item_uses`) hold no value.

| Route (all `POST`) | Who | What |
|--------------------|-----|------|
| `/api/vault/box/{services,items,items/get,uses,apps}` | admin token, loopback | list. No route returns a value |
| `/api/vault/box/items/{add,replace,test,remove,allow,disallow}` | admin token, loopback, unsealed (`disallow` works while sealed) | change |
| `/api/vault/box/join/{grant_id}` | admin token, loopback, pairing code | let an app in |
| `/api/consumer/*` (the same names, plus `state`) | the app's own `ovc_` token, loopback, unsealed, no browser header | the app's own items, and what it was given |
| `/api/consumer/tickets`, `/api/consumer/tickets/redeem` | same | leave to read one item once, then the one read |

Rules, each with a test in `tests/test_vault_items.py`:

- **One place a value leaves:** `tickets/redeem`. A ticket is random, kept as a hash, for one item,
  one app and one helper, works once and for 60 seconds. The use is written to `vault_item_uses`
  and to `secret_audit.jsonl` before the value goes out. No audit line, no value.
- **Never to a browser page.** A request with `Origin`, `Referer`, `Cookie` or any `Sec-Fetch-*` header is
  refused before the token is looked at.
- **Never released, with or without a grant:** cards, identity numbers, recovery codes, TOTP seeds, and AI
  keys. An AI key is a pooled `keys` row that FreeRoute spends. Order, caps and prices are unchanged.
- **An app cannot let itself in.** The asking app holds the pairing code, so loopback and the code are
  not enough here: a `scope: "vault"` request is refused by `/api/local/grants/{id}/decide` and needs
  the admin token. An `ovc_` token opens nothing else, and an `ov_` key or the admin token does not
  open `/api/consumer/*`.
- **Add and replace are tested first** (`vault/service_catalog.py`). A service that says no saves nothing. A
  service that does not answer is saved only when the caller says so, and shows as not tested.
- **Replace** keeps the id. The old `secrets` row is kept as `rotated`, as before. **Take away** deletes the row and
  every row it replaced; the log of uses stays.

Added after an independent attack on this page (each with a test):

- **A saved secret never follows a new address.** Changing host, port, site or shop needs the secret typed again. A
  test or a replace of an AI key goes to the address saved with that key, not to the catalog's.
- **Written down before it is sent.** Add, replace and test write their audit line first. No line, no call.
- **Only the asker collects its token.** `POST /api/local/grants` returns `poll_secret` once; a vault grant is not
  polled without it. The id is on a list and proves nothing. (A `model` grant still answers an old client without one.)
- **One live copy.** Of several replaces at one moment one wins, the others get 409. An add that fails keeps nothing.
- **What the person stopped stays stopped.** The app cannot allow that helper again; the person can.

What this does not do: an app that added a secret knew it already, and could use it under another helper name. To end
that, take the item away or shut the app out. The helper name is what the app says. OpenVault knows which app is asking by its
token; it cannot see inside that app. And section 4.1 still holds: a hostile process running as the
same user can read `master.key` and `keys.db` when no passphrase is set.

### 7a. Binding a ticket to one site (Secure box, section 6)

`POST /api/consumer/tickets` takes an optional `"site"` — a bare host, lower case, no scheme, no
port, no path (`vault/site_binding.py`). When given:

- The item must already have a saved site (`item.site`, read from either a bare host or a full
  URL the item was added with — `site_binding.host_of`). No saved site, no ticket: 422 `no_site`.
- The ticket is stamped with the requested site (`vault_tickets.site`), not re-checked until
  redeem. `tickets/redeem` compares the item's *current* saved site against that stamp, exactly
  (`site_binding.site_matches`) — `example.com` does not match `example.com.evil.test` or
  `examp1e.com`, and nothing here does a prefix or suffix check.
- A mismatch burns the ticket (`spent_at` is set in the same write as the check) and `redeem`
  refuses with `why: "site_mismatch"`. It is a refusal, not a retry: redeeming the same ticket
  again answers `why: "spent"`.
- A ticket with no `"site"` behaves exactly as before. `redeem` keeps returning the item's
  `"site"` either way, so Crew can check again itself at fill time.

Tests: `tests/test_secure_box_site_ticket.py`.
