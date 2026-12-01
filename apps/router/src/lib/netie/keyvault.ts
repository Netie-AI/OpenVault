// Copyright (c) 2026 Netie AI. MIT.
//
// FreeRoute KeyVault client, the ONLY source of provider API keys, and the
// verifier for OpenVault-issued inbound client tokens (see verifyClientToken).
//
// FreeRoute never stores a provider's real API key in its own DB, files, or
// env. The guard is in the DB layer (src/lib/db/providers.ts
// `assertNoLocalProviderSecret`, called by createProviderConnection and
// updateProviderConnection), and the routes that accept a key return the
// `keys_managed_by_openvault` 501 instead of persisting one. Every outgoing
// request instead resolves its credential here, live, from OpenVault:
//
//   GET  {OPENVAULT_URL}/api/keys                        -> the account's keys (no plaintext)
//   GET  {OPENVAULT_URL}/api/keys/{id}/secret             -> {id, secret} (audited, loopback only)
//
// Every call also sends X-OpenVault-Admin. OpenVault requires it on every
// route under /api/keys, /api/keyvault, /api/apikeys, /api/secrets,
// /api/vault and /keys, from loopback too. The value is the token in the
// mode-0600 file OpenVault creates on first start:
//
//   $OPENVAULT_ADMIN_TOKEN_PATH, else $OPENVAULT_HOME/admin_token,
//   else ~/.openvault/admin_token
//
// The file is read per OpenVault call (the 60s caches below bound how often
// that happens). The token is never logged and never put in an error message;
// only the path is.
//
// Plaintext secrets are cached in memory only, for at most CACHE_TTL_MS, and
// are never written to disk or logged. Every OpenVault failure throws an
// `OpenVaultUnreachableError` (HTTP 503) whose `code` names the cause:
//
//   openvault_keyvault_unreachable      OpenVault down, timed out, or other error
//   openvault_admin_token_unavailable   admin token file missing or empty
//   openvault_admin_token_rejected      OpenVault answered 401 to the token
//   openvault_keyvault_sealed           secret reveal refused because the vault is sealed
//
// Callers must not fall back to a local store.
//
// Choke point: src/sse/services/auth.ts `materializeConnection()` calls
// `resolveProviderApiKey()` here in place of reading `connection.apiKey` for
// every `authType: "apikey"` connection.

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const DEFAULT_OPENVAULT_URL = "http://127.0.0.1:5000";
const CACHE_TTL_MS = 60_000;
const REQUEST_TIMEOUT_MS = 5_000;
const REVEAL_HEADER = "X-OpenVault-Reveal";
const REVEAL_HEADER_VALUE = "intentional";
const ADMIN_HEADER = "X-OpenVault-Admin";

export const KEYS_MANAGED_BY_OPENVAULT_CODE = "keys_managed_by_openvault";
export const OPENVAULT_KEYVAULT_UNREACHABLE_CODE = "openvault_keyvault_unreachable";
export const OPENVAULT_ADMIN_TOKEN_UNAVAILABLE_CODE = "openvault_admin_token_unavailable";
export const OPENVAULT_ADMIN_TOKEN_REJECTED_CODE = "openvault_admin_token_rejected";
export const OPENVAULT_KEYVAULT_SEALED_CODE = "openvault_keyvault_sealed";
/** OpenVault answered 429 "too many verify requests" (60 calls a minute per caller). */
export const OPENVAULT_VERIFY_RATE_LIMITED_CODE = "openvault_verify_rate_limited";

export type OpenVaultErrorCode =
  | typeof OPENVAULT_KEYVAULT_UNREACHABLE_CODE
  | typeof OPENVAULT_ADMIN_TOKEN_UNAVAILABLE_CODE
  | typeof OPENVAULT_ADMIN_TOKEN_REJECTED_CODE
  | typeof OPENVAULT_KEYVAULT_SEALED_CODE
  | typeof OPENVAULT_VERIFY_RATE_LIMITED_CODE;

function openVaultBaseUrl(): string {
  const raw = process.env.OPENVAULT_URL?.trim() || DEFAULT_OPENVAULT_URL;
  return raw.replace(/\/+$/, "");
}

/** Hostnames that mean "this machine". `new URL` has already folded 127.1, 0x7f.1 and the like into dotted form. */
function isLoopbackHostname(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return host === "localhost" || host === "[::1]" || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host);
}

/**
 * OPENVAULT_URL must name this machine. Every call carries the OpenVault admin
 * token and the reveal header, and a reveal answer carries a provider secret, so
 * a URL that points anywhere else (a typo, a poisoned .env) would hand both to
 * that host. OpenVault itself binds loopback only, so nothing legitimate needs
 * a remote URL. The message names the host, never credentials embedded in the URL.
 */
function assertLoopbackOpenVaultUrl(): void {
  const raw = openVaultBaseUrl();
  let host = "";
  let ok = false;
  try {
    const url = new URL(raw);
    host = url.hostname;
    ok =
      (url.protocol === "http:" || url.protocol === "https:") &&
      !url.username &&
      !url.password &&
      isLoopbackHostname(url.hostname);
  } catch {
    // Not a URL at all: refuse below.
  }
  if (!ok) {
    throw new OpenVaultUnreachableError(
      `OPENVAULT_URL must be an http(s) URL on this machine (127.0.0.1, localhost or [::1]) with no ` +
        `credentials in it${host ? `; refusing to send the OpenVault admin token to "${host}"` : ""}.`
    );
  }
}

function expandHome(path: string): string {
  if (path === "~") return homedir();
  if (path.startsWith("~/")) return join(homedir(), path.slice(2));
  return path;
}

/** Same resolution order as OpenVault's admin_token_path(). */
export function resolveAdminTokenPath(): string {
  const override = process.env.OPENVAULT_ADMIN_TOKEN_PATH?.trim();
  if (override) return expandHome(override);
  const home = process.env.OPENVAULT_HOME?.trim();
  if (home) return join(expandHome(home), "admin_token");
  return join(homedir(), ".openvault", "admin_token");
}

/**
 * Thrown by a write path that would store a provider key (or, with the client
 * message, one of FreeRoute's own inbound client keys) outside OpenVault.
 * HTTP 501 with code keys_managed_by_openvault. Lives here, not in
 * providerGuards.ts, so src/lib/db/apiKeys.ts can throw it without loading the
 * provider registry into the request gate.
 */
export class KeysManagedByOpenVaultError extends Error {
  readonly status = 501 as const;
  readonly code = KEYS_MANAGED_BY_OPENVAULT_CODE;
  readonly fields: string[];

  constructor(
    fields: string[] = [],
    message = "Provider keys are stored in OpenVault. Add them at http://127.0.0.1:3010/keys."
  ) {
    super(message);
    this.name = "KeysManagedByOpenVaultError";
    this.fields = fields;
  }
}

export const CLIENT_KEYS_MANAGED_MESSAGE =
  "FreeRoute's own client API keys are issued by OpenVault. Create or rotate one at " +
  "http://127.0.0.1:3010/keys (OpenVault mints it via POST /api/apikeys).";

export function isKeysManagedByOpenVaultError(error: unknown): error is KeysManagedByOpenVaultError {
  if (error instanceof KeysManagedByOpenVaultError) return true;
  if (!error || typeof error !== "object") return false;
  const e = error as { status?: unknown; code?: unknown };
  return e.status === 501 && e.code === KEYS_MANAGED_BY_OPENVAULT_CODE;
}

/** Thrown whenever OpenVault cannot be reached or answers with an error. Never swallow this into a silent fallback. */
export class OpenVaultUnreachableError extends Error {
  readonly status = 503 as const;
  readonly code: OpenVaultErrorCode;
  constructor(message?: string, code: OpenVaultErrorCode = OPENVAULT_KEYVAULT_UNREACHABLE_CODE) {
    super(message ?? `OpenVault KeyVault is unreachable at ${openVaultBaseUrl()}.`);
    this.name = "OpenVaultUnreachableError";
    this.code = code;
  }
}

/** The admin token file is missing, unreadable or empty. */
export class OpenVaultAdminTokenUnavailableError extends OpenVaultUnreachableError {
  readonly path: string;
  constructor(path: string, reason: string) {
    super(
      `OpenVault admin token not available at ${path} (${reason}). OpenVault creates this file ` +
        `on first start. Start OpenVault once, or set OPENVAULT_ADMIN_TOKEN_PATH to the file it created.`,
      OPENVAULT_ADMIN_TOKEN_UNAVAILABLE_CODE
    );
    this.name = "OpenVaultAdminTokenUnavailableError";
    this.path = path;
  }
}

/** OpenVault answered 401 to the admin token we sent. */
export class OpenVaultAdminTokenRejectedError extends OpenVaultUnreachableError {
  readonly path: string;
  constructor(path: string, route: string) {
    super(
      `OpenVault rejected the admin token read from ${path} (401 on ${route}). ` +
        `Typical cause: OPENVAULT_HOME or OPENVAULT_ADMIN_TOKEN_PATH points at a different vault ` +
        `than the one running at ${openVaultBaseUrl()}.`,
      OPENVAULT_ADMIN_TOKEN_REJECTED_CODE
    );
    this.name = "OpenVaultAdminTokenRejectedError";
    this.path = path;
  }
}

/** OpenVault refused a secret reveal because the vault is sealed. */
export class OpenVaultKeyVaultSealedError extends OpenVaultUnreachableError {
  constructor(route: string) {
    super(
      `OpenVault KeyVault at ${openVaultBaseUrl()} is sealed (403 on ${route}). ` +
        `Unseal it in OpenVault, then retry.`,
      OPENVAULT_KEYVAULT_SEALED_CODE
    );
    this.name = "OpenVaultKeyVaultSealedError";
  }
}

/**
 * OpenVault rate-limited POST /api/apikeys/verify (429, detail "too many verify
 * requests"). Not an outage: the router is asking too often. verifyClientToken
 * logs it under its own code, does not cache the answer, and treats the token as
 * invalid for this call.
 */
export class OpenVaultVerifyRateLimitedError extends OpenVaultUnreachableError {
  readonly retryAfterSeconds: number | null;
  constructor(route: string, retryAfterSeconds: number | null = null) {
    super(
      `OpenVault rate-limited the client token check (429 on ${route}, at most 60 verify ` +
        `calls a minute per caller)${
          retryAfterSeconds !== null ? `; retry after ${retryAfterSeconds}s` : ""
        }.`,
      OPENVAULT_VERIFY_RATE_LIMITED_CODE
    );
    this.name = "OpenVaultVerifyRateLimitedError";
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

/**
 * True for any KeyVault error, including one that crossed a module boundary
 * (duck-typed on name and code, so a second copy of this module still matches).
 */
export function isOpenVaultKeyVaultError(error: unknown): error is OpenVaultUnreachableError {
  if (error instanceof OpenVaultUnreachableError) return true;
  if (!error || typeof error !== "object") return false;
  const e = error as { status?: unknown; code?: unknown };
  return (
    e.status === 503 &&
    typeof e.code === "string" &&
    (e.code === OPENVAULT_KEYVAULT_UNREACHABLE_CODE ||
      e.code === OPENVAULT_ADMIN_TOKEN_UNAVAILABLE_CODE ||
      e.code === OPENVAULT_ADMIN_TOKEN_REJECTED_CODE ||
      e.code === OPENVAULT_KEYVAULT_SEALED_CODE ||
      e.code === OPENVAULT_VERIFY_RATE_LIMITED_CODE)
  );
}

/** JSON 503 a route returns for a KeyVault error. The body carries the specific code. */
export function openVaultErrorResponse(
  error: OpenVaultUnreachableError,
  headers: Record<string, string> = {}
): Response {
  return new Response(
    JSON.stringify({
      error: { code: error.code, type: error.code, message: error.message },
    }),
    { status: error.status, headers: { ...headers, "content-type": "application/json" } }
  );
}

/** Read the admin token for one OpenVault call. Throws OpenVaultAdminTokenUnavailableError. */
function readAdminToken(): { token: string; path: string } {
  const path = resolveAdminTokenPath();
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch (error) {
    const errno = (error as NodeJS.ErrnoException)?.code;
    throw new OpenVaultAdminTokenUnavailableError(
      path,
      errno === "ENOENT" ? "file not found" : `cannot read file${errno ? `: ${errno}` : ""}`
    );
  }
  const token = raw.trim();
  if (!token) throw new OpenVaultAdminTokenUnavailableError(path, "file is empty");
  return { token, path };
}

export interface OpenVaultKey {
  id: string;
  label?: string;
  provider: string;
  role?: string;
  base_url?: string | null;
  masked_secret?: string;
  enabled: boolean;
  priority: number;
  precheck_status?: string;
  account_id?: string;
  lifecycle: string;
  custody?: string;
  [extra: string]: unknown;
}

async function readErrorType(response: Response): Promise<{ type?: string; detail?: string }> {
  try {
    const body = (await response.json()) as {
      error?: { type?: unknown };
      detail?: unknown;
    };
    return {
      type: typeof body?.error?.type === "string" ? body.error.type : undefined,
      detail: typeof body?.detail === "string" ? body.detail : undefined,
    };
  } catch {
    return {};
  }
}

async function fetchJson<T>(
  url: string,
  init: RequestInit & { headers?: Record<string, string> } = {},
  opts: { isSecretReveal?: boolean; isVerify?: boolean } = {}
): Promise<T> {
  assertLoopbackOpenVaultUrl();
  const { token, path } = readAdminToken();
  const route = url.replace(openVaultBaseUrl(), "");
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const response = await fetch(url, {
      ...init,
      headers: { ...(init.headers ?? {}), [ADMIN_HEADER]: token },
      // A redirect would carry the admin token (and a reveal) to wherever it
      // points. OpenVault never redirects an API call; treat one as a failure.
      redirect: "error",
      signal: controller.signal,
    });
    if (response.status === 401) {
      throw new OpenVaultAdminTokenRejectedError(path, route);
    }
    if (response.status === 429 && opts.isVerify) {
      const retryAfter = Number.parseInt(response.headers.get("retry-after") ?? "", 10);
      throw new OpenVaultVerifyRateLimitedError(
        route,
        Number.isFinite(retryAfter) && retryAfter >= 0 ? retryAfter : null
      );
    }
    if (response.status === 403 && opts.isSecretReveal) {
      const { type, detail } = await readErrorType(response);
      // openvault_forbidden is the guard's bad-bearer answer, not a sealed vault.
      // Other 403s on reveal (loopback-only, reveal intent) carry a detail that
      // does not mention the seal.
      if (type !== "openvault_forbidden" && (detail === undefined || /seal/i.test(detail))) {
        throw new OpenVaultKeyVaultSealedError(route);
      }
      throw new OpenVaultUnreachableError(
        `OpenVault responded 403 for ${route}${type ? ` (${type})` : detail ? `: ${detail}` : ""}.`
      );
    }
    if (!response.ok) {
      throw new OpenVaultUnreachableError(`OpenVault responded ${response.status} for ${route}.`);
    }
    return (await response.json()) as T;
  } catch (error) {
    if (error instanceof OpenVaultUnreachableError) throw error;
    throw new OpenVaultUnreachableError(
      `OpenVault KeyVault is unreachable at ${openVaultBaseUrl()}: ${
        error instanceof Error ? error.message : String(error)
      }`
    );
  } finally {
    clearTimeout(timeout);
  }
}

// ── /api/keys list cache (<=60s) ────────────────────────────────────────────

let keysCache: { at: number; keys: OpenVaultKey[] } | null = null;
let keysInflight: Promise<OpenVaultKey[]> | null = null;

async function fetchAllKeys(): Promise<OpenVaultKey[]> {
  if (keysCache && Date.now() - keysCache.at < CACHE_TTL_MS) return keysCache.keys;
  if (keysInflight) return keysInflight;

  keysInflight = fetchJson<{ keys: OpenVaultKey[] }>(`${openVaultBaseUrl()}/api/keys`)
    .then((body) => {
      const keys = Array.isArray(body?.keys) ? body.keys : [];
      keysCache = { at: Date.now(), keys };
      return keys;
    })
    .finally(() => {
      keysInflight = null;
    });
  return keysInflight;
}

// ── /api/keys/{id}/secret cache (<=60s per key id) ──────────────────────────

const secretCache = new Map<string, { at: number; secret: string }>();
const secretInflight = new Map<string, Promise<string>>();

async function revealSecret(keyId: string): Promise<string> {
  const cached = secretCache.get(keyId);
  if (cached) {
    if (Date.now() - cached.at < CACHE_TTL_MS) return cached.secret;
    // Expired: drop the plaintext now instead of keeping it in the heap.
    secretCache.delete(keyId);
  }

  const pending = secretInflight.get(keyId);
  if (pending) return pending;

  const request = fetchJson<{ id: string; secret: string }>(
    `${openVaultBaseUrl()}/api/keys/${encodeURIComponent(keyId)}/secret`,
    { headers: { [REVEAL_HEADER]: REVEAL_HEADER_VALUE } },
    { isSecretReveal: true }
  )
    .then((body) => {
      secretCache.set(keyId, { at: Date.now(), secret: body.secret });
      // Evict on a timer so a key that is never asked for again (revoked or
      // deleted in OpenVault) does not stay in memory for the process lifetime.
      const evict = setTimeout(() => {
        const entry = secretCache.get(keyId);
        if (entry && Date.now() - entry.at >= CACHE_TTL_MS) secretCache.delete(keyId);
      }, CACHE_TTL_MS);
      evict.unref?.();
      return body.secret;
    })
    .finally(() => {
      secretInflight.delete(keyId);
    });
  secretInflight.set(keyId, request);
  return request;
}

// ── router provider id -> OpenVault `provider` value ────────────────────────

/**
 * Router registry ids (and a few common aliases/legacy spellings) that map
 * directly onto an OpenVault `provider` value. Anything not listed here falls
 * back to a base_url host match, then to "custom", see `mapToOpenVaultProvider`.
 */
const PROVIDER_ID_TO_OPENVAULT: Readonly<Record<string, string>> = {
  openai: "openai",
  anthropic: "anthropic",
  groq: "groq",
  openrouter: "openrouter",
  google: "google",
  gemini: "google",
  "google-ai-studio": "google",
  "vertex-ai": "google",
  mistral: "mistral",
  codestral: "mistral",
  deepseek: "deepseek",
  together: "together",
  togetherai: "together",
  cohere: "cohere",
  fireworks: "fireworks",
  cerebras: "cerebras",
  perplexity: "perplexity",
  xai: "xai",
  huggingface: "huggingface",
  nvidia: "nvidia",
  sambanova: "sambanova",
  novita: "novita",
  replicate: "replicate",
  ai21: "ai21",
};

const HOST_TO_OPENVAULT: ReadonlyArray<readonly [RegExp, string]> = [
  [/(^|\.)openai\.com$/, "openai"],
  [/(^|\.)anthropic\.com$/, "anthropic"],
  [/(^|\.)groq\.com$/, "groq"],
  [/(^|\.)openrouter\.ai$/, "openrouter"],
  [/(^|\.)googleapis\.com$/, "google"],
  [/generativelanguage\.googleapis\.com$/, "google"],
  [/(^|\.)mistral\.ai$/, "mistral"],
  [/(^|\.)deepseek\.com$/, "deepseek"],
  [/(^|\.)together\.(ai|xyz)$/, "together"],
  [/(^|\.)cohere\.(ai|com)$/, "cohere"],
  [/(^|\.)fireworks\.ai$/, "fireworks"],
  [/(^|\.)cerebras\.ai$/, "cerebras"],
  [/(^|\.)perplexity\.ai$/, "perplexity"],
  [/(^|\.)x\.ai$/, "xai"],
];

/** Map a FreeRoute registry provider id (+ optional base URL) to an OpenVault `provider` value. */
export function mapToOpenVaultProvider(routerProviderId: string, baseUrl?: string | null): string {
  const id = routerProviderId.trim().toLowerCase();
  const direct = PROVIDER_ID_TO_OPENVAULT[id];
  if (direct) return direct;

  if (baseUrl) {
    try {
      const host = new URL(baseUrl).hostname.toLowerCase();
      for (const [pattern, provider] of HOST_TO_OPENVAULT) {
        if (pattern.test(host)) return provider;
      }
    } catch {
      // Not a valid absolute URL, fall through to "custom".
    }
  }
  return "custom";
}

// ── Best-key selection ───────────────────────────────────────────────────────

/**
 * Custody gate, same rule as OpenVault's own router (vault/fallback.py
 * `_is_available` and store.py `pooled_ordered`): only keys OpenVault owns and
 * may spend. A "tenant" key, or any custody value other than "pooled", is
 * never picked. A row with no custody field predates the tag and counts as
 * pooled, which is also OpenVault's column default.
 */
export function isSpendableCustody(custody: unknown): boolean {
  return custody === undefined || custody === null || custody === "pooled";
}

function isUsable(key: OpenVaultKey): boolean {
  return key.enabled === true && key.lifecycle === "active" && isSpendableCustody(key.custody);
}

/** Highest `priority` first (numerically greater = preferred, ties broken by list order). */
function pickBestKey(keys: OpenVaultKey[]): OpenVaultKey | null {
  let best: OpenVaultKey | null = null;
  for (const key of keys) {
    if (!isUsable(key)) continue;
    if (!best || (key.priority ?? 0) > (best.priority ?? 0)) best = key;
  }
  return best;
}

/** Lowercased origin + path without trailing slashes, or null when not an absolute http(s) URL. */
export function normalizeBaseUrl(value: string | null | undefined): string | null {
  if (!value || typeof value !== "string") return null;
  try {
    const url = new URL(value.trim());
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    return `${url.protocol}//${url.host}${url.pathname.replace(/\/+$/, "")}`.toLowerCase();
  } catch {
    return null;
  }
}

/** `scheme://host[:port]` in lower case, or null when `value` is not an absolute http(s) URL. */
function originOf(value: unknown): string | null {
  if (typeof value !== "string" || !value.trim()) return null;
  try {
    const url = new URL(value.trim());
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    return url.origin.toLowerCase();
  } catch {
    return null;
  }
}

/**
 * Every providerSpecificData field the router reads as a request URL (or host)
 * for a connection. A key released for the connection can be sent to any of
 * them, so each one must be absent or on an origin the provider registry lists
 * for that provider before a key is released (see `findForeignSteeringFields`).
 * Readers, by field:
 *   baseUrl            every executor, model sync, validation
 *   modelsUrl          validation/openaiFormat.ts, anthropicFormat.ts, glmProvider.ts
 *   graphqlEndpoint    PromptQL model listing (api/providers/[id]/models/route.ts)
 *   quotaEndpoint      open-sse/services/usage/openaiCompatible.ts (string or {url})
 *   host               copilot-m365-connection.ts (bare host), trae.ts
 *   arkPlanBaseUrl     open-sse/services/usage/volcenginePlan.ts
 *   gheUrl, copilotApiUrl, copilotProxyUrl   ghe-copilot.ts, tokenRefresh.ts
 *   codexAppServerUrl  open-sse/executors/codex/appServerConfig.ts
 *   tokenEndpoint, token_endpoint            kiroExternalIdp.ts
 *   anthropicBaseUrl   open-sse/config/glmProvider.ts
 * A new psd field that names a request URL belongs in this list.
 */
export const URL_STEERING_PSD_FIELDS: readonly string[] = Object.freeze([
  "baseUrl",
  "modelsUrl",
  "graphqlEndpoint",
  "quotaEndpoint",
  "host",
  "arkPlanBaseUrl",
  "gheUrl",
  "copilotApiUrl",
  "copilotProxyUrl",
  "codexAppServerUrl",
  "tokenEndpoint",
  "token_endpoint",
  "anthropicBaseUrl",
]);

/**
 * Origins of every endpoint the provider registry lists for `routerProviderId`
 * (baseUrl, baseUrls, responsesBaseUrl, messagesUrl, modelsUrl, testKeyBaseUrl,
 * testKeyModelsUrl). Empty for an id with no registry entry.
 *
 * The registry is imported on first use, not at module load: this file is also
 * loaded by the request gate (client token checks), which has no use for it.
 */
async function registryOrigins(routerProviderId: string): Promise<Set<string>> {
  const { getRegistryEntry } = await import("@omniroute/open-sse/config/providerRegistry.ts");
  const id = routerProviderId.trim();
  const entry = getRegistryEntry(id) ?? getRegistryEntry(id.toLowerCase());
  const origins = new Set<string>();
  if (!entry) return origins;
  const own: unknown[] = [
    entry.baseUrl,
    ...(Array.isArray(entry.baseUrls) ? entry.baseUrls : []),
    entry.responsesBaseUrl,
    entry.messagesUrl,
    entry.modelsUrl,
    entry.testKeyBaseUrl,
    entry.testKeyModelsUrl,
  ];
  for (const candidate of own) {
    const origin = originOf(candidate);
    if (origin) origins.add(origin);
  }
  return origins;
}

/**
 * True when a connection for `routerProviderId` would send its request to that
 * provider's own endpoint: no base URL override at all, or an override whose
 * origin equals the origin of one of the registry entry's endpoints. Scheme,
 * host and port must all match, so an http downgrade, a lookalike host
 * (`api.openai.com.attacker.example`) and a different port are all foreign. An
 * unparseable override is foreign too.
 */
export async function isProviderOwnEndpoint(
  routerProviderId: string,
  baseUrl: string | null | undefined
): Promise<boolean> {
  if (typeof baseUrl !== "string" || !baseUrl.trim()) return true;
  const requested = originOf(baseUrl);
  if (!requested) return false;
  return (await registryOrigins(routerProviderId)).has(requested);
}

/**
 * The URL text a steering field carries: a string, or the `url` of an object
 * (quotaEndpoint is `{url, method, quotas}`). Undefined when the field does not
 * name a URL at all. A bare host (copilot-m365 `host`) is read as https.
 */
function steeringUrlOf(value: unknown): string | undefined {
  let text: unknown = value;
  if (text && typeof text === "object" && !Array.isArray(text)) {
    text = (text as Record<string, unknown>).url;
  }
  if (typeof text !== "string" || !text.trim()) return undefined;
  const trimmed = text.trim();
  return trimmed.includes("://") ? trimmed : `https://${trimmed}`;
}

/**
 * Names of the URL_STEERING_PSD_FIELDS in `providerSpecificData` that point
 * anywhere other than an origin the registry lists for `routerProviderId` (or
 * one of `extraOrigins`). Empty means every steering field is absent or on the
 * provider's own endpoints. A value that is not an absolute http(s) URL (ws,
 * ftp, garbage) counts as foreign.
 */
export async function findForeignSteeringFields(
  routerProviderId: string,
  providerSpecificData: unknown,
  extraOrigins: ReadonlyArray<string | null> = []
): Promise<string[]> {
  if (!providerSpecificData || typeof providerSpecificData !== "object") return [];
  const psd = providerSpecificData as Record<string, unknown>;
  const present = URL_STEERING_PSD_FIELDS.filter(
    (field) => steeringUrlOf(psd[field]) !== undefined
  );
  if (present.length === 0) return [];
  const allowed = await registryOrigins(routerProviderId);
  for (const origin of extraOrigins) if (origin) allowed.add(origin);
  return present.filter((field) => {
    const origin = originOf(steeringUrlOf(psd[field]));
    return !origin || !allowed.has(origin);
  });
}

// ── Public API ────────────────────────────────────────────────────────────

/**
 * Resolve the plaintext API key FreeRoute should use for `routerProviderId`
 * right now, or `null` when OpenVault has no usable (enabled + active) key
 * for it. Throws `OpenVaultUnreachableError` if OpenVault itself cannot be
 * reached, callers must propagate that as a loud 503, never a silent fallback
 * to a locally stored value.
 *
 * Selection, first match wins. "Usable" means enabled, active, and custody
 * "pooled" or absent (isSpendableCustody); a "tenant" key is never picked.
 *   1. a usable key whose `base_url` is the connection's base URL. This is how
 *      an OpenAI-compatible node (id `openai-compatible-*`, any host) finds
 *      the key the operator stored in OpenVault for that exact endpoint;
 *      the provider-id map below cannot name those.
 *   2. a usable key whose `provider` is the mapped OpenVault provider.
 *   3. for an id the map cannot name, a usable key whose `provider` is that
 *      exact router id. Never an arbitrary "custom" key.
 *
 * Rules 2 and 3 release a key by provider name, so they run only when the
 * connection talks to that provider's own endpoint: no base URL override, or an
 * override whose origin (scheme, host, port) is one the provider registry lists
 * for that provider. A connection whose `providerSpecificData.baseUrl` points
 * anywhere else gets `null`, never the provider's key: otherwise anyone who can
 * edit a connection could aim "openai" at their own host and read the key from
 * the request headers. An operator who really does front a provider with a
 * gateway stores a key in OpenVault with that gateway as its `base_url` (rule 1).
 *
 * The same holds for every other field that steers a request
 * (URL_STEERING_PSD_FIELDS: modelsUrl, graphqlEndpoint, quotaEndpoint, ...):
 * given the connection's `providerSpecificData`, each such field must be absent
 * or on a registry origin (for rule 1, the bound key's own origin is allowed
 * too). Otherwise no key is released and OpenVault is not asked to reveal one:
 * the model-sync, key-test and quota readers send the key to those fields, not
 * only to `baseUrl`.
 */
export async function resolveProviderApiKey(
  routerProviderId: string,
  opts: { baseUrl?: string | null; providerSpecificData?: unknown } = {}
): Promise<string | null> {
  const allKeys = await fetchAllKeys();

  const wantedBaseUrl = normalizeBaseUrl(opts.baseUrl);
  if (wantedBaseUrl) {
    const byEndpoint = pickBestKey(
      allKeys.filter((k) => normalizeBaseUrl(k.base_url ?? null) === wantedBaseUrl)
    );
    if (byEndpoint) {
      const foreign = await findForeignSteeringFields(
        routerProviderId,
        opts.providerSpecificData,
        [originOf(byEndpoint.base_url)]
      );
      return foreign.length > 0 ? null : revealSecret(byEndpoint.id);
    }
  }

  // Rules 2 and 3 name a key by provider, so every URL the request can go to
  // must belong to that provider. See the doc comment above.
  if (!(await isProviderOwnEndpoint(routerProviderId, opts.baseUrl))) return null;
  if ((await findForeignSteeringFields(routerProviderId, opts.providerSpecificData)).length > 0) {
    return null;
  }

  const ovProvider = mapToOpenVaultProvider(routerProviderId, opts.baseUrl);
  if (ovProvider !== "custom") {
    const best = pickBestKey(allKeys.filter((k) => k.provider === ovProvider));
    return best ? revealSecret(best.id) : null;
  }

  // Unmapped provider: only a key OpenVault files under this exact router id
  // may be used. Never fall back to "any custom key": that would send a key
  // stored for one endpoint to a different provider.
  const id = routerProviderId.trim().toLowerCase();
  const exact = pickBestKey(allKeys.filter((k) => String(k.provider).toLowerCase() === id));
  return exact ? revealSecret(exact.id) : null;
}

// ── Inbound client token verification (POST /api/apikeys/verify) ───────────
//
// Precedent: `isConfiguredEnvApiKey` in src/lib/db/apiKeys.ts accepts a token
// that has no row in the local `api_keys` table by checking it against
// OMNIROUTE_API_KEY, and `getApiKeyMetadata` synthesizes a metadata record
// for it. An OpenVault-issued token is the same shape of problem: no local
// row, so `verifyClientToken` here is the equivalent "is this token good"
// check, called from `validateApiKey`/`getApiKeyMetadata` in the same file.

export interface ClientTokenVerification {
  valid: boolean;
  keyId?: string;
  tier?: string;
}

const INVALID_VERIFICATION: ClientTokenVerification = { valid: false };

const verifyCache = new Map<string, { at: number; result: ClientTokenVerification }>();
const verifyInflight = new Map<string, Promise<ClientTokenVerification>>();

async function sha256Hex(value: string): Promise<string> {
  const { createHash } = await import("node:crypto");
  return createHash("sha256").update(value).digest("hex");
}

const verifyWarningLoggedAt = new Map<string, number>();
function warnOnceVerifyUnreachable(error: unknown): void {
  const now = Date.now();
  // The error message never contains the admin token, only its path.
  const code = isOpenVaultKeyVaultError(error) ? error.code : OPENVAULT_KEYVAULT_UNREACHABLE_CODE;
  // Rate-limit the console warning (once per 60s per code), a client hammering
  // an invalid token with OpenVault down must not spam the log, and a rate-limit
  // warning must not hide an outage warning or the other way round.
  const last = verifyWarningLoggedAt.get(code) ?? 0;
  if (now - last < CACHE_TTL_MS) return;
  verifyWarningLoggedAt.set(code, now);
  const detail = error instanceof Error ? error.message : String(error);
  if (code === OPENVAULT_VERIFY_RATE_LIMITED_CODE) {
    console.warn(
      `[keyvault] ${code}: OpenVault is rate-limiting client token checks at ` +
        `${openVaultBaseUrl()}/api/apikeys/verify, so this token is treated as invalid for now ` +
        `and the answer is not cached. ${detail}`
    );
    return;
  }
  console.warn(
    `[keyvault] ${code}: could not verify an inbound client token at ` +
      `${openVaultBaseUrl()}/api/apikeys/verify, treating it as invalid. ${detail}`
  );
}

/**
 * Verify an inbound client-facing bearer token against OpenVault
 * (`POST /api/apikeys/verify {"token"} -> {"ok":true,"valid":true,"key_id","tier"}`
 * or `{"ok":true,"valid":false}`), the endpoint OpenVault exposes for tokens it
 * minted itself (`POST /api/apikeys` on OpenVault's side, see
 * http://127.0.0.1:3010/keys). OpenVault admits the call on the admin token
 * (X-OpenVault-Admin, sent by fetchJson), never on a loopback peer alone, and
 * rate-limits it to 60 calls a minute per caller (429 "too many verify requests").
 *
 * Cached per sha256(token) for <=60s. Never resolves "valid" when OpenVault
 * is unreachable or answers with anything other than a clean
 * `{ok:true,valid:true}` - an unreachable OpenVault must fail closed for inbound
 * auth, the mirror image of `resolveProviderApiKey` failing loud (503) for
 * outbound provider keys: here there is no safe "loud" option mid-request-auth,
 * so the token is simply rejected and a rate-limited warning naming the error
 * code is logged: openvault_keyvault_unreachable for an outage,
 * openvault_verify_rate_limited for a 429 (neither answer is cached). The same
 * applies to a missing or rejected admin token.
 */
export async function verifyClientToken(token: string | null | undefined): Promise<ClientTokenVerification> {
  if (!token || typeof token !== "string") return INVALID_VERIFICATION;

  const cacheKey = await sha256Hex(token);
  const cached = verifyCache.get(cacheKey);
  if (cached && Date.now() - cached.at < CACHE_TTL_MS) return cached.result;

  const pending = verifyInflight.get(cacheKey);
  if (pending) return pending;

  const request = fetchJson<{ ok?: boolean; valid?: boolean; key_id?: string; tier?: string }>(
    `${openVaultBaseUrl()}/api/apikeys/verify`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ token }),
    },
    { isVerify: true }
  )
    .then((body) => {
      // OpenVault answers {"ok":true,"valid":false} for an unknown, revoked,
      // disabled or malformed token and {"ok":true,"valid":true,"key_id","tier"}
      // for a good one. Anything that is not exactly that is invalid.
      const result: ClientTokenVerification =
        body && body.ok === true && body.valid === true
          ? { valid: true, keyId: body.key_id, tier: body.tier }
          : INVALID_VERIFICATION;
      verifyCache.set(cacheKey, { at: Date.now(), result });
      return result;
    })
    .catch((error) => {
      warnOnceVerifyUnreachable(error);
      // Fail closed, never cache a transient-unreachable result as valid,
      // and don't poison the cache with "invalid" either (a real outage or a
      // 429 should not lock out a legitimate token once OpenVault recovers).
      return INVALID_VERIFICATION;
    })
    .finally(() => {
      verifyInflight.delete(cacheKey);
    });
  verifyInflight.set(cacheKey, request);
  return request;
}

/** Test-only: drop the in-memory list/secret/verify caches. */
export function __resetKeyVaultCacheForTest(): void {
  verifyWarningLoggedAt.clear();
  keysCache = null;
  keysInflight = null;
  secretCache.clear();
  secretInflight.clear();
  verifyCache.clear();
  verifyInflight.clear();
}
