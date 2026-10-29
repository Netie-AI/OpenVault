---
keywords: F39, F18, F38, TOTP, OTP, login-agent, consume-code, #13, #17, #63, #64, Pointer, Cortex, SecretKind, secret get
main_idea: Mode B leftover. Founder unparked F18(3). Live TOTP is OpenVault custody under OPEN #13 after #63. Login typing is Pointer+Cortex. Do not reopen #13/#15/#18. Do not duplicate #63.
date: 2026-09-13
kind: prd_intake
product: OpenVault
---

# PRD intake - unpark live TOTP vs login-agent (Mode B)

PREFLIGHT: HIT `2026-09-13_prd-vault-site-vs-llm.md`. F18(3) unpark is the new pick (F38 default was custody-only).

## Nearness (artifacts checked, no percentage)

Buyer vault is `:3010/vault` (`apps/web/src/app/vault/page.tsx` + `SecretsPanel.tsx`). Secrets kinds on disk: `password`, `payment_card`, `recovery_codes`, `identity` (`OpenMW/openmw/openvault/vault/secrets.py` L44). No totp. Recovery analog is live: `POST /api/secrets/recovery-codes` + `POST /api/secrets/{id}/consume-code` (`app.py` L1903-1974); reveal refuses a code-set (L396-403). Agent retrieve is `openvault secret get` with `--kind password|key` only (`apps/cli/openvault_cli.py` L643-654; `secret_retrieve.py` hard-denies PAN). Password rows already store `username` + `url`.

Login typing is not missing a driver in OpenVault. TAS-POINTER lane 5: UACC is the OS mouse; Playwright is Chrome DOM. Cortex `fill-form.md` already: facts in `/api/memory`, passwords stay OpenVault, one driver, confirm. `policy.py` L103-119 already marks otp/totp as takeover.

WIP already 2: OPEN #13 (#63 READY HIGH_RISK) + OPEN #17 (#64 blocked by #63). Human gate stays `:3010/vault`.

## Routing

| Slice | Mode | Call |
|---|---|---|
| Live TOTP seed + current-code GET | B leftover OPEN #13 | KEEP analog consume-code. Do **not** REOPEN #13 (already OPEN). Queue after #63 (`secrets.py` / `app.py` contention). Contract additive. Stdlib HMAC RFC 6238. |
| TOTP panel on `:3010/vault` | B leftover OPEN #17 | After #64. Human-inspectable. `SecretsPanel` + `secrets.ts` `SecretKind` is still password/card only. |
| Login-agent that types into sites | B leftover Pointer computer-use + Cortex F29 fill-form | REFUSE OpenVault epic. Serves Pointer F39 / Cortex F49. |
| OS autofill / browser extension | KEEP OOS | F20(3) parked. F22 passkeys = unseal only. |
| PANs to LLMs | REFUSE | F18 floor holds. |
| Duplicate migrate / reopen #15/#16/#18 | REFUSE | #63 in flight. |

Not a decomposition failure on F18(3). Founder then chose OOS; this pick is a PRD amendment unpark.

## Answers

1. **Does live TOTP reopen #13?** No. #13 is already OPEN from F38. Amend epic OOS (today it names live TOTP as out of scope). File TOTP tickets BLOCKED by #63.
2. **Who owns login-agent?** Pointer (hand) + Cortex (loop). OpenVault reveals password + current TOTP. OpenVault must not grow Playwright/UACC.
3. **Missing vs help-login:** `SecretKind=totp`; `POST` store seed; `GET` current code (seed refuse on reveal); CLI `--kind totp`; Cortex fill-form AUTH calls OV then type; sealed = stop. Pointer type of 6 digits already exists.

## Next writer

prd done -> **epic-agent** (OpenVault) files TOTP store+GET+CLI under #13 BLOCKED by #63, then TOTP UI under #17 after #64. Ticket-runner stays on #63. Cortex/Pointer: leftover only, no OpenVault ticket.

No OpenVault ticket from PRD Agent.
