---
status: proposed
date: 2026-12-01
decision-makers: founder
---

# DR-0018 - Phone companion, compatibility, and sync between computers

## Context and Problem Statement

The founder asked five things: how OpenVault gets onto a phone, which systems
it runs on, whether devices can sync, how a phone sends answers back, and what
would have to change.

Today the custody API (`:5000`) and the console (`:3010`) answer on
`127.0.0.1` only. This is on purpose. `require_private_bind` refuses a public
bind, `_require_loopback` guards custody routes, and console admin routes need
Host `127.0.0.1`, a same-origin proof, and a console session value
(`apps/web/src/server/authz/loopbackVaultAdmin.ts`, `consoleSession.ts`). A
phone cannot reach any of it, and nothing in this record changes that.

Branch `ui/phone-layout` made the console usable at phone width (bottom bar,
six page groups, 44px touch targets). That only helps a narrow window or a
touch laptop. No phone can open it today.

## Decision Drivers

- Keys SoT is OpenVault, one vault per person (`PRODUCT_ROLES.md` locks 1 and
  5, KB `F-0030`). Netie and agents are thin clients.
- DR-0002: no public cloud, no secrets on the wire, peers never remote-exec.
- SECRETS_CUSTODY 4.1: loopback separates machines, not processes.
- SECRETS_CUSTODY 4.1a: the grant pairing code binds an approval to the app
  that asked. A phone must not weaken that.
- DR-0017: passkeys wrap the master key, `rpId` is `127.0.0.1`, and passkeys
  do not travel with a home pack.
- A phone browser only gets WebCrypto keys, service workers and WebAuthn on a
  secure context (HTTPS with a trusted certificate). Plain
  `http://192.168.x.x` is not one.

## 1. Adding a phone

| Option | What the phone can do | Reach | Verdict |
|---|---|---|---|
| (a) Phone as passkey only | Unseal at the computer via iPhone hybrid QR (DR-0017) | Bluetooth proximity to the computer | Exists. Keep. |
| (b) Paired companion, narrow scope | Approve or deny app requests, lock the vault, read key health | Home network | Yes, with the transport below |
| (c) Away from home via the user's own VPN | Same as (b) | User's tailnet / WireGuard | Yes, same build as (b) |
| (d) Hosted cloud relay | Same as (b) plus push | Anywhere | No |

Why (d) is out. A relay we run would sit between the phone and the vault. It
would see every approval, need accounts, and hold state for every user. One
breach could approve grants on every user's machine. It is the "public cloud"
DR-0002 rejected and a leave-machine path the gate does not cover.

Why plain home-LAN HTTP is out. Without a trusted certificate the companion
page is not a secure context. Any device on the Wi-Fi could alter the page in
transit and take the device key. A self-signed certificate gets a warning page,
and browsers refuse service workers on a page with a certificate error.

So (b) and (c) are one design over one transport: the user's own tailnet.

- `tailscale serve` (or `tailscale cert`) gives the computer a real HTTPS name
  under `*.ts.net`. The phone gets a secure context with no warning.
- At home, tailnet traffic goes direct over the LAN. Away, it goes over
  WireGuard. Tailscale's DERP relays only carry encrypted WireGuard packets.
  They cannot read or change a message. That is a packet relay, not the
  message relay rejected in (d).
- Users who will not use Tailscale can self-host Headscale or plain WireGuard.
  Without any of these, the companion is not offered.

### Recommendation in phases

| Phase | Scope | Tier |
|---|---|---|
| 0 (now) | (a) only. Document iPhone hybrid unseal. Ship `ui/phone-layout` for narrow windows. | standard |
| 1 | Companion listener, QR pairing, `health.read` and `vault.lock` only | full |
| 2 | Add `grant.decide`, with the pairing code typed on the phone and user verification on the phone. First close loopback self-approval (section 4). | full |
| 3 (maybe) | Plain home LAN without a VPN, only through a native app that pins the certificate from the QR | full, separate DR |

Phase 1 ships the two actions that cannot hand out anything. Phase 2 adds the
one action that can, after phase 1 has run for a while.

### Companion shape

- A separate listener on `127.0.0.1:5443`, off by default. `tailscale serve`
  forwards tailnet HTTPS to it. The custody API and console binds do not change.
- It trusts no socket peer. Every request must be signed by a paired device,
  including requests from loopback (a forwarder makes tailnet traffic look
  local).
- It serves its own static page from `OpenMW/openmw/openvault/static/companion/`.
  No new npm root.
- It calls in-process functions (`state_seal.lock`, `decide_grant`, a health
  summary). It never proxies to `:5000` and never reads `admin_token`.
- It refuses a `Host` other than its tailnet name (or `127.0.0.1:5443` if the
  forwarder rewrites it), and on a POST an `Origin` other than its tailnet
  origin. That stops DNS rebinding and other pages open on the computer.
- The page has a strict CSP (`script-src 'self'`, no inline script) and shows
  every server string as text. `client_name` and `label` are chosen by
  whatever app asked, and a script injected into this page could sign with the
  device key.
- Tailscale Serve only, never Funnel. The companion refuses to start if Funnel
  is on for its port or if any Serve target is `:5000` or `:3010`. It adds the
  Serve mapping when it starts and removes it when it stops, binds `:5443`
  exclusively, and answers 404 for unknown paths. Nothing else can answer as
  the phone's origin while it is down, and a planted service worker is dropped
  on its next update check.
- On a shared or work tailnet, other members can reach the port. The docs say
  to limit it to the user's own devices in the tailnet ACL. The `*.ts.net`
  name is public in certificate logs, so pick a plain machine name.

### Pairing

1. On the Connections page (`/peers`, signed-in console), the user turns the
   companion on and picks "Pair a phone".
2. The console shows a QR: companion URL, a one-time pairing secret (128-bit
   random, 5 minute TTL, single use), and the companion's public key.
3. The phone page makes a non-extractable ECDSA P-256 key in WebCrypto
   (IndexedDB) and sends its public key plus an HMAC of it under the pairing
   secret. From phase 2 it also registers a passkey for the tailnet origin.
4. The phone and the console both show a short fingerprint of the device key.
   The user checks they match, then confirms on the computer with Windows
   Hello, a DR-0017 passkey, or the passphrase. A console click alone is not
   enough: any process running as the user can read `admin_token` and mint a
   console session. The device name is what the phone claims; it is a label,
   not proof. Nothing is paired until then.
5. A second attempt with the same secret cancels the pairing and warns (a
   photographed QR). One device per QR.
6. The device public key lands in `OPENVAULT_HOME/companion_devices.json`.
   Public keys only. Every new pairing shows a tray notice.
7. Revoke from the Connections page. Revoke is immediate. Rotating
   `admin_token` does not revoke devices; "Revoke all" does. A device unused
   for 30 days expires, because a phone stolen while away cannot be revoked
   until the user is back at the computer.

Devices are per computer. `home pack` leaves `companion_devices.json` out, the
same way passkeys do not travel.

## 2. Compatibility

| Surface | Status today | Notes |
|---|---|---|
| Windows desktop (Electron) | Primary, in use | DPAPI or passphrase wrap. Windows Hello passkey. `Open-OpenVaultConsole.ps1` sign-in. |
| macOS desktop (Electron) | Code paths exist (`darwin` window and tray branches) | Not verified on a Mac. No DPAPI, so passphrase wrap. Touch ID passkey per DR-0017. No `.ps1`; sign in through the desktop shell link or a pasted token. |
| Linux desktop (Electron) | Runs; FreeBuild E2E is Linux-only | Not verified as a desktop app. Passphrase wrap. Most distros have no platform passkey. |
| Console at phone width | `ui/phone-layout` | Reachable only on the computer itself. |
| iOS Safari companion | Phase 1 | Secure context via `*.ts.net`. Add to Home Screen for an icon. Web Push only after install (iOS 16.4+), and not in phase 1. |
| Android Chrome companion | Phase 1 | Installable PWA. Same secure-context rule. |

PWA or native app:

| | Installable PWA | Native app |
|---|---|---|
| Build | Static files, no store review | Two store apps, signing, review |
| Device key | WebCrypto, non-extractable, IndexedDB | Secure Enclave / Android Keystore |
| Needs a trusted certificate | Yes, hence the tailnet | No, can pin the fingerprint from the QR |
| iOS storage eviction | Possible if unused for weeks; re-pair | No |

Recommendation: PWA first. A native app only if phase 3 is wanted.

Push notifications go through Apple or Google push services. Payloads are
encrypted end to end, but it is still a third party. Phase 1 and 2 poll while
the page is open. Push is a separate decision, content-free if ever.

## 3. Sync between devices

Today: one vault per computer. `openvault home pack` copies the sealed home to
a second laptop by hand (passphrase wrap only, no `.bak`, no `import/`). Netie
and agents are thin clients over loopback on the same computer.

| Option | Problems |
|---|---|
| One primary vault, others are thin clients over the network | Needs reveal (`GET /api/keys/{id}/secret`) off loopback. That is the boundary this estate keeps. Not now. |
| Two-way sync of `keys.db` | Rotation mints a new row and disables the old one. Two boxes rotating apart leave two active keys, and Netie's `enabled` + `active` filter picks the wrong one. Revocation and incident kill-switches lag until the next sync, so a revoked key stays live on the other box. Needs the same master key on both, tombstones, and merge rules for sealed blobs. Breaks lock 5 in practice. |
| One primary, one-way refresh | Re-pack on the primary, replace the copy on the secondary. Never merge back. Mark the copy read-mostly. |

Recommendation: one primary vault. Keep `home pack` for moving or a spare.
Add a one-way "refresh from primary" later if asked. No two-way sync. Passkeys,
`admin_token` and paired phones stay per computer.

A one-way copy has the same revocation lag: a key revoked on the primary stays
live on the copy until the next refresh. Revoke at the provider, or refresh
the copy right away.

## 4. Phone to computer messages

Every message is one signed envelope:

```
{ device_id, type, body, nonce, issued_at, expires_at, origin }
```

- `nonce` comes from `GET /companion/challenge`. The server issues it, it is
  single use, and it lives 60 seconds by the server's clock. The phone's
  `issued_at` and `expires_at` are checked (at most 60 seconds apart) but
  never trusted alone. Outstanding nonces are capped, since the challenge
  route needs no signature.
- `origin` is the companion's tailnet HTTPS origin. A message for another
  computer fails.
- The signature is ECDSA P-256 by the paired device key, over the exact bytes
  received. The server verifies those bytes, then parses them. It does not
  re-canonicalize.
- The server checks, in order: device known and not revoked, signature, nonce
  unused and fresh, `type` on the allowlist, `body` against a strict schema.
  Any failure is a 401 or 403 with no detail about which check failed.
- Rate limit per device and overall. Every accepted or refused message is
  written with `_audit_custody`, with `device_id`.

| Type | Body | Phase | Effect |
|---|---|---|---|
| `health.read` | none | 1 | Sealed or not, key counts by lifecycle, rotation age, pending grant count with `client_name` and `label` |
| `vault.lock` | none | 1 | `state_seal.lock()` |
| `grant.decide` | `grant_id`, `approve`, `user_code` | 2 | `decide_grant(...)` with the same code rule, 5-wrong-codes burn, and 15-minute grant TTL |

`grant.decide` notes:

- The user types the pairing code the asking app showed. If they cannot see
  it, they cannot approve. That is intended.
- It also carries a WebAuthn assertion with user verification (Face ID,
  fingerprint or PIN) from the passkey made at pairing, over the same nonce.
  The server checks the origin and challenge in it. A thief with an unlocked
  phone cannot approve. A synced passkey is fine: it is useless without the
  device key, which stays on the phone.
- Gap to close before phase 2: the asking app holds its own code and can call
  loopback `POST /api/local/grants/{id}/decide` itself today, with no human.
  Phase 2 makes decide need a human proof (the signed-in console with a fresh
  Hello or passkey check, or a companion message as above). Without that, a
  phone approval adds a button, not a check.
- The `ov_` token goes to the asking app through `/poll`, as today. It never
  goes to the phone.
- Deny needs the code too, as today (`app_grants.py`). This record does not
  change that.

Never sent to the phone or accepted from it: key or password values, card
data, masks of identity numbers, `admin_token`, the console session value,
`master.key` or any wrap of it, passkey PRF output, the passphrase, and the
`ov_` token. There is no unseal, reveal, export, rotate, delete, or settings
message. Unseal stays at the computer (passphrase, Hello, or DR-0017 hybrid).

## 5. Threats and what would change

| Threat | Control |
|---|---|
| Someone on the Wi-Fi | No LAN listener. Tailnet only, TLS with a trusted cert. |
| Rogue Wi-Fi or DNS on the phone | WireGuard plus TLS to the `*.ts.net` name. A rogue network cannot get that certificate. |
| Stolen unlocked phone | Can lock and read counts. Cannot approve: needs the asking app's code and the phone's user verification. Revoke from Connections; idle devices expire after 30 days. |
| Replay of a captured message | Server nonce, single use, 60 s by the server's clock, origin bound. |
| DNS rebinding to `:5443` | `Host` and `Origin` checks, and every action needs a device signature. |
| Script injected into the phone page | Strict CSP, server strings shown as text only. |
| Another member of a shared tailnet | Device signature on every action, 128-bit pairing secret, tailnet ACL limited to the user's devices. |
| Funnel on, or something else on `:5443` | Companion refuses to start with Funnel on, owns the Serve mapping only while it runs, binds exclusively. |
| Local process approves its own grant | Possible today without the companion (see `grant.decide` notes). Must be closed before phase 2. |
| Local process pairs a fake phone | A process running as the user can mint a console session, so pairing confirmation needs Hello, a passkey or the passphrase, and every pairing shows a tray notice. This raises the bar; it does not beat SECRETS_CUSTODY 4.1, since that process can read `master.key` anyway. |
| `tailscale serve` pointed at `:5000` or `:3010` | Tailnet traffic would look like loopback and pass the custody peer check, which reads no headers. Required in phase 1, not a follow-up: the companion's start check above, and `:5000` and `:3010` refuse any request carrying a `Tailscale-User-Login` header. |
| Pairing QR photographed | 5-minute, single-use secret; a second attempt cancels the pairing; fingerprints must match on both screens; confirmation needs Hello, a passkey or the passphrase. |

Files that would change. All are full tier unless marked.

| File | Change | Full-tier area |
|---|---|---|
| `OpenMW/openmw/openvault/companion/` (new: `app.py`, `devices.py`, `envelope.py`, `tailscale.py`) | Listener, device store, envelope and WebAuthn verify, Host/Origin checks, Serve and Funnel start check (subprocess with `check=` and `timeout=`) | auth, keys, custody |
| `OpenMW/openmw/openvault/app.py` | Start the companion listener when enabled; console routes `/api/companion/pair`, `/api/companion/devices`, `DELETE /api/companion/devices/{id}`; phase 2: decide needs a human proof | auth, custody |
| `OpenMW/openmw/openvault/vault/http_guard.py` | Admin gate on `/api/companion/*`; never admit the companion port by peer; refuse `Tailscale-User-Login` on `:5000` | HttpGuard, admin_token |
| `OpenMW/openmw/openvault/vault/system_plane.py` | Bind policy for `:5443` (loopback only) | custody |
| `OpenMW/openmw/openvault/vault/app_grants.py` | Unchanged in logic; add a caller tag for audit | auth |
| `apps/cli/openvault_cli.py` | `home pack` excludes `companion_devices.json` | custody |
| `apps/web/src/server/authz/loopbackVaultAdmin.ts` | Add `/api/companion` to `CONSOLE_ROOTS` | admin_token |
| `apps/web/src/server/authz/routeGuard.ts` | `/api/companion/` local-only; refuse `Tailscale-User-Login` on `:3010` | HttpGuard |
| `apps/web/src/proxy.ts` | Same routing for the new root | HttpGuard |
| `apps/web/src/app/peers/page.tsx` | Pair QR, device list, revoke | standard (calls full-tier routes) |
| `apps/shell/electron/main-openvault.js` | Optional tray item "Pair a phone" | standard |
| `OpenMW/openmw/openvault/static/companion/` (new) | Phone page and manifest | standard |
| `docs/SECRETS_CUSTODY.md` | New 4.1b for the companion | docs |
| `OpenMW/tests/test_companion_*.py` (new) | Envelope, replay, revoke, expiry, scope, no-secret responses, bad Host/Origin, Funnel or `:5000` Serve refused, reused pairing secret, decide without a human proof | tests |

Gates, per CLAUDE.md full tier order: name the paths and wait for founder
confirmation (HIGH_RISK). Then PR Bot CLEAR, then Security YES, then PR Bot
undrafts and squashes with `--match-head-commit`, then R-0003 (Estate Verify)
and Gating on the merge SHA. A prove-host redeploy needs founder GO. A head
move voids the CLEAR and Security YES. Phase 1 and phase 2 are separate PRs,
each through the full order.

## Decision Outcome

Proposed: keep (a). Build (b) over (c) in phases 1 and 2, as a PWA, opt-in and
off by default. Reject (d). One primary vault per person; no two-way sync.

## Consequences

- Good: lock and health from the phone, at home or away, with no server we
  run and no change to the `127.0.0.1` custody boundary.
- Good: grant approval from the phone keeps the pairing-code rule and adds a
  user-verification check a thief cannot pass.
- Bad: phase 2 first needs the loopback decide route closed to the asking app.
- Bad: none of this beats a hostile process running as the user
  (SECRETS_CUSTODY 4.1). It only keeps the phone from being an easier way in
  than reading `master.key`.
- Bad: needs Tailscale, Headscale or WireGuard. Without one there is no
  companion.
- Bad: a second listener and a device store are new full-tier surface.
- Neutral: no push in phases 1 and 2. The phone page polls while open.

## Confirmation

Before acceptance: the founder picks the phases. After each phase: the new
`OpenMW/tests/test_companion_*.py`, a manual pairing on iOS Safari and Android
Chrome over a tailnet, and SECRETS_CUSTODY 4.1b updated.
