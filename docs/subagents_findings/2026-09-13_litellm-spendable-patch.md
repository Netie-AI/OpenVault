# LiteLLM off spendable; live PATCH still remixes

Keywords: LiteLLM, spendable, PATCH, SITE_, secret get, :3010, :5000
Main idea: Spendable catalog no longer lists the dead :4000 proxy. Agent
SITE_ get fails closed. Live uvicorn PATCH still 200 for SITE_ reshape;
do not restart (seals). Probe hop deleted.

## Evidence (2026-09-13)

- `/freeroute` spendable: no LiteLLM, no SITE_*. Fallback hops LLM-only.
- POST `/api/keys` SITE_ -> 400. ingest-env dry-run SITE_PASSWORD -> secrets.
- PATCH SITE_PASSWORD on a throwaway hop -> 200 on live pid 33028, then DELETE.
- pytest 56: retrieve leftover-hop fail-closed, spendable excludes litellm.
