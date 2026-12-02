# Cursor as an OpenVault provider (NL-67b)

Opt-in `/v1` hop. Off unless `OV_CURSOR_PROVIDER` is exactly the digit `1`.
Any other value (unset, `true`, `yes`) leaves the walk byte-identical: a
policy that names a `cursor` hop is skipped and no Cursor request is
considered. Cloud Agents REST is a second flag, `OV_CURSOR_REST=1`, and is
fallback only.

This is not a chat-completions API. Cursor's own docs (read 2026-12-02):
"The Cloud Agents API and SDKs ... are not a standalone model-inference or
chat-completions API." Every call is an agent run. OpenVault translates one
OpenAI-shaped chat body into one text-only agent run and returns an
OpenAI-shaped `chat.completion`.

DMS keeps sending only `role`. Model ids and effort stay in the OpenVault
route policy.

## Flags

| Env | On | Off |
|---|---|---|
| `OV_CURSOR_PROVIDER` | exact `1` | anything else, including unset and `true` |
| `OV_CURSOR_REST` | exact `1` (and the provider flag is also on) | local Python SDK runtime |

No box `config/route_policy*.json` ships a cursor hop. Caps, bind address,
and `OPENVAULT_ALLOW_PUBLIC_BIND` are unchanged. Daily 500 stays.

## Example role step (do not ship this in a policy file)

```json
{
  "roles": {
    "reason": [
      {
        "provider": "cursor",
        "model": "grok-4.6",
        "effort": "high",
        "fast": "false"
      }
    ]
  },
  "models": {
    "cursor/grok-4.6": {
      "free": false,
      "usd_per_1m_in": 2,
      "usd_per_1m_cache_read": 0.5,
      "usd_per_1m_cache_write": 2,
      "usd_per_1m_out": 6
    }
  }
}
```

A paid hop still needs a USD cap (the same `paid_default` rule as Anthropic).
A policy that marks `cursor/*` free does not load.

Load an operator file with `OPENVAULT_ROUTE_POLICY`. Do not point that env at
the box config.

## Effort mapping (GET `/v1/models`, pinned 2026-12-02)

Neutral `effort` on the hop maps onto the model's own param id. Absent
`effort` or `fast` means that param is not sent (model default; keeps
Cursor's prompt cache stable). A value the model does not list is a typed
400 `cursor_model_param_unknown` naming the param. Never a silent default.

| Model id | Effort param | Values | `fast` |
|---|---|---|---|
| `composer-2.5` | none | -- | `false` / `true` |
| `claude-sonnet-5-5` | `reasoning_effort` | low, medium, high, xhigh, max | -- |
| `claude-opus-5-5` | `effort` | low, medium, high, xhigh, max | `false` / `true` |
| `grok-4.6` | `effort` | low, medium, high, xhigh | `false` / `true` |
| `grok-4.7` | `reasoning_effort` | low, medium, high, xhigh | -- |

`GET /v1/models` is cached for 1 hour and refreshed on an upstream 400.

## How a call runs

1. Primary: Python SDK local runtime (`tools=[]`, `disallowed_tools` includes
   `task`, `mcp`, `shell`, a fresh empty temp `cwd` deleted after the call).
   Agent loop on this box, inference on Cursor.
2. Fallback (`OV_CURSOR_REST=1`): `POST https://api.cursor.com/v1/agents`
   with no `repos` (no-repo agent), stream until `result`, read
   `GET /v1/agents/{id}/usage?runId=`, then archive the agent.

Tools, images, `n > 1`, and `stream` are typed 400
`openvault_cursor_unsupported` (stream is skipped when a later hop can
serve, same as Anthropic). JSON mode is instruct-and-parse, same as the
Anthropic adapter.

The key is read only from the OpenVault vault (provider id `cursor`,
env-import name `CURSOR_API_KEY`) through a `KeyHandle` closure. It is
revealed only while building the request, never logged, and errors go
through `provider_error_text`. Importing the key into the box vault is an
auth/key change with a 1-hour founder-objection window. It is not part of
this PR.

## Egress / customer data

Cursor is a new egress destination (Cursor, then the model vendor).
`local_only` requests and `strict` pins never select this hop. `role` plus
`local_only` or `strict` stays 422 `openvault_role_conflict`.

Only test data goes through this hop until the founder says customer data
may leave for Cursor.

## Token accounting

`usage_events` additive columns (default 0 / empty): `input_tokens_uncached`,
`cache_read_tokens`, `cache_write_tokens`, `reasoning_tokens`, `effort`,
`stage`, `ask_id`, `question_id`, `provider_run_id`, `cost_source`
(`estimate` or `provider_billed`).

Optional request headers, stored only, never used to route:

- `X-OpenVault-Stage`: `plan`, `link`, `sql`, `verify`, `repair`, `answer`,
  `askback`, `assist`; anything else becomes `other`
- `X-OpenVault-Ask-Id` and `X-OpenVault-Question-Id`: max 64 chars,
  `[A-Za-z0-9_.:-]`

Reply `usage`:

- `prompt_tokens` = input (including cache)
- `completion_tokens`
- `prompt_tokens_details.cached_tokens` = cache read
- `cache_read_input_tokens`, `cache_creation_input_tokens`,
  `reasoning_tokens`, `provider_run_id`

Cost: uncached x in + write x cache_write + read x cache_read + out x out,
with model price keys under `cursor/<model>`. Missing cache price uses the
full input rate. When `agent.get_usage()` returns billed dollars, that
value is stored and `cost_source=provider_billed`.

`GET /api/usage/breakdown` and `GET /v1/usage/breakdown` (same auth as
other usage reads) return aggregates only: calls, input, uncached, cache
read, cache write, output, reasoning, cost, p50/p95 latency, cache hit
rate = read / (read + write + uncached). No prompts, no keys.

## Live check

Not run on this PR. The box vault has no `cursor` key, and this PR does
not import one. Latency numbers versus the Anthropic hop
(`usage_events.latency_ms`) are therefore not measured here. After a
founder-window key import, run the check on a non-box test OpenVault
instance with a temporary local policy file (not the box config), test
prompt only:

1. One `role` call per model: `composer-2.5`, `claude-sonnet-5-5` (effort
   low), `claude-opus-5-5` (effort low), `grok-4.6` (effort high), prompt
   "Reply with the single word ok." plus a fixed 700-token system block.
2. Repeat the Sonnet call within 60 s and report whether
   `cache_read_input_tokens > 0` through Cursor.
3. Report per call: wall latency (p50 over 3 calls for grok-4.6), usage,
   cost. Expected total under $0.10.
4. State whether local-runtime latency is fit for per-question serving.

Rate limits (user key, REST): `POST /v1/agents` 100/min and 1,000/h;
follow-ups 30/min; `GET /v1/models` 30/min. Whether the local SDK runtime
shares those budgets is not documented.

## Founder items still open

1. Import `CURSOR_API_KEY` into the box vault (1-hour objection window).
2. Customer-data egress to Cursor (and then the model vendor). Until that
   GO, only test data.
