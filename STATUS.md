# OpenVault - Status

What is true now. History: [CHANGELOG.md](CHANGELOG.md). Deferred: [PARKING_LOT.md](PARKING_LOT.md). Map: [docs/ACTIVE.md](docs/ACTIVE.md). Rules: [AGENTS.md](AGENTS.md).

Last reconciled: 2026-11-06. Main is `3ba51cdc`.

Building the product comes before cleanup.

## Core product

`OpenMW/rust` (Rust console), `apps/shell` (Electron), `OpenMW/openmw/openvault/ship/` (FreeBuild hosting), and product-role code are CORE. Cleanup and dead-code work never remove or edit them. Only truly dead code is removed. Building the product comes before cleanup. Founder ruling 2026-10-06 11:59 MYT.

[PRODUCT_ROLES.md](PRODUCT_ROLES.md) is unchanged. The 2026-10-06 audit found the cross-repo copies are not byte-identical (this file says FreeIDE; Cortex says OpenIDE).

## Now

- A paid hop with no USD cap is 402 `paid_default` even when `role` is omitted. A later hop that serves after that refusal sets `served_downgraded` (header, body, ledger) with from/to. An unpriced paid model is `cost_unknown`, never null or 0. Cap numbers, keys, and bind addresses are unchanged. Draft: founder objection window.
- FreeRoute `service` tier matches `pro` (120 rpm / 400,000 tpm) for a shared serving key. Existing keys stay on their current tier until `openmw apikey-tier <key_id> service` in a founder window. A limiter 429 stores `limited_by` on `usage_events`. Spend caps and prices are unchanged.
- One vault: `E:\OpenVault\.openvault`. No second vault.
- HUMAN_STOP: do not bind `:5000` on a public or LAN interface.
- HT1-HT5 on epic 18 are cleared (founder 2026-09-04; boxes ticked 2026-09-07). The epic is closed.
- test-openmw 1504 passed / 7 skipped, run 40998550545 @ 3ba51cdc
- CI job `test-web` runs `apps/web` `npm test` on ubuntu-latest with Node 20 (`.github/workflows/ci.yml`).
- #136 merged at `2483c6c3` (apps/web source-map-js 1.2.2).
- #142 merged at `122c07e8` (unreferenced real-device smoke script deleted).
- #145 merged at `5891efc1` (offload run helpers deleted).
- #138 merged at `7ea63b0b` (intermediate revoke limited to the issuing service).
- #146 merged at `9b81b463` (access gate reads mesh peers without importing local_mesh).
- #139 merged at `dd8f1d88` (SEA-LION key import).
- #160 single-kid lease merged at `0f187792`. Space is the Bearer `dms:<space>`, created only by admin on loopback, lowercase. R-0003 forward fix is pending.
- #163 merged at `b5a13a26` (Gemini per-minute 429 is a short park).
- #168 merged at `626d023a` (no kid in lease log lines).
- #158 merged at `c990103e` (FreeBuild path named, rules point at the agent index).
- #149 merged at `35ae6ac8` (live sentinel, observe, health and control kept).
- #154 merged at `cf12ec9d` (FreeRoute role routing, hard spend caps, cost stamps).
- Anthropic Messages is an opt-in `/v1` hop (Refs #169). Default role lists do not name it. `config/route_policy.claude.json` is the DMS example and loads only when `OPENVAULT_ROUTE_POLICY` points at it. It runs only from that explicit entry plus a vault key with provider `anthropic`. No env var keeps the previous walk. Streaming is a 400 when that hop is the only one.
- #125 merged at `3ba51cdc` (localhost unseal without pasting the admin token). Gating and R-0003 on `3ba51cdc` passed (R-0003 2026-11-06, #125, #154, #168, #149, #158).
- #143 is closed unmerged, superseded by #141.
- Full tier is auth, HttpGuard, `admin_token`, keys, custody, unseal, FreeRoute routing, prove-host redeploys, and #135. The order is PR Bot CLEAR, then Security YES, then PR Bot undrafts and squashes (`--match-head-commit`), then R-0003 (Estate Verify) and Gating on the merge SHA, then a prove-host redeploy only with founder GO. A head move voids the CLEAR and Security YES.
- Open drafts from `gh pr list --state open --draft`: #99, #169, #170, #171, #172, #173, #174.
- GitHub is the queue: 57 open issues at this reconcile. Landed behavior is in CHANGELOG.md.
- Usage $/unit is still NEEDS-YOU. Display SKUs stay locked (DR-0013).

## Forks (DR-0018, draft #99)

- `apps/router` ships as FreeRoute (`:3020`), from OmniRoute (MIT) @ `ae2ba35`. `apps/ship` ships as FreeBuild (`:3030`, `:3031`), from Openship (Apache-2.0) @ `aba12c8`. Both bind `127.0.0.1`. Root `THIRD_PARTY_NOTICES.md` and `apps/ship/NOTICE` carry the attribution.
- Keys: the forks read pooled keys over loopback with `X-OpenVault-Admin` and store none. Every path that would store a provider key answers 501 `keys_managed_by_openvault`; FreeBuild still keeps registry auth, SSH keys and SMTP relay credentials locally (DR-0018, Stores not moved). Client tokens verify on `POST /api/apikeys/verify`.
- Not shipped (named 501): consumer subscription pooling, cookie/session relay, TLS or client fingerprint stealth, upstream updaters, the 9router sidecar, hosted cloud mode.
- Proven live against a real OpenVault on the head of the second review round: FreeRoute `npm run test:e2e` 45/45 steps, FreeBuild 36/36. Each run shows the vault key reaching the provider, the named 501/503s, and the secret absent from the fork's disk. The FreeRoute run also shows a key bound to one host reaching that host and never an unbound host, escaped paths getting the named 501, and anonymous `/v1` refused by default. Unit suites: FreeRoute policy 39, keyvault 63, notices 4, names 24, bootstrap 19, smoke 34; FreeBuild smoke 20 and 8 vitest workspaces (api 7242 tests, adapters 4474, dashboard 2169, core 1370, db 521, platform 184, sdk 175, contracts 14; `apps/email` needs bun and was not run). CI does not run the forks' tests yet. No agent-driven attack pass ran: the model's cyber safeguards stopped all five attacker agents, so the independent check is the PR Bot's Security re-review.
- `npm ci` needs no bun (the mail app's postinstall skips it); bun is needed only to test `apps/email`.
- Open (DR-0018): router usage is not in OpenVault's ledger; the console does not choose between FreeBuild and the Python `ship/`; FreeBuild advises `freebuild up` but ships no CLI; FreeBuild's Docker images do not build (the Dockerfiles need `bun.lock`, `pnpm-workspace.yaml` and a GeoLite2 file this fork lacks), so run it with npm; the webmail's Zero licence is unconfirmed; FreeBuild keeps backup credentials and git tokens in its own database; router `db_backups` are not scrubbed; the Docker mail suites did not run (no daemon).

## Verify

```bash
cd OpenMW && uv run pytest tests/ -q
```
