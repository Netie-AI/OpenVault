---
keywords: F38, #63, #64, #65, SITE_, TOTP, vault, LiteLLM, secrets
main_idea: Live SITE_* migrated via existing reveal/create/delete (357 secrets, 15 hops). Hop-skip + TOTP store/current-code pytest 59 passed. TOTP live needs API restart. #66 panel still open.
date: 2026-09-13
kind: ticket_impl
product: OpenVault
---

# Live SITE split + TOTP store

Live `:5000` was unsealed but old (migrate route 404). Used shipped `GET /api/keys/{id}/secret` + `POST /api/secrets/passwords` + `DELETE /api/keys/{id}`. Counts: migrated 357, failed 0, keys 15, secrets 357, site_left 0.

`:3010/vault` after that: no `missing base_url`. SITE_* in SecretsPanel only. LiteLLM slot listed, not healthy (`All connection attempts failed` until process restart picks up `LiteLLM proxy not running on :4000`).

Pytest this run: `tests/test_totp_secrets.py` + recovery/retrieve/custody/reveal/migrate = 59 passed.
