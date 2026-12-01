/**
 * The vault: keys, provider catalog, and environment harvesting.
 *
 * Design bias, stated up front because it drives what lives here: the user
 * should type as little as possible. A pasted key carries enough information
 * to identify its provider (see lib/vault/inferProvider), and the catalog
 * carries the rest — base URL, a sensible role, docs. So the UI derives every
 * field of `CreateKeyInput` from one paste; this module stays a thin, honest
 * mapping of the backend routes rather than hiding that inference.
 */

import { looksLikeSitePasswordKey } from "@/lib/vault/inferProvider";
import {
  apiDelete,
  apiFetch,
  apiGet,
  apiPatch,
  apiPost,
  ApiError,
  isApiError,
  LONG_TIMEOUT_MS,
} from "./client";

const SITE_HOP_REFUSE =
  "site passwords go to POST /api/secrets/passwords, not /api/keys";

function refuseSiteHop(method: string, url: string): never {
  throw new ApiError({
    kind: "http",
    status: 400,
    method,
    url,
    message: SITE_HOP_REFUSE,
  });
}

export type KeyRole = "primary" | "backup" | "cheap" | "free";
export const KEY_ROLES: readonly KeyRole[] = ["primary", "backup", "cheap", "free"];
export type KeyCustody = "pooled" | "tenant";

/** How each role reads in the UI. The ids stay the wire values. */
export const KEY_ROLE_INFO: Readonly<Record<KeyRole, { name: string; blurb: string }>> = {
  primary: { name: "Primary", blurb: "Used first" },
  backup: { name: "Backup", blurb: "Used when the primary key fails" },
  cheap: { name: "Low cost", blurb: "Used for big, low-cost jobs" },
  free: { name: "Free", blurb: "Free keys, used last" },
};

export type KeyLifecycle = "active" | "revoked" | "rotated" | "compromised";

/**
 * Provider ids POST /api/keys accepts. Mirrors the `ProviderKind` literal in
 * OpenMW/openmw/openvault/vault/store.py. The catalog also lists entries the
 * store cannot hold yet (sambanova, local_qwen); offering those only earns a
 * 422, so the add dialog filters to this list.
 */
export const ACCEPTED_PROVIDERS: ReadonlySet<string> = new Set([
  "openai",
  "anthropic",
  "openrouter",
  "groq",
  "google",
  "mistral",
  "nvidia",
  "deepseek",
  "together",
  "fireworks",
  "cerebras",
  "huggingface",
  "ollama",
  "cortex",
  "litellm",
  "github_models",
  "siliconflow",
  "deepgram",
  "sea_lion",
  "custom",
]);

/** Display names for provider ids, for places that do not have the catalog. */
const PROVIDER_NAMES: Readonly<Record<string, string>> = {
  openai: "OpenAI",
  anthropic: "Anthropic",
  openrouter: "OpenRouter",
  groq: "Groq",
  google: "Google AI Studio",
  mistral: "Mistral",
  nvidia: "NVIDIA NIM",
  deepseek: "DeepSeek",
  together: "Together AI",
  fireworks: "Fireworks",
  cerebras: "Cerebras",
  huggingface: "Hugging Face",
  ollama: "Ollama",
  cortex: "Netie Cortex",
  litellm: "LiteLLM",
  github_models: "GitHub Models",
  siliconflow: "SiliconFlow",
  deepgram: "Deepgram",
  sea_lion: "SEA-LION",
  sambanova: "SambaNova Cloud",
  custom: "Custom",
};

/** A name a person recognises, never a raw id like `github_models`. */
export function providerDisplayName(
  id: string,
  catalog?: ReadonlyMap<string, string>,
): string {
  const fromCatalog = catalog?.get(id);
  if (fromCatalog) return fromCatalog;
  const known = PROVIDER_NAMES[id];
  if (known) return known;
  const words = id.replace(/[_-]+/g, " ").trim();
  return words ? words.charAt(0).toUpperCase() + words.slice(1) : "Unknown provider";
}

/** Set by the vault's precheck loop, which really does call the provider. */
export type PrecheckStatus =
  | "ok"
  | "auth_fail"
  | "rate_limit"
  | "timeout"
  | "error"
  | "unknown";

export interface KeyRow {
  id: string;
  label: string;
  provider: string;
  role: string;
  priority: number;
  enabled: boolean;
  lifecycle: KeyLifecycle;
  replaced_by?: string | null;
  precheck_status: PrecheckStatus;
  masked_secret?: string;
  base_url?: string | null;
  last_latency_ms?: number | null;
  last_error?: string | null;
  last_precheck_at?: number | null;
  last_checked_at?: string | null;
  created_at?: number | null;
  updated_at?: number | null;
  account_id?: string | null;
  custody?: KeyCustody;
}

/* -- Error text a person can act on ------------------------------------ */

/**
 * Shown when a route needs `X-OpenVault-Admin` and none was attached. Before
 * this browser signs in, the loopback attach covers only status, unseal and
 * the key list; every other vault action needs the one-time sign-in.
 */
export const ADMIN_TOKEN_NEEDED =
  "This browser is not signed in yet. Sign in with the box on this page, then try again.";

/** The backend refused because this browser is not signed in (or this tab has no admin token). */
export function needsAdminToken(err: unknown): boolean {
  return isApiError(err) && err.status === 401;
}

/** The request was cancelled by the page (unmount or a newer request). */
export function wasAborted(err: unknown): boolean {
  return isApiError(err) && err.kind === "aborted";
}

function rejectedField(err: unknown, field: string): boolean {
  if (!isApiError(err) || err.status !== 422 || !Array.isArray(err.detail)) return false;
  return err.detail.some((item: unknown) => {
    if (!item || typeof item !== "object") return false;
    const loc = (item as { loc?: unknown }).loc;
    return Array.isArray(loc) && loc.includes(field);
  });
}

/**
 * Turn any vault failure into one sentence that says what went wrong and
 * what to do. `fallback` is a full sentence for the unknown case, for
 * example "Could not save the key.".
 */
export function vaultErrorText(err: unknown, fallback: string): string {
  if (!isApiError(err)) return fallback;
  const raw = (err.message || "").trim();
  if (err.kind === "network") {
    return "Could not reach OpenVault. Check that it is running, then try again.";
  }
  if (err.kind === "timeout") {
    return "OpenVault took too long to answer. Try again in a moment.";
  }
  if (err.kind === "aborted") return fallback;
  switch (err.status) {
    case 401:
      return ADMIN_TOKEN_NEEDED;
    case 403:
      if (/sealed/i.test(raw)) {
        return "The vault is locked. Unlock it at the top of this page, then try again.";
      }
      if (/loopback/i.test(raw)) {
        return "This only works on the computer that runs OpenVault.";
      }
      return `${fallback} OpenVault did not allow it from here.`;
    case 404:
      return "That item no longer exists. Reload the page to see the current list.";
    case 428:
      return "OpenVault needs a fresh request to show this. Reload the page and try again.";
    case 429:
      return "Too many tries in a short time. Wait a minute, then try again.";
    default:
      break;
  }
  if (rejectedField(err, "provider")) {
    return "OpenVault cannot save keys for this provider yet. Pick another provider.";
  }
  if (err.status === 400 && /site password/i.test(raw)) {
    return "This looks like a website password. Save it under Passwords and cards instead.";
  }
  if (err.status >= 500) {
    return `${fallback} OpenVault hit a problem on its side. Try again, and restart OpenVault if it keeps happening.`;
  }
  if (raw && raw.length <= 160) {
    const sentence = raw.charAt(0).toUpperCase() + raw.slice(1);
    return `${fallback} OpenVault said: ${sentence.replace(/\.?$/, ".")}`;
  }
  return fallback;
}

export interface ProviderSpec {
  id: string;
  name: string;
  base_url: string;
  default_role: KeyRole;
  tier: string;
  register_url: string;
  docs_url: string;
  health_path: string;
  openai_compatible: boolean;
  free_notes: string;
  needed_by: string[];
  status_page: string;
  placeholder_secret: string;
  chat_models?: string[];
  spendable?: boolean;
}

/** Masked by construction — `scan_environment` never returns raw values. */
export interface EnvCandidate {
  env_key: string;
  provider: string;
  known: boolean;
  masked: string;
  store?: "keys" | "secrets";
}

export async function listKeys(signal?: AbortSignal): Promise<KeyRow[]> {
  const data = await apiGet<{ keys?: KeyRow[] }>("/api/keys", { signal });
  return (data.keys ?? []).filter(
    (key) => !looksLikeSitePasswordKey(key.label, key.provider, key.base_url || ""),
  );
}

export interface KeyHealthSample {
  t: number;
  status: string;
  latency_ms?: number | null;
}

export interface KeyHealth {
  key_id: string;
  window: string;
  samples: KeyHealthSample[];
  uptime_pct: number | null;
  p50_latency_ms: number | null;
  p95_latency_ms: number | null;
  current_status: string | null;
  last_change_at: number | null;
  rate_limit_count?: number;
}

export function fetchKeyHealth(
  keyId: string,
  window = "24h",
  signal?: AbortSignal,
): Promise<KeyHealth> {
  return apiGet<KeyHealth>(`/api/keys/${encodeURIComponent(keyId)}/health`, {
    signal,
    query: { window },
  });
}

export interface CreateKeyInput {
  label: string;
  provider: string;
  secret: string;
  role: KeyRole;
  base_url?: string;
  priority?: number;
  custody?: KeyCustody;
}

export function createKey(input: CreateKeyInput): Promise<KeyRow> {
  if (looksLikeSitePasswordKey(input.label, input.provider, input.base_url || "")) {
    refuseSiteHop("POST", "/api/keys");
  }
  return apiPost<KeyRow>("/api/keys", input);
}

export function updateKey(id: string, patch: Partial<CreateKeyInput> & { enabled?: boolean }) {
  if (
    typeof patch.label === "string" &&
    looksLikeSitePasswordKey(
      patch.label,
      patch.provider ?? "custom",
      patch.base_url ?? "",
    )
  ) {
    refuseSiteHop("PATCH", `/api/keys/${encodeURIComponent(id)}`);
  }
  return apiPatch<KeyRow>(`/api/keys/${encodeURIComponent(id)}`, patch);
}

export function deleteKey(id: string): Promise<unknown> {
  return apiDelete(`/api/keys/${encodeURIComponent(id)}`);
}

/**
 * Mark a key revoked. The route's `KeyRevoke` body is a required parameter,
 * so a bare POST is a 422 even with the admin token; always send the reason.
 */
export function revokeKey(id: string, reason = "operator_revoke"): Promise<KeyRow> {
  return apiPost<KeyRow>(`/api/keys/${encodeURIComponent(id)}/revoke`, { reason });
}

/** Store a new secret for this key. Returns the new row; the old one is kept as rotated. */
export function rotateKey(id: string, newSecret: string, labelSuffix = "new"): Promise<KeyRow> {
  return apiPost<KeyRow>(`/api/keys/${encodeURIComponent(id)}/rotate`, {
    new_secret: newSecret,
    label_suffix: labelSuffix,
  });
}

/** Probes the provider for real, so it is slow and must never block a render. */
export function precheckKey(id: string): Promise<{
  status: PrecheckStatus;
  detail?: string;
  error?: string | null;
}> {
  return apiPost(`/api/keys/${encodeURIComponent(id)}/precheck`, undefined, {
    timeoutMs: LONG_TIMEOUT_MS,
  });
}

export function precheckAll(): Promise<unknown> {
  return apiPost("/api/keys/precheck-all", undefined, { timeoutMs: LONG_TIMEOUT_MS });
}

export interface SitePasswordCandidates {
  dry_run: true;
  candidates: { key_ref: string; label: string }[];
  inactive: { key_ref: string; label: string }[];
  count: number;
}

export interface SitePasswordMigrateResult {
  ok?: boolean;
  migrated?: number;
  remaining_site_keys?: number;
  /** Revoked / rotated / compromised hops left in place, not migrated. */
  skipped_inactive?: number;
  conflicts?: number;
}

/** What a site-password move would touch. Reads labels only; never decrypts. */
export function listSitePasswordHops(signal?: AbortSignal): Promise<SitePasswordCandidates> {
  return apiPost("/api/vault/migrate-site-passwords", { dry_run: true }, { signal });
}

/**
 * Move SITE_/password hops into secrets. Only from an explicit click with a
 * confirm: the backend refuses without the confirm header. Never on page load.
 */
export function migrateSitePasswords(): Promise<SitePasswordMigrateResult> {
  return apiPost(
    "/api/vault/migrate-site-passwords",
    { dry_run: false },
    { headers: { "X-OpenVault-Confirm": "migrate" } },
  );
}

/**
 * Fetch one decrypted secret.
 *
 * The backend requires loopback AND this header — a bare GET is refused with
 * 428. That is deliberate: without the header a page the user merely has open
 * could read every credential. Only call this from an explicit user gesture,
 * never on mount, and never store the result.
 */
export function revealSecret(id: string): Promise<{ id: string; secret: string }> {
  return apiFetch<{ id: string; secret: string }>(`/api/keys/${encodeURIComponent(id)}/secret`, {
    headers: { "X-OpenVault-Reveal": "intentional" },
  });
}

/* ── Provider catalog ─────────────────────────────────────────────────── */

export async function listProviders(signal?: AbortSignal): Promise<ProviderSpec[]> {
  const data = await apiGet<{ providers?: ProviderSpec[] }>("/api/providers/catalog", {
    signal,
  });
  return data.providers ?? [];
}

export async function listFreeProviders(signal?: AbortSignal): Promise<ProviderSpec[]> {
  const data = await apiGet<{ providers?: ProviderSpec[] }>("/api/providers/free", {
    signal,
  });
  return data.providers ?? [];
}

/** What the vault still lacks — drives the "you're missing X" prompt. */
export function coverage(signal?: AbortSignal): Promise<Record<string, unknown>> {
  return apiGet("/api/providers/coverage", { signal });
}

/* ── Environment harvesting ───────────────────────────────────────────── */

export async function scanEnv(signal?: AbortSignal): Promise<EnvCandidate[]> {
  const data = await apiGet<{ candidates?: EnvCandidate[] }>(
    "/api/vault/env-scan",
    { signal },
  );
  return data.candidates ?? [];
}

export interface IngestEnvResult {
  ok?: boolean;
  dry_run?: boolean;
  scanned?: number;
  imported?: number;
  passwords_imported?: number;
  results?: Array<{
    env_key?: string;
    provider?: string;
    action?: string;
    ok?: boolean;
    masked?: string;
    store?: string;
    error?: string;
  }>;
}

/**
 * Import environment secrets. Defaults to a dry run server-side, so the
 * caller must opt in to writing — pass `false` only from a click.
 */
export function ingestEnv(
  dryRun = true,
  opts?: { envText?: string; includeUnknown?: boolean },
): Promise<IngestEnvResult> {
  return apiPost(
    "/api/vault/ingest-env",
    {
      dry_run: dryRun,
      include_unknown: opts?.includeUnknown ?? false,
      env_text: opts?.envText ?? "",
    },
    { timeoutMs: LONG_TIMEOUT_MS },
  );
}

/**
 * Add local placeholder slots. The route's `SeedBody` is a required body
 * parameter, so send an empty object and let the server apply its defaults.
 */
export function seedEssentials(): Promise<unknown> {
  return apiPost("/api/vault/seed-essentials", {}, { timeoutMs: LONG_TIMEOUT_MS });
}

/** Coverage gaps vs free/local catalog — drives the "add a free fallback" banner. */
export interface CoverageReport {
  vault_providers?: string[];
  free_or_local_catalog?: ProviderSpec[];
  missing_by_consumer?: Record<string, Array<{ id: string; name: string; register_url: string; tier: string }>>;
}

export function fetchCoverage(signal?: AbortSignal): Promise<CoverageReport> {
  return apiGet<CoverageReport>("/api/providers/coverage", { signal });
}

/**
 * OpenFree limiter state. `remaining_tokens` is the per-minute bucket, not an
 * allowance, so do not present it as "tokens left".
 */
export interface OpenFreeBudget {
  tier?: string;
  remaining?: number;
  remaining_tokens?: number;
  tokens_per_min?: number;
  requests_per_min?: number;
  [key: string]: unknown;
}

export function fetchOpenFreeBudget(signal?: AbortSignal): Promise<OpenFreeBudget> {
  return apiGet<OpenFreeBudget>("/api/openfree/ratelimit", {
    signal,
    query: { identity: "local", tier: "free" },
  });
}

/** Prepaid mixed-hop credit. Not hosting SKUs. Simulate checkout only. */
export interface RoutePack {
  id: string;
  price_usd: number;
  api_credit_usd: number;
  title: string;
  detail: string;
}

export function listRoutePacks(signal?: AbortSignal): Promise<RoutePack[]> {
  return apiGet<{ packs?: RoutePack[] }>("/api/keys/packs", { signal }).then(
    (data) => data.packs ?? [],
  );
}
