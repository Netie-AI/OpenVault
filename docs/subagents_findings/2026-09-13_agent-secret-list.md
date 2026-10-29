---
keywords: F39, secret list, SITE_, LiteLLM, Off, CLI, agent
main_idea: Agent list 357 passwords. Vault LiteLLM Off. TOTP store still 405.
date: 2026-09-13
kind: ticket_impl
product: OpenVault
---

# Agent secret list + LiteLLM Off

Live `:3010/vault`: Add TOTP present. No `need attention`. LiteLLM badge Off with "LiteLLM proxy not running on :4000". SITE_* not in hop list. Chat `/v1/chat/completions` 200.

`openvault secret list` (masks only): count 357, kind=password. Cards omitted. Pytest `test_agent_secret_retrieve` 13 passed including list-omits-cards.

TOTP POST on live `:5000` still 405 (2026-09-04 worktree exe). Restart seals; founder unseal required.
