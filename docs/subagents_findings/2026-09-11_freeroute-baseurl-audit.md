---
keywords: [freeroute, base_url, PROVIDER_CATALOG, register_url, tool/register, onboard, pending_register, cortex, crew, dms, ModelProviderPort, sealed]
main_idea: Canonical PROVIDER_CATALOG is providers.py L65-450 (18 providers). Register path lives at /api/tool/register + /api/freeroute/onboard + UI /tool/register and /keys#free. Cortex/Crew/DMS all consume loopback :5000/v1, not catalog URLs directly. Live :5000 unsealed. Worst defects: github_models retired hop, cortex :8010 port drift, together register_url on API domain, HF hub-as-base, rust shadow catalog stale.
models: [cursor-grok-4.6]
workflow: 2026-09-11_freeroute-baseurl-audit
reuse: golden_rule
status: verified
cite: distill: D:\Cortex\docs\subagents_findings\2026-08-28_omniroute-task-fitness-lift.md
repo: OpenVault
date: 2026-09-11
---

# FreeRoute base_url catalog + register path audit

PREFLIGHT: HIT `D:\Cortex\docs\subagents_findings\2026-08-28_omniroute-task-fitness-lift.md`.

## 1. Catalog location

| Source | Path | Lines |
|---|---|---|
| **Canonical** | `D:\OpenVault\OpenMW\openmw\openvault\vault\providers.py` | `PROVIDER_CATALOG` L65-450 |
| Onboard overlay (7 rows + CF) | `D:\OpenVault\OpenMW\openmw\openvault\vault\free_keys_onboard.py` | `FREE_KEYS_ONBOARD` L78-145 |
| UI fallback mirror | `D:\OpenVault\apps\web\src\lib\vault\freeKeysOnboard.ts` | L28-103 |
| Rust shadow (no base_url) | `D:\OpenVault\OpenMW\rust\openvault-console\src\catalog.rs` | L16-91 |
| Cortex | No `PROVIDER_CATALOG` import on disk | Consumers hit loopback only |

Not in Cortex vendor path. Only pip `resolvelib/providers.py` under `.venv_gpu`.

## 2. Register path

| Piece | Status |
|---|---|
| `GET /api/tool/register` | **exists** — `routers/freeroute.py` L29-63 |
| `GET /api/freeroute/onboard` | **exists** — `routers/freeroute.py` L65-68 |
| UI `/tool/register` | **exists** — `apps/web/src/app/tool/register/page.tsx` |
| UI `/keys#free` wizard | **exists** — `apps/web/src/app/keys/FreeKeysWizard.tsx` |
| `pending_register` (seed) | **exists** — `vault/seed.py` L25-63 |
| Literal `register-more` route | **missing** — no endpoint or page by that name |
| Cloudflare Workers AI | **onboard-only** — not in `PROVIDER_CATALOG`; composed base in `free_keys_onboard.py` |
| GitHub Models onboard | **parked** — `RETIRED_ONBOARD_IDS`; 404 from `/api/tool/register` |
| Keyless hops | **parked** — `onboard_payload` help string |
| Crew `REGISTER_WIZARD` | **parallel** — `D:\Cortex\CortexOS\crew\openvault.py` L120-155; signup URLs only, `auto_register: False`, not wired to catalog base_url |

Flow: register_url banner -> open signup in new tab -> paste key -> POST `/api/keys` (role=free, custody=pooled, catalog base_url). Paste-only; no signup scraping.

## 3. Live probe (:5000)

- `GET /api/healthz` -> 200, `status: ok`
- `GET /api/vault/status` -> `sealed: false`, `passphrase_configured: true`

## 4. Cortex consumers (loopback, not per-provider catalog URLs)

| Consumer | File | What it hits |
|---|---|---|
| Crew provider chain | `D:\Cortex\CortexOS\crew\config.py` L134-141 | `CREW_OPENVAULT_URL` default `http://127.0.0.1:5000` |
| Crew chat + register wizard | `D:\Cortex\CortexOS\crew\openvault.py` | `/v1/chat/completions`, `/api/healthz`, `/api/keyvault/*` |
| Engine OpenVaultAdapter | `D:\Cortex\CortexOS\routing\adapters\openvault.py` | `{openvault_base}/v1/chat/completions` |
| Engine run_plan | `D:\Cortex\CortexOS\execution\run_plan.py` L240-248 | Same via `openvault_base_url()` |
| DMS L2 SQL (Cortex pack) | `D:\Cortex\packs\dms\generative\sql_generator.py` L84-108 | `post_json("/v1/chat/completions", base=openvault_base_url())` |
| DMS ModelProviderPort | `D:\DMS\packages\executor\dms_executor\openvault_model.py` | `probe_openvault()` then `{base}/v1/chat/completions` |
| Shared client | `D:\Cortex\CortexOS\integrations\openvault_client.py` | `DEFAULT_OPENVAULT_URL = http://127.0.0.1:5000` |

OpenVault resolves upstream `base_url` from vaulted keys + `PROVIDER_CATALOG` at route time.

## 5. Worst base_url / register defects (do not fix this run)

1. **github_models** — `https://models.inference.ai.azure.com`; inference retired 2026-07-30; empty `chat_models`; still in catalog + rust `catalog.rs`.
2. **cortex** — `http://127.0.0.1:8010`; Crew engine default is `:8011` (`crew/config.py` L21); `openai_compatible=False`, no `/v1` suffix.
3. **together register_url** — `https://api.together.xyz/settings/api-keys` is an API settings path, not a signup portal (`providers.py` L270).
4. **huggingface** — `https://huggingface.co` is Hub/whoami, not chat; `openai_compatible=False`; intentional but easy to mis-paste as chat base.
5. **rust catalog.rs** — shadow list omits google/mistral/nvidia/etc.; still shows retired `github_models` as live.

Minor: mistral `register_url` trailing slash differs between `providers.py` (`/api-keys/`) and onboard table (`/api-keys`). Cloudflare GET `/models` 405 documented as probe mismatch, not dead key.
