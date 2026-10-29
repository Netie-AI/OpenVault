# OpenVault - Status

> Canonical "what's true now." History: [`CHANGELOG.md`](CHANGELOG.md). Deferred:
> [`PARKING_LOT.md`](PARKING_LOT.md). Map: [`docs/ACTIVE.md`](docs/ACTIVE.md).

Last reconciled: 2026-09-13. WIP: 2 epics -- #13/#17. Vault **unsealed**.
LiteLLM last_error honest (`proxy not running on :4000`). SITE_* in secrets.
Do not reopen #15/#16/#18. No public `:5000`. HT1-HT5 CLEARED.

**UI:** `http://127.0.0.1:3010/` (detached `next start` + web-keep.ps1) and
`openvault app`. Turbopack is not used. Free Keys wizard on `/keys#free`
(Groq first). Ship targets are in-repo hosts only (DR-0003).

## Branch estate (2026-09-11 merge wave)

17 branches unmerged vs `origin/main`. 14 are squash-merge ghosts. PRs #5/#7
closed unmerged. Ghost deletion is NOT independently verified.

## Known-red - do not report this suite as green

`OpenMW` 5 collection errors (`test_key_channel_quant`, `test_kv_quant`,
`test_prefetch_flash`, `test_prefetch_sparsity`, `test_run`). One binding-point
class is likely (R-0004).

## Distance

Checked: agent `secret get` migrates leftover SITE_ hops into secrets
(live PATCH remix then get: kind=password, keys stay 15). Vault GUI
SITE_* only under Passwords. LiteLLM Off, not spendable. PATCH remix still
200 on live `:5000`. Usage $/unit NEEDS-YOU.

## Next

| # | Status |
|---|--------|
| F38 #63 migrate | Live: 15 hops, 357 passwords, 0 SITE_ in /api/keys. |
| F38 #64 hop list | Vault hops LLM-only. GET /api/keys filter in tree, not live process. |
| F39 #65 TOTP+CLI | Live totp list RFC6238. Password list 357. |
| F39 #66 TOTP panel | Current code on `:3010/vault`. Seed not shown. |
| LiteLLM slot | Off on vault. Hidden from FreeRoute spendable. :4000 down. |
| OpenMW collection errors | 5 files, one root-cause class. |
| Usage $/unit | NEEDS-YOU. Display SKUs locked (DR-0013). |

## HT gates (#18 CLOSED, boxes ticked)

HT1 `https://netie.ai/ht1-demo/`. HT2 API chat 200. HT3 passphrase-scrypt + bak
retired. HT4 Cortex healthy. HT5 inject; public `.env` 403.

## Clone-and-verify

```bash
cd OpenMW && uv run pytest tests/ -q
```
