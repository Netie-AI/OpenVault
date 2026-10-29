# 2026-09-13 LiteLLM honesty + web respawn

Keywords: LiteLLM, last_error, :4000, :3010, watchdog, SITE_, FreeRoute, ship
Main idea: Live LiteLLM last_error rewritten to "proxy not running on :4000". SITE_* still secrets. Electron respawns web only when the port is unreachable. Do not start a second :4000 router.

## Evidence (2026-09-13)

- GET /api/keys: 15 hops, 0 SITE_, 0 empty-custom. LiteLLM enabled=False, last_error=`LiteLLM proxy not running on :4000`.
- GET /api/secrets: 357 password + 1 totp.
- POST /v1/chat/completions model=auto: 200.
- GET /api/freeroute/status: pooled_key_count=9. Hop labels are LLM keys only.
- :3010/vault after hydrate: Vault open, 15 hops, SITE_ in secrets not hops, TOTP group before SITE_, LiteLLM Off + honesty string, no "All connection attempts failed", no attention banner.
- /keys#free: Groq-first paste wizard. SITE_* routed to secrets.
- /ship: Deploy form live (disabled until folder). /freeroute: 9 pooled keys after hydrate.
- pytest: 19 passed (providers/migrate/totp/agent retrieve). shell waitForServer 10/10.

## Code

- `probe_key` already maps litellm HTTPError to LITELLM_PROXY_DOWN.
- Electron `missingServerShouldStart` is unreachable-only. Watchdog + child-exit respawn. Do not auto-restart :5000 (restart seals).
- Detached keep-alive: `.openvault/logs/web-keep.ps1` (gitignored).

## Not done

- :4000 still connection-refused. Do not paint healthy. Do not start LiteLLM unless PRD says OpenVault is not the only router.
- #63-#66 still need a different-run verify (R-0003). Founder still walks #17 HUMAN_TEST_GATE.
- Do not reopen #15/#16/#18.
