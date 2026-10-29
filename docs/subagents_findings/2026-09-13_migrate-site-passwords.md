---
keywords: F38, #63, SITE_, migrate, SecretStore, custom, base_url, upsert
main_idea: #63 implemented. looks_like_site_password_key copies SITE_ KeyVault rows into SecretStore then deletes them. Upsert refuses SITE_*. Live :5000 still old process (POST 404) until restart+unseal.
date: 2026-09-13
kind: ticket_impl
product: OpenVault
---

# #63 migrate SITE_ KeyVault rows into SecretStore

PREFLIGHT: HIT `2026-09-13_prd-vault-site-vs-llm.md`.

## What shipped

- `OpenMW/openmw/openvault/vault/migrate_passwords.py` -- reuse `looks_like_site_password_key`. Sealed fail-closed. Duplicate label skips write, still deletes hop.
- `POST /api/vault/migrate-site-passwords` loopback + unsealed. Unseal hook also runs migrate.
- `upsert_env_secret` refuses `is_password_env_key` / password-shaped custom empty-base.
- `create_app` SecretStore now shares `vault.db_path`.
- Tests: `OpenMW/tests/test_migrate_site_passwords.py`

## Verify (this run)

```
cd OpenMW
uv run pytest tests/test_migrate_site_passwords.py tests/test_free_keys_onboard.py tests/test_secrets_custody.py tests/test_recovery_codes_identity.py tests/test_openvault.py -q
```

55 passed (second command). First pack 45 passed including onboard.

## Live vault (not yet migrated)

Probe before code: GET /api/keys = 372, secrets = 0, SITE_ classifier = 357, custom LLM with base_url = 6 (kept). LiteLLM seeded disabled, connect-fail :4000.

`POST /api/vault/migrate-site-passwords` against the running process -> 404. Process started before this patch. Passphrase-scrypt: a restart seals. Next unseal runs the hook.

Do not close #63 until a different run sees live keys/secrets counts. #64 stays blocked.
