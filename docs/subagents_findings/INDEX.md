# Subagent findings index

Keyword index for preflight. Newest first. This is not a sixth law file.

PREFLIGHT: match keywords before spawning Task/explore.

| Date | File | Keywords | Main idea |
|---|---|---|---|
| 2026-09-13 | [2026-09-13_agent-heal-site-hops.md](2026-09-13_agent-heal-site-hops.md) | secret get, migrate-site-passwords, PATCH, SITE_, leftover, CLI | Agent get heals leftover SITE_ hops into secrets. Live PATCH still remixes. |
| 2026-09-13 | [2026-09-13_litellm-spendable-patch.md](2026-09-13_litellm-spendable-patch.md) | LiteLLM, spendable, PATCH, SITE_, secret get, :3010, :5000 | Spendable hides LiteLLM. Agent SITE_ get fails closed. Live PATCH still remixes until API restart. |
| 2026-09-13 | [2026-09-13_listkeys-filter-byok.md](2026-09-13_listkeys-filter-byok.md) | SITE_, listKeys, BYOK, /api/keys, snapshot, :3010, #64, custom | Hop catalog hides SITE_*. BYOK live-refuses. GET /api/keys filter in tree not live process. |
| 2026-09-13 | [2026-09-13_detached-3010-evidence.md](2026-09-13_detached-3010-evidence.md) | :3010, detached, web-keep, PATCH, SITE_, #63 | Detached next start. Evidence comments on 63-66. Do not close. |
| 2026-09-13 | [2026-09-13_agent-query-3010-restart.md](2026-09-13_agent-query-3010-restart.md) | secret get, query, Loading, :3010, TOTP, SITE_ | Agent unique substring lookup. Vault Loading first paint. :3010 restarted. |
| 2026-09-13 | [2026-09-13_goal-litellm-honesty.md](2026-09-13_goal-litellm-honesty.md) | LiteLLM, last_error, :4000, :3010, watchdog, SITE_, FreeRoute | Honesty string on live LiteLLM row. SITE split holds. Web respawn on unreachable only. |
| 2026-09-13 | [2026-09-13_totp-live-unsealed.md](2026-09-13_totp-live-unsealed.md) | TOTP, unseal, current-code, CLI, #65, #66 | Live totp 200. Digits not seed. Chat 200. SITE split holds. |
| 2026-09-13 | [2026-09-13_api-restart-sealed.md](2026-09-13_api-restart-sealed.md) | TOTP, sealed, :5000, unseal, #65 | Current OpenMW on :5000. POST /totp 403 sealed not 405. |
| 2026-09-13 | [2026-09-13_agent-secret-list.md](2026-09-13_agent-secret-list.md) | F39, secret list, SITE_, LiteLLM, Off, CLI | Agent list 357 passwords. Vault LiteLLM Off. TOTP store still 405. |
| 2026-09-13 | [2026-09-13_totp-panel-live.md](2026-09-13_totp-panel-live.md) | F39, #66, TOTP, SecretsPanel, vault, LiteLLM, next start | Add TOTP live on :3010. Store 405 until current OpenMW API + unseal. |
| 2026-09-13 | [2026-09-13_live-site-split-totp.md](2026-09-13_live-site-split-totp.md) | F38, #63, #64, #65, SITE_, TOTP, vault, LiteLLM | Live 357 SITE_* now secrets. 15 LLM hops. TOTP pytest green. #66 panel leftover. |
| 2026-09-13 | [2026-09-13_migrate-site-passwords.md](2026-09-13_migrate-site-passwords.md) | F38, #63, SITE_, migrate, SecretStore, upsert | #63 implemented. SITE_ KeyVault rows copy into secrets then delete. Live POST 404 until restart+unseal. |
| 2026-09-13 | [2026-09-13_epic-f39-totp-tickets.md](2026-09-13_epic-f39-totp-tickets.md) | F39, epic, #13, #17, #65, #66, TOTP, consume-code, SecretsPanel | Mode A leftover. Filed #65 under #13 (blocked by #63) and #66 under #17 (blocked by #64+#65). Did not reopen #13. Runner stays on #63. |
| 2026-09-13 | [2026-09-13_prd-unpark-login-otp.md](2026-09-13_prd-unpark-login-otp.md) | F39, F18, TOTP, OTP, login-agent, #13, #17, #63, Pointer, Cortex | Mode B leftover. Unpark live TOTP under OPEN #13 after #63. Login typing is Pointer+Cortex. Do not reopen #13/#15/#18. |
| 2026-09-13 | [2026-09-13_epic-reopen-13-17-f38.md](2026-09-13_epic-reopen-13-17-f38.md) | F38, epic, #13, #17, #63, #64, migrate, hop-list, SITE_, LiteLLM | Mode A. Reopened #13+#17. Filed #63 READY and #64 blocked by #63. Do not reopen #15/#18. |
| 2026-09-13 | [2026-09-13_prd-vault-site-vs-llm.md](2026-09-13_prd-vault-site-vs-llm.md) | F38, SITE_, password, custom, base_url, #13, #17, #60, LiteLLM, OTP | Mode B F38. SITE_* in LLM list is custody mix. Reopen #13+#17. Do not reopen #15/#18. |
| 2026-09-13 | [2026-09-13_google-primary-400.md](2026-09-13_google-primary-400.md) | 400, google, primary, hop_rejected, continue_chain, crew | classify_attempt tests green. Live PID kills hop 400. Google was primary. |
| 2026-09-11 | [2026-09-11_prd-smart-brain-baseurl.md](2026-09-11_prd-smart-brain-baseurl.md) | F37, F44, register-more, base_url, #15, #60, url-hygiene | Mode B F37. Paste wizard KEEP. Catalog hygiene leftover of CLOSED #15. Default leave. |
| 2026-09-11 | [2026-09-11_freeroute-baseurl-audit.md](2026-09-11_freeroute-baseurl-audit.md) | freeroute, base_url, PROVIDER_CATALOG, register, onboard, cortex, crew, dms, sealed | Catalog at providers.py L65. Register at /api/tool/register + /keys#free. Cortex/DMS consume :5000 only. :5000 unsealed. github_models + cortex port worst defects. |
| 2026-09-09 | [2026-09-09_prd-control-apps-layer.md](2026-09-09_prd-control-apps-layer.md) | F34, Control-F12, providers, HT5, MCP, sale, #18 | Ack Control F12. Free API stays providers.py. Leak HT5 CLEARED. No Control vault. Do not reopen #18. |
| 2026-09-09 | [2026-09-09_prd-standalone-apps.md](2026-09-09_prd-standalone-apps.md) | F33, standalone, Electron, localhost, tray, palette, durability, F20, #17, P-CTL-2 | Hide-loopback is F20 mint-later. No-HTTP installer is NEEDS-YOU. Do not reopen #17/#18. |
| 2026-09-08 | [2026-09-08_epic-complete-15-16.md](2026-09-08_epic-complete-15-16.md) | EPIC, Mode B, #15, #16, #17, #56, OpenShip, FreeRoute, sealed refuse | Close from live buyer artifacts. Do not close parent while a child is OPEN. |
| 2026-09-08 | [2026-09-08_3010-turbopack-exfat.md](2026-09-08_3010-turbopack-exfat.md) | :3010, Turbopack, exFAT, compiling-proxy, webpack, #55 | Turbopack panics on D: exFAT; serve HTML via webpack-dev or next start; wait for HTML not TCP. |
| 2026-09-08 | [2026-09-08_epic-reopen-17-16.md](2026-09-08_epic-reopen-17-16.md) | F32, EPIC, #17, #16, #15, #55, compiling-proxy, OpenShip | Reopened #17+#16; queued #15. Filed #55-#59. Runner starts at #55. |
| 2026-09-08 | [2026-09-08_prd-gui-freeroute-openship.md](2026-09-08_prd-gui-freeroute-openship.md) | F32, GUI, :3010, FreeRoute, OpenShip, #15, #16, #17 | Reopen #17+#16 in flight. Queue #15. Do not reopen #18. API FreeRoute already 200. |
| 2026-09-07 | [2026-09-07_dr-0015-mesh-auth-ui.md](2026-09-07_dr-0015-mesh-auth-ui.md) | DR-0015, rust, mesh, auth_ui, #auth, 5055 | Accepted. Optional crate. No live `#auth` when rust is down. |
