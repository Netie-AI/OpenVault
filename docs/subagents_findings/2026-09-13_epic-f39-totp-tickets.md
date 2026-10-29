---
keywords: F39, epic, #13, #17, #63, #64, #65, #66, TOTP, consume-code, secret get, SecretsPanel
main_idea: Mode A leftover. Did not reopen #13/#17. Filed #65 under #13 (blocked by #63) and #66 under #17 (blocked by #64+#65). OOS no longer names live TOTP. Runner stays on #63.
date: 2026-09-13
kind: epic_decompose
product: OpenVault
---

# EPIC decompose - F39 TOTP tickets under OPEN #13 + #17

PREFLIGHT: HIT. Reuse `2026-09-13_prd-unpark-login-otp.md`.

## What shipped this run (no product code)

- Amended https://github.com/Netie-AI/OpenVault/issues/13 (OOS dropped live TOTP; task #65)
- Amended https://github.com/Netie-AI/OpenVault/issues/17 (OOS dropped live TOTP; task #66)
- Filed https://github.com/Netie-AI/OpenVault/issues/65 (parent #13, blocked by #63)
- Filed https://github.com/Netie-AI/OpenVault/issues/66 (parent #17, blocked by #64 and #65)

Did not reopen #13 / #15 / #16 / #17 / #18. Did not duplicate #63 / #64. Did not file login-agent / Playwright / UACC.

## Ticket split

| Ticket | Epic | Why separate |
|---|---|---|
| #65 store + GET + CLI | #13 foundation | `SecretKind=totp`, seal seed, refuse `/reveal`, gated current-code GET, `openvault secret get --kind totp`. Analog consume-code. Stdlib HMAC. |
| #66 SecretsPanel | #17 surface | `:3010/vault` add/list/current-code click; never display seed. Waits for API (#65) and hop-list (#64). |

One TOTP buyer assertion, two epics, so two tickets. Combined UI into one #66 (tiny).

## Next writer

Ticket Runner stays on #63. After #63 verified: #65 and #64 may run in parallel. #66 waits on both.
