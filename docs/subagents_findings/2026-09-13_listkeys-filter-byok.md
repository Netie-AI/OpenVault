# listKeys + BYOK refuse SITE_ mix

Keywords: SITE_, listKeys, BYOK, /api/keys, snapshot, :3010, #64, custom
Main idea: Password-shaped custom empty-base rows stay off the hop catalog
in the Next client and (in tree) GET /api/keys. BYOK live-refuses. Do not
restart :5000 (seals). Do not close #63-#66 from this run.

## Evidence (2026-09-13)

- Vault `:3010/vault`: `siteInHops=false`, SITE_* under Passwords 357, LiteLLM
  Off + honesty string, no `missing base_url`, no `All connection attempts`.
- BYOK `#byok`: Store SITE_PASSWORD -> "Site passwords belong on /vault".
- FreeRoute fallback hops: 9 LLM, no SITE_, no LiteLLM. UI ping returned.
- pytest: `tests/test_migrate_site_passwords.py` (+ hide-from-list) and
  totp/agent/providers/key_ui = 32 passed.
- GET `/api/keys` filter and keyvault_snapshot hop filter are in tree. Live
  uvicorn pid 33028 was started before that patch.

## Do not

- Start LiteLLM on :4000 unless PRD says OpenVault is not the only router.
- Close GitHub #63-#66 here (R-0003). Founder still walks #17 HUMAN_TEST_GATE.
