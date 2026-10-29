---
keywords: F39, #66, TOTP, SecretsPanel, vault, LiteLLM, next start
main_idea: #66 Add TOTP is on live :3010/vault after next rebuild. Store 405 because :5000 is still the 2026-09-04 worktree process. LiteLLM dropped from need-attention (disabled).
date: 2026-09-13
kind: ticket_impl
product: OpenVault
---

# TOTP panel on live vault

Rebuilt `apps/web` (`next build` + `next start` on :3010). Vault page now has Add TOTP, TOTP group, filter. SITE_* stay in Passwords. Red banner no longer counts disabled LiteLLM. Hop row still lists LiteLLM Unreachable (honesty; do not paint healthy).

Save TOTP on live page: `Method Not Allowed`. Cause: `:5000` is `openmw.exe` from `openvault-pr42` worktree (2026-09-04), not current `D:\OpenVault\OpenMW`. Restart of that PID seals passphrase-scrypt. Do not restart without founder unseal.

Pytest: `tests/test_providers.py` (LiteLLM seed `enabled=False`) + totp/migrate 14 passed.

`/keys#free` still paste-only; SITE logins pointed at `/vault`.
