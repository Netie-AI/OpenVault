# 2026-09-13 Detached :3010 + evidence comments

Keywords: :3010, detached, web-keep, PATCH, SITE_, #63, #64, #65, #66
Main idea: Cursor-tracked next start dies with Windows -1. Detached npm.cmd + watchdog. Tickets 63-66 have live evidence comments. Do not close. Do not restart :5000.

## Evidence

- :3010 vault/keys/ship 200 after detached start. :5000 sealed=false. keys 15 / site 0. LiteLLM Off honesty string. chat 200. :4000 down.
- pytest migrate+providers include PATCH refuse and disabled LiteLLM no-connect.
- Issue comments: 63-66. Founder still walks #17 HUMAN_TEST_GATE.

## Not done

- Live API process does not yet have PATCH refuse / disabled-litellm skip until restart+unseal.
- Do not start LiteLLM on :4000. Do not paint healthy.
