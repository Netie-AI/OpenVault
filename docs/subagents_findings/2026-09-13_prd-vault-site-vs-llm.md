---
keywords: F38, SITE_, password, custom, base_url, #13, #17, #15, #60, LiteLLM, secrets, OTP, FreeRoute, FreeBuild
main_idea: Mode B F38. SITE_* in the LLM list is a custody mix, not a PRD widen. Reopen CLOSED #13 + #17. Do not reopen #15/#16/#18. Login-agent + live TOTP is NEEDS-YOU (default custody-only).
date: 2026-09-13
kind: prd_intake
product: OpenVault
---

# PRD intake - SITE logins vs LLM hops (Mode B/C)

PREFLIGHT: PARTIAL. Reuse `2026-09-11_prd-smart-brain-baseurl.md`, `2026-09-11_freeroute-baseurl-audit.md`, `2026-09-13_google-primary-400.md`. SITE vs LLM mix is the new defect.

## Nearness (artifacts checked, no percentage)

Buyer-visible vault is `:3010/vault` (`apps/web/src/app/vault/page.tsx`). It lists every `GET /api/keys` row as a hop by role, then renders `SecretsPanel` at the bottom. Passwords that landed in `keys.db` as `provider=custom` therefore paint as LLM providers with `(custom)` and `missing base_url for custom provider` (`precheck.py` L80-82).

Already on disk (extend-live, TAS lane 2 OmniRoute + live secrets -- not a clone):

- `/api/secrets*` + `vault/secrets.py` (`password`, `payment_card`, `recovery_codes`, `identity`)
- `SecretsPanel.tsx` on `/vault` (#21)
- New ingest: SITE_* / `*_PASSWORD` -> secrets (`env_ingest.py`, `free_keys_onboard.py`)
- `POST /api/keys` refuses `looks_like_site_password_key` (SITE_|PASSWORD + custom + empty base)
- PM CSV -> SecretStore for Google/Apple/Chrome only (`pm_import.py`, #38)
- Agent retrieve: `openvault secret get` (#39); cards denied
- FreeRoute: `POST /v1/chat/completions`, `/keys#free` paste wizard (#60 CLOSED 2026-09-13)
- FreeBuild: `ship/hosts/` Pages + Coolify + Netlify + Spaceship FTP + VPS SSH (#16 CLOSED; HT1 CLEARED)
- LiteLLM catalog hop `http://127.0.0.1:4000/v1` seeded by `seed.py`

Missing vs this dump: migrate already-imported site rows out of KeyVault; hop list + precheck + proxy skip non-LLM; Bitwarden/KeePass dialect; live TOTP; login-agent.

Live GitHub 2026-09-13: OPEN = none. #13 #15 #16 #17 #18 #60 CLOSED. HT1-HT5 CLEARED. Do not reopen #18.

F27 leftover still explains the GUI: 371 key labels, 0 `/api/secrets` rows.

## Routing

| Item | Mode | Call |
|---|---|---|
| SITE_* / site logins in LLM list | B | REOPEN #13 + #17. Defect. PRD §4 already. |
| missing base_url on passwords | B | leftover of same class. KEEP the error for real custom LLM hops. |
| LiteLLM seeded all-failed | B | leftover of CLOSED #15 seed. KEEP slot. Honesty on #17. Do not reopen #15. |
| Free-API register / UI | B | leftover CLOSED #60. KEEP paste wizard (F37). REFUSE 250-clone. |
| Agent login + OTP guardian | C | KEEP custody APIs. NEEDS-YOU unpark F18(3). Default OOS login-agent. |
| Vercel FreeBuild + stable router | B | KEEP #15/#16 CLOSED EARS. Ack F2. No reopen from this dump. |

## Why #13 + #17, not #15

`proxy.py` will skip empty `base_url` and count a hop failure. `_is_available` still offers those pooled rows (it skips `auth_fail`, not `error`). That pollutes FreeRoute only because passwords are stored as keys. Fixing store + precheck is #13. Vault GUI hop list is #17. Reopening #15 would be a gateway rebuild F37 already refused.

F33 said do not reopen #17 for stay-alive/hide-loopback. This reopen is a different EARS miss: passwords painting as providers.

WIP: 0 in flight now. Reopen pair is 2, one human-inspectable (`:3010/vault`).

## Defaults until founder types otherwise

1. F37 catalog `url-hygiene` vs `leave` -> **leave**
2. Bitwarden/KeePass extra dialect vs migrate existing SITE_* rows -> **migrate**
3. Unpark login-agent + live TOTP vs custody-only -> **custody-only** (reveal + consume-code + Pointer/Cortex types)

## Next writer

prd done -> **epic-agent** reopens Netie-AI/OpenVault#13 and #17, files tickets (migrate + skip-precheck + vault list honesty). Ticket-runner waits. Stop on item 5 until NEEDS-YOU pick.

No OpenVault ticket from PRD Agent.
