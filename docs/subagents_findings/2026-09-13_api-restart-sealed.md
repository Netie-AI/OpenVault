---
keywords: TOTP, sealed, :5000, unseal, #65
main_idea: Current OpenMW on :5000. POST /totp 403 sealed not 405.
date: 2026-09-13
kind: ops
product: OpenVault
---

Restarted `:5000` onto `D:\OpenVault\OpenMW` (`OPENVAULT_HOME=D:\OpenVault\.openvault`). POST `/api/secrets/totp` now 403 vault sealed (was 405 Method Not Allowed). `:3010/vault` shows Unseal. Founder must unseal before TOTP store / current-code / chat hops decrypt.
