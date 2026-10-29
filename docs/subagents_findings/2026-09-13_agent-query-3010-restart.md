# 2026-09-13 Agent query + :3010 restart

Keywords: secret get, query, substring, Loading, :3010, next start, SITE_, TOTP
Main idea: Agents can list/get site logins by unique url/label substring. Vault first paint is Loading. :3010 was restarted after next start exited 4294967295.

## Evidence

- pytest `tests/test_agent_secret_retrieve.py` unique substring + ambiguous fail-closed.
- Live: totp `--query RFC6238` count 1; get 6 digits, no seed. Password list 357, no GROQ labels. Exact password get secret_len only.
- First vault snapshot after rebuild: Loading (not "No passwords yet"). After hydrate: 15 hops, SITE_ in secrets, LiteLLM honesty, Vault open.
- :5000 stayed up and unsealed. Do not restart it.

## Not done

- :4000 still refused. Do not paint LiteLLM healthy.
- #63-#66 need a different-run verify. Founder still walks #17.
