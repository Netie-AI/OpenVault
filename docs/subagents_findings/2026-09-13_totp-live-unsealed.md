---
keywords: TOTP, unseal, current-code, CLI, #65, #66
main_idea: Live totp 200. Digits not seed. Chat 200. SITE split holds.
date: 2026-09-13
kind: ticket_impl
product: OpenVault
---

After founder unseal: POST `/api/secrets/totp` 200, mask `TOTP 6-digit`, seed absent from JSON. GET current-code 200, 6 digits, no seed. `/reveal` 409. `secret list --kind totp` count 1. CLI get `--kind totp` 6 digits. Chat `/v1/chat/completions` 200. keys=15, site_in_keys=0. Vault UI Current code then Hide. LiteLLM remains Off / not running on :4000. Do not close #65/#66 from this implementer run.
