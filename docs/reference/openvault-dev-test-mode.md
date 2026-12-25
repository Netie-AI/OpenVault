# OpenVault dev test mode

Tests go through OpenVault every time. Dev mode runs the production `create_app`
(HTTP guard, issued-key auth, spend caps, limiter, proxy walk, usage ledger).
Only the seal and the keys differ.

## Start

```bash
cd OpenMW
export OPENVAULT_DEV_MODE=1
export OPENVAULT_HOME=/tmp/ov-dev-home      # throwaway; never a real vault
uv run openmw console --host 127.0.0.1 --no-open-browser
```

A first start writes `OPENVAULT_DEV_THROWAWAY` and a fresh plain-wrapped dev
root key into the dev home. The process serves at once. Nobody has to unseal it.
The admin token is `<dev home>/admin_token` (0600). On loopback,
`budget_lease.dev_admin_headers(home)` reads it, the same way the `:3010`
console reads it under #125.

## Refusals

Dev mode is `OPENVAULT_DEV_MODE=1`, the digit `1` only. Start exits 2 when any
of these holds:

| Marker | Why |
|---|---|
| bind host is not loopback | dev mode is never reachable off the machine |
| `OPENVAULT_REQUIRE_API_KEY` on | the posture for an exposed gateway |
| `OPENVAULT_ALLOW_PUBLIC_BIND` set (any value) | the public-bind escape hatch |
| `OPENVAULT_HOME` unset | the home would be the real `~/.openvault` |
| `OPENVAULT_HOME` = `/var/lib/openvault` | the deploy image vault volume |
| home directory named `.openvault` | `E:\OpenVault\.openvault` and `~/.openvault` |
| `OPENVAULT_ADMIN_TOKEN_PATH` outside the dev home | the real admin token |
| a `master.key` with no dev marker | a real vault. Dev mode checks that the file exists and never reads it |
| the dev `master.key` rewrapped under a passphrase | dev mode never waits for a human |

When `OPENVAULT_DEV_MODE` is unset, nothing above runs. A vault keeps its seal.
A passphrase vault starts sealed.

## Fast lookups

`OPENVAULT_LOOKUP_CACHE=1` keeps token verify, `last_used_at` and the route
policy in memory. Dev mode turns it on. In production it is off unless set.

- Token cache entries are keyed on the SHA-256 digest. Unknown and revoked
  tokens are never cached.
- `set_tier` and `revoke` replace `keys.db.apikeys-gen`. Every process drops its
  cache on the next request, so a revoke or a CLI tier change applies at once.
- The policy reloads when `OPENVAULT_ROUTE_POLICY` or a policy file's stat
  changes.
- `OPENVAULT_LOOKUP_CACHE_TTL_S` (default 30) bounds staleness if the
  generation file cannot be written.
- `last_used_at` is written at most once a minute per key.

## Local model route

```bash
uv run openmw cli-shim --backend claude-code --port 8091   # or cursor, grok
export OPENVAULT_LOCAL_BASE_URL=http://127.0.0.1:8091/v1
export OPENVAULT_LOCAL_MODEL=claude-code
```

The shim serves the CLI as an OpenAI-compat endpoint on loopback, behind the
existing LOCAL-1 hop. It removes every `ANTHROPIC_*` variable from the CLI's
environment, so Claude Code runs on its signed-in plan, not an API key.
`OPENVAULT_CLI_SHIM_ARGV` (a JSON list) overrides a backend's argv. In dev mode
the proxy refuses any hop to `anthropic` or an `*.anthropic.com` host.

## Per-test budget

```python
from openmw.openvault.budget_lease import Budget, BudgetLease, dev_admin_headers

lease = BudgetLease.open(client, Budget(max_calls=5, max_usd=0.0),
                         admin=dev_admin_headers(home))
lease.chat({"model": "auto", "messages": [...]})
lease.close()   # reads this key's ledger rows, revokes the key, fails if over
```

- Each lease is its own issued `ov_` key, so parallel tests never share a
  limiter bucket, a ledger scope or a counter.
- The call over `max_calls` is refused before it is sent.
- A `cost_unknown` stamp fails at once.
- `BudgetExceededError` is an `AssertionError`, so the test is reported failed.

## Overhead

Measure with
`uv run python scripts/ov_overhead_bench.py --dir /dev/shm --calls 300`.
`tests/test_ov_dev_overhead.py` fails when the cached p50 goes over 25 ms or
the cached p95 goes over 60 ms on tmpfs.
