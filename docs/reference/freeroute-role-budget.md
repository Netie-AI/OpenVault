# FreeRoute role routing, spend caps, and response stamps (Refs #148)

Contract for Cortex #303/#304 on `POST /v1/chat/completions`. Code:
`OpenMW/openmw/openvault/vault/route_policy.py`. Config:
`OpenMW/openmw/openvault/vault/route_policy.json`.

## Request fields

| Field | Values | Behaviour |
|---|---|---|
| `role` | `sql` \| `tool` \| `reason` \| `summarize` \| `grain` \| `ontology` \| `escalate` | Walks that role's ordered model list from the policy. Free models come first. On a provider failure the walk moves to the next entry in order. `model` is not used to pick the hop. `escalate` is the opt-in Claude rung; its shipped list is empty (see the F110 section below). |
| `role` omitted or `null` | - | Pool walk, same order as before. A paid hop still needs a USD cap. Without one it is 402 `paid_default` and is not sent. Free hops are unchanged. |
| `role` anything else (`""`, `"SQL"`, `"chat"`, `7`) | - | **422** `openvault_unknown_role`, with `allowed: ["sql","tool","reason","summarize","grain","ontology","escalate"]`. No upstream call. |
| `role` with `strict` (or `X-OpenVault-Strict`) or `local_only` | - | **422** `openvault_role_conflict`, with `conflicts_with`. |
| `service_id` | string, max 128 | Budget scope for a loopback caller, e.g. `cortex`. An issued `ov_` key is always its own scope (its key id), and this field is ignored for keyed callers. Default: the loopback host. |

Gateway-owned fields never go upstream. The one list is `GATEWAY_ONLY_FIELDS` in
`OpenMW/openmw/openvault/vault/proxy.py`: `role`, `service_id`, `schema` (a caller's
schema name; the real schema travels in `response_format`, forwarded unchanged),
`reading` (the DMS grain reading number), `local_only` and `strict`. Any other
undeclared top-level field is forwarded as sent.

## How a walk ends (Refs #190)

| Upstream answer | Effect |
|---|---|
| 400/422 naming a top-level field OpenVault wrote into that hop (for example `stream_options` on a capped paid stream) | `gateway_body`: the walk moves on. Key health unchanged. |
| 400 with Groq `error.code` `tool_use_failed` or `json_validate_failed`, or a `failed_generation` field | `output_failed`: the model's tool call or JSON failed, not the request. The next model or hop is tried. Key health unchanged; the model's text is never matched against the rate-limit or context phrase tables. |
| Any other 400/422 | The caller's request: **400** `openvault_non_retryable`, the walk ends. |

When a role walk serves nothing:

| Case | Response |
|---|---|
| Every ladder step was rate limited (a 429, or the model already parked) | **429** `openvault_all_hops_rate_limited`, `Retry-After` and `error.retry_after_s` from the soonest park. |
| No ladder provider has a usable key, and at least one ladder key is parked | **503** `openvault_all_hops_parked` with `Retry-After` from the soonest key park. |
| No ladder provider has a usable key (none in the vault, or quota, auth or circuit) | **503** `openvault_role_no_hops`; the message names the ladder providers. |
| Ladder steps existed but none could be sent (circuit open, no model, a cap below the reasoning floor, an empty opt-in list) | **503** `openvault_role_no_hops`, reasons in `details`. |
| At least one hop was sent and failed for another reason | **502** `openvault_fallback_exhausted`, as before. |

With `OPENVAULT_EGRESS_PACE=1`, `openvault_role_no_hops` is one of the outcomes the
gate waits on when a key was busy.

**Sealed vault.** The seal is checked before the parked and no-keys refusals, so a
sealed vault answers **403** `openvault_vault_sealed` (no `Retry-After`) instead of
"all hops parked" or "no keys". The local hop (`OPENVAULT_LOCAL_BASE_URL`) needs no
decrypt and still serves: `local_only: true`, and local-first on a pool walk when its
probe is up. If the local hop is not on the walk (a role ladder) or does not serve,
the answer is the 403. A `local_only` request with no local hop configured keeps its
own `openvault_local_only_unavailable` refusal.

**Daily token limit per provider account.** A provider's catalog
`daily_token_limit` (groq: 200,000) is an account allowance. Keys that share a
non-empty `account_id` share one allowance, summed from their own `usage_events`
rows; when it is spent, only that account's keys are hidden until the reset. A key
with an empty `account_id` keeps the provider-wide sum (every row of that provider,
keyless rows included), exactly as before. The same view drives the walk, strict-pin
reasons, `GET /api/freeroute/status` health, and `GET /api/keys/{id}/health`. Until
an operator records `account_id` on pooled keys, routing is unchanged.

## Response stamps

Every JSON response from the gateway carries these top-level fields. That
includes errors and fallbacks. The existing `served_provider`, `served_model`,
and `served_local` fields stay.

| Field | Served | Nothing served |
|---|---|---|
| `model` | catalog id actually sent to the hop that served (after any fallback) | `null` |
| `provider` | provider id of that hop, e.g. `groq` | `null` |
| `tokens_in` | upstream `usage.prompt_tokens`, or `null` if upstream sent no usage | `0` |
| `tokens_out` | upstream `usage.completion_tokens`, or `null` | `0` |
| `est_cost_usd` | from the policy price table. A free model costs `0.0`. A paid model without a price is the string `cost_unknown` (never null, never `0.0`). When usage is missing on a priced hop it is the reserved worst case | `0.0`, or `cost_unknown` when the refusal is an unpriced paid model |

Streams add `model` and `provider` to every `data:` chunk. The token and cost
fields go on the chunk that carries `usage`, so send
`stream_options.include_usage: true` to get them. The 401 auth refusal body is
unchanged and is not stamped.

## `budget_exceeded` refusal

HTTP **402** only when every hop has been considered and none served. No
upstream call is made for the refused hop. That hop is skipped, its cap name
is written to `hop_attempts`, and the walk tries the next hop. A provider
402 parks that key and is the same kind of skip. Prices, caps, and the rule
that an unpriced model is paid do not change.

```json
{
  "error": {
    "type": "openvault_budget_exceeded",
    "reason": "budget_exceeded",
    "cap": "caller.daily_usd",
    "message": "caller.daily_usd is 1.0 USD; 0.99 spent, this request needs ~0.02",
    "cap_detail": {
      "scope": "caller", "id": "cortex", "limit_name": "daily_usd",
      "limit": 1.0, "spent": 0.99, "requested": 0.02, "unit": "usd",
      "provider": "openai", "model": "gpt-4o-mini"
    },
    "details": ["..."]
  },
  "model": null, "provider": null, "tokens_in": 0, "tokens_out": 0, "est_cost_usd": 0.0,
  "served_provider": null, "served_model": null, "served_local": false
}
```

`cap` is one of `key.daily_usd`, `key.monthly_usd`, `caller.daily_usd`,
`caller.monthly_usd`, `request.max_tokens_per_request` (`unit: "tokens"`),
`request.completions` (`unit: "completions"`, see Cap rules), or
`paid_default`. `paid_default` means a paid hop was reached and no USD cap is
set for that vault key or caller. That includes a request that omits `role`.
For a key cap, `id` is the first 8 characters of the vault key id.
`requested: null` means the paid model has no price, so the cap cannot be
checked, and `est_cost_usd` on that response is `cost_unknown`.

## Downgrade stamp

When a hop is refused by a cap (including `paid_default` and an unpriced paid
model) and a later hop serves, the response says so. The body fields are
`served_downgraded: true`, `downgraded_from` (the first refused hop,
`provider/model`), and `downgraded_to` (the hop that served). The headers are
`X-OpenVault-Served-Downgraded: true`, `X-OpenVault-Downgraded-From`, and
`X-OpenVault-Downgraded-To`. The same three values are stored on the usage
ledger row. A response that was not downgraded omits them. Streams put the
body fields on each `data:` object and the headers on the response.

## Policy file

- Shipped defaults: `OpenMW/openmw/openvault/vault/route_policy.json`.
- Operator override: `OPENVAULT_ROUTE_POLICY=/path/to/policy.json`, read on
  every request. A role list there replaces that role. `models` entries are
  checked before the defaults (an exact `provider/model` beats a glob). `caps`
  entries merge by id. If the file is unreadable or invalid, the gateway
  returns 503 `openvault_route_policy_invalid`. It does not run without caps.

Default role lists. All are free tier on providers OpenVault already supports.
The catalog has no Qwen2.5-Coder-32B id, so `sql` uses the closest Qwen-class
catalog ids.

| Role | Order |
|---|---|
| `sql` | groq `qwen/qwen3.8-27b`, openrouter `qwen/qwen3.8-27b:free`, sea_lion `aisingapore/Qwen-SEA-LION-v4.5-27B-IT` |
| `tool` | groq `openai/gpt-oss-20b`, google `gemini-3.1-flash-lite`, nvidia `openai/gpt-oss-20b` |
| `reason` | groq `openai/gpt-oss-120b`, sambanova `gpt-oss-120b`, nvidia `nvidia/nemotron-3-super-120b-a12b`, openrouter `nvidia/nemotron-3-ultra-550b-a55b:free` |
| `summarize` | google `gemini-3.1-flash-lite`, groq `openai/gpt-oss-20b`, openrouter `google/gemma-4-31b-it:free`, sambanova `gemma-4-31B-it` |
| `grain` | groq `openai/gpt-oss-20b`, google `gemini-3.1-flash-lite`, openrouter `google/gemma-4-31b-it:free` |
| `ontology` | groq `openai/gpt-oss-120b`, openrouter `nvidia/nemotron-3-ultra-550b-a55b:free`, google `gemini-3.5-flash` |

`grain` (DMS grain AI: short classification and mapping) and `ontology` (DMS
ontology compile: structured JSON generation) are pinned to groq, google and
openrouter only, by the 2026-08-22 decision that DMS model calls never reach
DeepSeek. They carry no nvidia, sambanova or sea_lion hop.

The defaults mark these providers' models free: `groq/*`, `google/*`, `nvidia/*`,
`sambanova/*`, `sea_lion/*`, `openrouter/*:free`, and `local_qwen/*`. Every other
model is paid. The default file ships no paid prices, because a guessed number
would read as a measured one. An operator file adds the price for each paid
model. Default caps: none, and `max_tokens_per_request: null`.

Example override. Replace the `<...>` placeholders with the provider's own
published rate. The file will not load until you do. Do not use `0`: a paid
model priced at 0 never moves a cap.

```text
{
  "roles": {"sql": [{"provider": "groq", "model": "qwen/qwen3.8-27b"},
                    {"provider": "openai", "model": "gpt-4o-mini"}]},
  "models": {"openai/gpt-4o-mini": {"usd_per_1m_in": <in>, "usd_per_1m_out": <out>}},
  "caps": {
    "max_tokens_per_request": 4096,
    "keys": {"<vault key id>": {"daily_usd": 2, "monthly_usd": 20}},
    "callers": {"cortex": {"daily_usd": 1, "monthly_usd": 10, "max_tokens_per_request": 2048}}
  }
}
```

## Anthropic opt-in

Anthropic is not in the default role lists. A vault key with `provider: anthropic`
does not receive `/v1/chat/completions` traffic on its own. The historical
pool-walk skip (`anthropic chat not via /v1 proxy yet`) stays in that case.
With `OPENVAULT_ROUTE_POLICY` unset, the walk is the shipped
`route_policy.json` and nothing else.

Founder decision 2026-11-27 07:27 SGT: Claude is the DMS serving path. The
example is `config/route_policy.claude.json`. It is not loaded by default.
Enable it with the env var set to that file (absolute path, or a path the
process can open):

```text
OPENVAULT_ROUTE_POLICY=/path/to/OpenVault/config/route_policy.claude.json
```

Unset the variable to go back to the shipped defaults. A role list in the
example replaces that role. The default free-model globs stay underneath.

| Role | First hop | Why |
|------|-----------|-----|
| `sql`, `tool`, `summarize` | `claude-sonnet-5-5` | DMS answer and SQL serving. These are the lighter rungs in the default ladder. |
| `reason` | `claude-opus-5-5` | Escalation and hard work. |
| `grain`, `ontology` | `claude-opus-5-5` | Named by the founder for Opus. |

After the Claude hop, each role keeps its current free hops whose provider is
`groq`, `google`, `openrouter`, or `nvidia`, in the same order. `sea_lion` and
`sambanova` are left off this example. `grain` and `ontology` had no nvidia
hop, so they still do not.

Prices in that file are the Claude API base rates, USD per million tokens, from
<https://platform.claude.com/docs/en/about-claude/pricing> (model ids
`claude-sonnet-5-5` and `claude-opus-5-5`,
<https://platform.claude.com/docs/en/about-claude/models/overview>):

| Model | Input | Output | Cache write (5 min) | Cache read |
|-------|-------|--------|---------------------|------------|
| Claude Sonnet 5.5 | $2 | $10 | $2.50 | $0.10 |
| Claude Opus 5.5 | $4 | $20 | $5 | $0.20 |

Optional policy keys per model: `usd_per_1m_cache_write` and
`usd_per_1m_cache_read`. Official numbers above are from
<https://docs.claude.com/en/docs/build-with-claude/prompt-caching>
(Sonnet 5.5 write 1.25x input = 2.5, read 0.05x = 0.10; Opus 5.5 write 5,
read 0.20). Do not put them in the box config from this change; the founder
adds them. With those keys set, estimated cost is uncached x input + write x
cache_write + read x cache_read + out x output. If a cache price is missing,
read and write are priced at the full input rate so a cache hit never under-
counts against the cap.

`prompt_tokens` is still input + cache write + cache read. The OpenAI-shaped
usage object also carries `prompt_tokens_details.cached_tokens`,
`cache_read_input_tokens`, `cache_creation_input_tokens`, and
`input_tokens_uncached`. The ledger stores the last three counts on
`usage_events` (`cache_read_tokens`, `cache_write_tokens`,
`input_tokens_uncached`). Response-cache `cache_hit` is unchanged. Batch
pricing is not used.

Default Anthropic breakpoints are off unless `OV_PROMPT_CACHE` is exactly
`1`. Caller-sent `cache_control` is always forwarded. The adapter never
sends a top-level `cache_control` (that would write the last, varying block).

The one spend knob is `caps.callers.dms.daily_usd`, set to `20`. Both Claude
models draw from that one daily ceiling. A rough day at these rates is about
$0.02 for a 4k-in / 1k-out Sonnet answer and about $0.16 for a 20k-in / 4k-out
Opus compile, so $20 is about a thousand Sonnet answers or about a hundred
Opus compiles. Change that one number. Do not copy it onto a second cap.

The cap binds when the caller id is `dms`. Loopback DMS sends
`"service_id": "dms"`. An issued `ov_` key is its own caller id and ignores
`service_id`; move the same number onto `caps.keys.<vault key id>` and remove
the caller entry so there is still one number. The vault key `provider` must
be `anthropic`. The free-text label is not a gate. The key is sent as
`x-api-key` and is not logged.

Without `usd_per_1m_in` and `usd_per_1m_out` the hop is refused as unpriced
(`requested: null`, `est_cost_usd` is `cost_unknown`) and nothing is posted.
The walk tries the next hop. Without a `daily_usd` or `monthly_usd` on the
key or the caller, the hop is refused as `paid_default` whether or not the
request names a role. The same #148 caps and `model` / `provider` / `tokens_in` /
`tokens_out` / `est_cost_usd` stamps apply. A 401, 429, or 529 (overload,
mapped to 503) walks to the next hop in that role.

`stream: true` is not translated. If a later hop can stream, the walk uses it.
If anthropic was the only hop, the response is 400
`openvault_anthropic_unsupported`.

## Per-ask budget and light-first tiers (COST-ROUTER-01, Refs #195)

Off unless the gateway runs with `OV_ASK_BUDGET=1` (exactly `1`). With the flag off these headers are ignored, and the `ask_budget_usd` body field is neither read nor stripped, so it goes upstream as it always has. Responses and upstream bodies are byte-identical to a build without the feature (`test_flag_off_is_byte_identical`).

| Request part | Meaning |
|---|---|
| `X-OV-Ask-Id` header | One analyst question, 1-64 of `A-Z a-z 0-9 _ . : -`. Every request that names it shares one budget and one ledger key. Scoped by caller, so two callers cannot collide. |
| `X-OV-Ask-Budget-Usd` header | Optional. Above 0, at most 100. Needs `X-OV-Ask-Id`. |
| `ask_budget_usd` body field | Optional. The same as the header, as a JSON number or numeric string (`true` and lists are 422). With both, the smaller applies. Flag on, it is a gateway-only field and never goes upstream. |
| `X-OV-Escalate: retry_heavier` header | The one escalation signal. Only on `sql_light` or `reason_light`, with an ask id. Walks the heavy role's list instead, once per ask. Any other value is 422 `openvault_ask_invalid` (`field: escalate_value`). |

The budget that applies is the smallest of the header, the body field, `caps.callers.<caller>.ask_usd` and `caps.ask_usd`. A hop's spend is its measured usage priced by the policy. With no usage frame it is the same worst-case hold the daily caps reserve (prompt estimate plus the output bound). The check uses that hold, so an ask never spends past its budget, and concurrent requests of one ask count each other's holds. Daily, monthly and per-request caps are checked first and unchanged. An ask budget can only refuse more. A hop that would cross it is skipped like any other budget refusal: a later free hop may serve (stamped `served_downgraded`), otherwise the answer is 402 with `type: openvault_ask_budget_exceeded`, `reason: budget_exceeded`, `cap: ask.ask_usd`, `cap_detail.id` set to the ask id, and, for the caller's honest partial, `ask_id`, `ask_budget_usd` and `ask_spent_usd`. The rest of the body has the same keys as every other cap 402, including `details`. Free hops are never refused by an ask budget.

Per-ask memory is bounded. Spend is summed from the ledger. In-flight holds leave `_PENDING` when the request's row is written. An admitted escalation stays in process memory only until its ledger row is written or it fails, with a 1 h TTL and 10,000 entries as a backstop. Minting ask ids cannot grow process memory without limit.

An ask budget does not count as the USD cap a paid hop needs. Ask ids are minted by the caller, so a per-ask number alone would let a caller spend without limit across ids.

Light tiers: `sql_light -> sql`, `reason_light -> reason`. The caller asks for the light role first. When its own checker rejects the answer, it repeats the request once with `X-OV-Escalate: retry_heavier`. A second escalation in the same ask is 409 `openvault_escalation_used`. The policy file names every model; the caller never does.

Ledger: `usage_events.ask_id`, `usage_events.route_tier`, and the same two columns on `route_spend`. Each `route_spend` row also carries `provider`, `model_served`, `prompt_tokens` and `completion_tokens` (added through the store's `_add_column` migration; older rows read as `""` / `0`). One row per hop then holds ask_id, role, tier, model, tokens and est USD, and never a key value. `GET /api/usage/asks?since=<epoch>` (default: the last 24 hours) returns one row per `(service_id, ask_id)` with hops, USD, escalations and roles, plus `usd_per_ask`. `GET /api/usage/asks/<ask_id>` returns that ask's hops, oldest first: `role`, `tier`, `provider`, `model`, `prompt_tokens`, `completion_tokens`, `est_usd`, `usage_estimated` (no usage frame: the reserved estimate was billed) and `status` (refused hops included at 0 USD). An issued key sees only its own hops. A loopback operator may add `?service_id=`. Anyone else gets the same refusal as `/api/usage/asks`.

## Cap rules

- A model is paid unless the policy marks it `"free": true`.
- A paid hop runs only if the vault key it would spend, or the caller, has a
  `daily_usd` or `monthly_usd` cap. Without one the hop is refused as
  `paid_default` (402). A request without `role` still walks the pool, but a
  paid pooled key does not serve when no cap applies.
- Each applicable cap is checked before the hop: spent in the window, plus
  in-flight holds in this process, plus this hop's worst case (prompt estimate
  plus the output budget actually sent, once per completion). Windows are UTC
  day and UTC month.
- Images: each image part (`image_url`, `input_image`, `image`) adds the model's
  per-image allowance to that worst case. The allowance is
  `models[*].image_tokens` (a positive integer) when the policy names one, else
  `DEFAULT_IMAGE_TOKENS` = 48,169: OpenAI's gpt-4o-mini at high detail, 2,833 base
  tokens plus 8 tiles of 5,667, the largest published per-image count we know of.
  A character count of an image part (about 26 tokens for a URL) let concurrent
  vision requests overshoot a hard cap several times over (Refs #190). Free hops
  hold nothing, images or not. The ledger still records the measured usage.
- Completions: a capped paid hop reserves `n` times `best_of` completions
  (each defaults to 1). Each must be a whole number from 1 to 128. Anything
  else (a string, float, bool, zero, negative, over 128) cannot be bounded, so
  that hop is refused as `request.completions` and no upstream call is made.
- Output bound: a capped paid hop always sends the output budget it reserved.
  A caller who named none gets `max_tokens` set to the 1024 default, or
  `max_completion_tokens` if that is the field they used. A streamed one also
  gets `stream_options.include_usage: true` (other `stream_options` keys are
  kept), so the ledger records the usage frame instead of the hold, and the
  client receives that frame. A free hop is sent exactly as the caller wrote
  it. A paid hop with no cap is not sent.
- Spend persists in keys.db table `route_spend`. It sits beside `usage_events`
  and uses the same `event_id`. There is no new store.
- `max_tokens_per_request` is the smaller of the global and the per-caller
  value. A larger `max_tokens` is refused. With no `max_tokens`, the cap is
  sent. It also bounds the reasoning floor: a reasoning model that needs more
  than the cap is skipped.
- Holds are per process. Two gateway processes that share one keys.db can each
  admit one hop past a cap before the other's row lands.
- If the ledger write fails for a paid hop that served, the response is
  unchanged but the hold is not released: it keeps counting against the caps
  until the process restarts, and an error `usage_ledger_write_failed_hold_kept`
  is logged. A hop that served nothing releases its hold as usual.
- An unreadable policy file returns 503 with the file name only. The full path
  and the OS error go to the log (`route_policy_unreadable`).

## Claude as an opt-in escalation tier (F110)

Founder decision 2026-10-29: Claude is the "stronger model via OpenVault"
escalation rung. It is **off by default** (BANK-03: outside and paid models are
off by default). The free pins stay the default for every role.

Nothing here is a new config key. The gate is the mechanism above: a role list,
the `models` price table, and a cap.

**Shipped default.** No role list names Anthropic, no `anthropic/*` or `claude-*`
entry is in `route_policy.json`, and `escalate` is an accepted role whose shipped
list is empty. `role: "escalate"` with the shipped policy returns **503**
`openvault_role_no_hops` with `details` containing `role escalate: the route
policy lists no hops for it (opt-in tier is off)`. No upstream call is made.

**Turning it on takes all four of these.** Remove any one and nothing is sent to
Anthropic:

1. An operator `OPENVAULT_ROUTE_POLICY` file whose `roles.escalate` names an
   `anthropic` hop (models: `claude-opus-5-5`, `claude-sonnet-5-5`,
   `claude-haiku-5-5`; Sonnet is the default escalation rung). Any other role can
   name one the same way, as `config/route_policy.claude.json` does (see Anthropic
   opt-in above).
2. A price for that model in the file's `models`. Without one the hop is refused
   (402, `requested: null`, "has no price in the route policy"). A file that marks an
   Anthropic model `free` does not load (503 `openvault_route_policy_invalid`).
3. A USD cap that applies: `caps.keys.<vault key id>` or `caps.callers.<id>`
   with `daily_usd` or `monthly_usd`. Without one the hop is refused as `paid_default`.
4. A healthy **pooled** vault key whose provider is `anthropic`. Without one the hop
   is skipped and `details` names it: `anthropic/<model>: no healthy vault key for
   provider anthropic`.

The caller then sends `role: "escalate"`, or the role whose list names the hop
(and `service_id` when loopback).

Example operator file. Replace each `<...>` with Anthropic's own published rate for
that model; the file will not load until you do.

```text
{
  "roles": {
    "escalate": [
      {"provider": "anthropic", "model": "claude-sonnet-5-5"},
      {"provider": "anthropic", "model": "claude-opus-5-5"}
    ]
  },
  "models": {
    "anthropic/claude-opus-5-5":   {"usd_per_1m_in": <in>, "usd_per_1m_out": <out>},
    "anthropic/claude-sonnet-5-5": {"usd_per_1m_in": <in>, "usd_per_1m_out": <out>},
    "anthropic/claude-haiku-5-5":  {"usd_per_1m_in": <in>, "usd_per_1m_out": <out>}
  },
  "caps": {
    "max_tokens_per_request": 8192,
    "keys": {"<vault key id of the anthropic key>": {"daily_usd": 5, "monthly_usd": 50}}
  }
}
```

Behaviour that differs from the OpenAI-compatible hops:

- **Only a role hop reaches it.** A request with no `role` (the pool walk), a strict
  pin, or `local_only` never serves Anthropic, even with an Anthropic key in the vault
  (that hop keeps the historical skip, `anthropic chat not via /v1 proxy yet`). The
  role's own list is what names it.
  Putting Anthropic after free hops in a role list makes it a fallback; putting it
  alone in `escalate` makes it an explicit upgrade.
- **Dispatch.** Non-streaming only, through `vault/anthropic_messages.py`
  (`POST https://api.anthropic.com/v1/messages`, `x-api-key`). The URL is fixed: the key
  is never sent to a `base_url` stored on a vault record. Errors are mapped so the
  existing walk classifies them (529 becomes a retryable 503).
- **Tools (Refs #230).** OpenAI `tools` (`type: function`) are translated to Anthropic
  `tools`; `tool_choice` `auto` / `none` and `parallel_tool_calls: false` map; assistant
  `tool_calls` and `role: tool` results map both ways, and a `tool_use` reply comes back
  as `message.tool_calls` with `finish_reason: tool_calls`.
- **Unmappable shapes skip the hop.** A forced `tool_choice` (`required` or a named
  function), legacy `functions` / `function_call`, a non-function tool type, tool
  history with no `tools`, or `n > 1` skips the anthropic hop before a spend hold is
  taken and before the key is used. The hop is named in `details` as
  `<label>: unsupported (<reason>)` and the walk moves on. An image request skips the
  hop (no vision model is catalogued), and so does `stream: true`. Only a walk with no
  other hop returns typed 400 `openvault_anthropic_unsupported` (see Anthropic opt-in
  above). `temperature` and `top_p` are not forwarded.
- **Gone models.** A 404 or 410 from any hop (Anthropic included) is
  `model_unavailable`: that (key, model) is ejected for this request, recorded in
  `details` as `<label>: HTTP 410 (model_unavailable)`, and the walk moves on. Key
  health is not touched.
- **Output floor.** Anthropic hops get at least `max_tokens: 4096` (the adapter's
  `DEFAULT_MAX_TOKENS`), also when the caller named none, so adaptive thinking cannot
  use the whole budget and truncate the reply (`finish_reason: length`). The hold
  reserves the floor, not the 1024 default. A named budget below the floor is raised
  to it; a larger one is kept. If `max_tokens_per_request` is below the floor the hop
  is skipped with "needs at least 4096 output tokens", so set that cap to 4096 or more.
  At the `config/route_policy.claude.json` rates the output part of that hold is about
  $0.04 on Sonnet and $0.08 on Opus per request; the ledger then records the measured
  cost from the reply's usage.
- **Stamps.** `model`, `provider` (`anthropic`), `tokens_in`, `tokens_out` and
  `est_cost_usd` come from the mapped usage and the policy price. `tokens_in` includes
  cache-write and cache-read input tokens at the plain input rate, so the estimate
  never under-reports a cached call.
- **Catalog.** `anthropic` lists the three models in `chat_models` for display. It
  stays `openai_compatible: false` and `spendable: false`, and is in no default pool.
  A key for it is still added through the existing precheck, not a chat probe.

## Egress pacing, caller in-flight cap, sticky auth_fail (OV-LOAD-20, Refs #201)

`OPENVAULT_EGRESS_PACE=1` turns on the first two. Any other value (unset
included) leaves the walk as it was. Turn it on after the OV-LOAD-20 proof
(`OpenMW/tests/test_load_concurrent_clients.py`) and one founder soak on the box.

### `pace` block (per upstream key)

```json
"pace": {
  "queue_deadline_ms": 2000,
  "default": {"max_in_flight": 2, "source": "..."},
  "providers": {"groq": {"requests": 30, "window_ms": 60000, "source": "<console URL>"}},
  "keys": {"<vault key id>": {"max_in_flight": 1, "source": "..."}}
}
```

- Order: `default`, then `providers.<name>`, then `keys.<vault key id>`. Each field
  a later layer sets wins. An operator file merges `providers` and `keys` by id.
- `max_in_flight` caps concurrent sends on one vault key. `requests` per
  `window_ms` paces sends over a trailing window. The two window fields go together.
- Every entry that sets a number has a `source`: the provider console or docs page,
  or the decision that set a gateway default. A number with no source is refused at
  load, like a paid model with no price. The shipped file sets only a gateway default
  of 2 in flight per key; no provider rate is shipped.
- A full, paced, or 429-held key is skipped, not waited on. A walk that served
  nothing because keys were busy waits for a slot up to `queue_deadline_ms`, then
  returns 429 `openvault_all_hops_busy` with `Retry-After`.
- An upstream 429 with `Retry-After` (seconds or a date) or `X-RateLimit-Reset`
  holds that key for the hint, capped at 1 h. The existing park still applies.
- The slot is freed when the hop ends, on any error or `CancelledError`, at stream
  end, on a client disconnect, and when an unread stream is collected.

### Caller in-flight cap

`TierLimits.max_in_flight`: free 2, pro 4, service 4, local none. A caller at the cap
gets 429 `rate_limited` with `limited_by: "in_flight"` and `Retry-After: 1`, before
any token budget is reserved. Other callers are not touched.

Ops, no code: give each client its own `ov_` key and set
`OPENVAULT_REQUIRE_API_KEY=1`. Without that, every keyless loopback client shares one
uncapped `local` bucket.

### A chat refusal stays out

A chat-path 401/403 (or deactivated account) sets `precheck_status=auth_fail` and
marks the key unusable in the `chat_probe` table. The 60 s models-list precheck, and
OpenRouter's `/api/v1/key`, cannot set it back to `ok`; the key keeps `auth_fail`
with the error "chat refused; only a chat probe 2xx clears it". A chat probe 2xx
clears it. Quarantined keys are chat-probed on a 15 min, 1 h, then 6 h ladder (the
ladder is process memory; a restart starts it at 15 min from the stored
`checked_at`). Low-cap providers keep their 6 h floor. No `keys` column was added.
