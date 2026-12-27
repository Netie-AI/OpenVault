# OpenVault - Status

What is true now. History: [CHANGELOG.md](CHANGELOG.md). Deferred: [PARKING_LOT.md](PARKING_LOT.md). Map: [docs/ACTIVE.md](docs/ACTIVE.md). Rules: [AGENTS.md](AGENTS.md).

Last reconciled: 2026-11-28. Seat plane is behind `OV_SEAT_PLANE=1` (default off).

Building the product comes before cleanup.

## Core product

`OpenMW/rust` (Rust console), `apps/shell` (Electron), `OpenMW/openmw/openvault/ship/` (FreeBuild hosting), and product-role code are CORE. Cleanup and dead-code work never remove or edit them. Only truly dead code is removed. Building the product comes before cleanup. Founder ruling 2026-10-06 11:59 MYT.

[PRODUCT_ROLES.md](PRODUCT_ROLES.md) is unchanged. The 2026-10-06 audit found the cross-repo copies are not byte-identical (this file says FreeIDE; Cortex says OpenIDE).

## Now

- Verified service Bearer can CRUD its own `custody: "tenant"` `/api/keys`
  kids (create/list/patch/delete/secret) without `X-OpenVault-Admin`. Pooled
  and other-service keys stay admin-only. Refs #160; DMS live DB connect 401.
- Deploy image `ghcr.io/netie-ai/openvault` (tags `main` and the full SHA) builds after CI. PR `image-smoke` is `contents: read` only; `packages: write` is on `publish-image` (`push` to `main` only). Bind stays `127.0.0.1:5000`. `OPENVAULT_ALLOW_PUBLIC_BIND` is unset. Image uid/gid 1200. Vault data is a volume. No prove-host redeploy. Writers URL and the `10.128.0.3` allowlist are env overrides; unset, those defaults stay. Prefix length 0 is rejected. A bad default override keeps `10.128.0.3` and drops extras.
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
- Anthropic Messages is an opt-in `/v1` hop (Refs #169). Default role lists do not name it. `config/route_policy.claude.json` is the DMS example and loads only when `OPENVAULT_ROUTE_POLICY` points at it. It runs only from that explicit entry plus a vault key with provider `anthropic`. No env var keeps the previous walk. Streaming is a 400 when that hop is the only one. Caller `cache_control` is forwarded (Refs NL-67a). Default breakpoints only when `OV_PROMPT_CACHE=1`. Cache price keys are documented, not shipped. Caps and keys unchanged.
- #125 merged at `3ba51cdc` (localhost unseal without pasting the admin token). Gating and R-0003 on `3ba51cdc` passed (R-0003 2026-11-06, #125, #154, #168, #149, #158).
- #143 is closed unmerged, superseded by #141.
- No merge waits for a second reviewer, a second model, an AGREE, a PR Bot CLEAR or a Security YES (founder, 2026-12-25). Full tier is auth, HttpGuard, `admin_token`, keys, custody, unseal, FreeRoute routing, prove-host redeploys, and #135. It merges one PR at a time on CI 9/9 on the exact head, squashed with `--match-head-commit`. The writer tries to break the change first and records the result in the PR body. CI runs again on the merge SHA, and a failure is reverted at once. A prove-host redeploy happens only with founder GO. A head move means CI runs again.
- Open drafts from `gh pr list --state open --draft`: #99, #169, #170, #171, #172, #173, #174.
- Lockfile/FTPS/security-CI draft is in flight (Python >=3.11, Pillow >=13, Spaceship FTPS fail-closed, OSV/gitleaks/non-root USER). Not merged.
- GitHub is the queue: 57 open issues at this reconcile. Landed behavior is in CHANGELOG.md.
- Usage $/unit is still NEEDS-YOU. Display SKUs stay locked (DR-0013).
- `OV_SEAT_PLANE` is off unless it is the digit `1`. On, a manager token sees only its tenant: caps, allowlist, allowance x markup (default 1.2), billing export, paged usage, and optional question capture. Keyed requests use counters instead of an all-time `summary()`. A bad `OV_SEAT_POLICY` keeps the last good file and does not 503 chat. Bind address and existing limiter numbers are unchanged. Refs OV-SEAT-PLANE-01.

## Verify

```bash
cd OpenMW && uv run pytest tests/ -q
```
