/**
 * Loopback console attach for vault bootstrap (#123).
 *
 * FastAPI still requires X-OpenVault-Admin on /api/vault and /api/keys,
 * including from 127.0.0.1. The browser must not paste that token. When the
 * request is addressed to a loopback host, this reads the local admin file and
 * sets the header on the upstream request for status, passphrase unseal, Hello
 * unseal, and the masked reads in BOOTSTRAP (key list, price list, key health,
 * secrets list, env scan). Next applies that header to the /ov-api rewrite and
 * strips it from the browser response.
 *
 * "Addressed to a loopback host" means BOTH of these hold:
 *   1. the middleware URL host is loopback, and
 *   2. the raw request `Host` header is loopback (127.0.0.1, localhost, ::1).
 *
 * (1) alone is not a gate. `next start -H 127.0.0.1` builds the middleware
 * URL from the server's bind hostname, not from the request, so it is loopback
 * for every request. A DNS-rebinding page sends `Host: evil.example:3010` to
 * 127.0.0.1:3010 and only the Host header differs. (2) is what refuses it.
 *
 * Console writes (save a key, test it, issue the operator Cortex key, add the
 * local placeholders, lock the vault) also attach, but
 * only when the browser proves the page is the console itself: `Origin` must
 * equal the console origin built from the same loopback `Host`, and
 * `Sec-Fetch-Site`, when sent, must be `same-origin`. The CSRF layer accepts
 * any loopback Origin, so a page on another local port passes CSRF and is
 * refused here. A request with no Origin (curl, a Referer-only form) is refused.
 *
 * Bootstrap GET reads do not need an Origin (curl and the CLI send none), but
 * a browser read that says it came from another page (a foreign Origin, or
 * Sec-Fetch-Site cross-site / same-site) does not attach either, and CORS is
 * echoed only for the console origin.
 *
 * The file is not read for any other method or path, and never when the Host
 * header is missing, empty, repeated, or not loopback. A trusted
 * X-Forwarded-For does not count. Other vault and key mutations stay without
 * this header, so they remain 401 unless the caller already presented one.
 */

import { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { isLoopbackHost } from "./routeGuard";

export const LOOPBACK_ADMIN_HEADER = "X-OpenVault-Admin";

type RouteRow = { method: string; path: string | RegExp };

/** One key id path segment, as the backend issues them. */
const KEY_ID = "[A-Za-z0-9_-]{1,128}";

const BOOTSTRAP: ReadonlyArray<RouteRow> = [
  { method: "GET", path: "/api/vault/status" },
  { method: "POST", path: "/api/vault/unseal" },
  { method: "POST", path: "/api/vault/webauthn/unseal/begin" },
  { method: "POST", path: "/api/vault/webauthn/unseal/finish" },
  { method: "GET", path: "/api/keys" },
  // Reads the Keys and Vault pages make on open. Each is masked or holds no
  // secret: the Subscribe price list, per-key health stats, the secrets list
  // and the env scan. None decrypts anything. A page that proves a pasted
  // token must use an admin-only read that is not on this list.
  { method: "GET", path: "/api/keys/packs" },
  { method: "GET", path: new RegExp(`^/api/keys/${KEY_ID}/health$`) },
  { method: "GET", path: "/api/secrets" },
  { method: "GET", path: "/api/vault/env-scan" },
];

/** Writes from the console page. Attach also needs a same-origin proof. */
const CONSOLE_WRITES: ReadonlyArray<RouteRow> = [
  { method: "POST", path: "/api/keys" },
  { method: "POST", path: new RegExp(`^/api/keys/${KEY_ID}/precheck$`) },
  { method: "POST", path: "/api/keys/cortex" },
  // Local placeholder slots (no secret), and Lock, which only removes access.
  { method: "POST", path: "/api/vault/seed-essentials" },
  { method: "POST", path: "/api/vault/lock" },
];

/** Path after the /ov-api prefix, with no query and no traversal. */
export function vaultBackendPath(pathname: string): string {
  let raw = (pathname.split("?")[0] ?? pathname).trim();
  if (!raw || raw.includes("\\") || raw.includes("..")) return "";
  if (raw.length > 1 && raw.endsWith("/")) raw = raw.slice(0, -1);
  if (raw === "/ov-api") return "/";
  if (raw.startsWith("/ov-api/")) return raw.slice("/ov-api".length) || "/";
  return raw.startsWith("/") ? raw : "";
}

const LOOPBACK_HOST_NAMES: ReadonlySet<string> = new Set(["127.0.0.1", "localhost", "::1"]);

/**
 * True only when a raw `Host` header value names a loopback host. Fails closed.
 *
 * Accepts `127.0.0.1`, `localhost`, `[::1]` and a bare `::1`, each with an
 * optional `:port` (1-5 digits) after the host, case-insensitive. Everything
 * else is false: missing or empty, whitespace or control characters, a comma
 * (a repeated Host header joins with one), a dotted-suffix name such as
 * `127.0.0.1.evil.example`, and a trailing-dot FQDN such as `localhost.`. The
 * trailing dot is refused on purpose: it is a distinct DNS name and no
 * console client sends it.
 *
 * This does not reuse `isLoopbackHost`: that helper trims, strips a mapped
 * `::ffff:` prefix and accepts unbracketed multi-colon text, which is wider than
 * a gate on an attacker-chosen header should be.
 */
export function hostHeaderIsLoopback(hostHeader: string | null | undefined): boolean {
  if (!hostHeader) return false;
  // Whitespace, control characters and commas (a repeated header joins with one).
  for (const ch of hostHeader) {
    const code = ch.charCodeAt(0);
    if (code <= 0x20 || code === 0x7f || ch === ",") return false;
  }

  let name: string;
  let port = "";
  if (hostHeader.startsWith("[")) {
    const end = hostHeader.indexOf("]");
    if (end < 0) return false;
    name = hostHeader.slice(1, end);
    const rest = hostHeader.slice(end + 1);
    if (rest) {
      if (!rest.startsWith(":")) return false;
      port = rest.slice(1);
      if (!/^\d{1,5}$/.test(port)) return false;
    }
  } else {
    const colons = hostHeader.split(":").length - 1;
    if (colons === 0) {
      name = hostHeader;
    } else if (colons === 1) {
      const at = hostHeader.indexOf(":");
      name = hostHeader.slice(0, at);
      port = hostHeader.slice(at + 1);
      if (!/^\d{1,5}$/.test(port)) return false;
    } else {
      // Only the bare IPv6 loopback has several colons and no brackets.
      name = hostHeader;
    }
  }
  return LOOPBACK_HOST_NAMES.has(name.toLowerCase());
}

function matchesRoute(rows: ReadonlyArray<RouteRow>, method: string, pathname: string): boolean {
  const verb = method.toUpperCase();
  const bare = vaultBackendPath(pathname);
  if (!bare) return false;
  return rows.some(
    (row) =>
      row.method === verb && (typeof row.path === "string" ? row.path === bare : row.path.test(bare)),
  );
}

export function isLoopbackVaultBootstrap(method: string, pathname: string): boolean {
  return matchesRoute(BOOTSTRAP, method, pathname);
}

export function isLoopbackConsoleWrite(method: string, pathname: string): boolean {
  return matchesRoute(CONSOLE_WRITES, method, pathname);
}

/**
 * True only when `Origin` is the console origin for this loopback `Host`.
 * A browser always sends Origin on a POST, and it names the page that made the
 * request, so another local port or a remote page cannot match. Fails closed.
 */
export function consoleOriginMatches(
  origin: string | null | undefined,
  fetchSite: string | null | undefined,
  hostHeader: string | null | undefined,
): boolean {
  if (!origin || !hostHeader || !hostHeaderIsLoopback(hostHeader)) return false;
  if (fetchSite != null && fetchSite !== "same-origin") return false;
  const host = hostHeader.toLowerCase();
  const presented = origin.toLowerCase();
  return presented === `http://${host}` || presented === `https://${host}`;
}

/**
 * True when a browser marked this request as coming from another page: an
 * Origin that is not the console origin, or Sec-Fetch-Site other than
 * same-origin / none. A client that sends neither header (curl, the CLI) is
 * not a browser and is not refused here.
 */
export function browserSaysCrossOrigin(
  origin: string | null | undefined,
  fetchSite: string | null | undefined,
  hostHeader: string | null | undefined,
): boolean {
  if (fetchSite != null && fetchSite !== "same-origin" && fetchSite !== "none") return true;
  if (origin != null && !consoleOriginMatches(origin, null, hostHeader)) return true;
  return false;
}

export interface LoopbackAttachRequest {
  method: string;
  pathname: string;
  /** Middleware URL host. */
  urlHost: string;
  /** Raw request Host header. */
  hostHeader: string | null;
  /** Raw request Origin header. Needed for console writes only. */
  origin?: string | null;
  /** Raw request Sec-Fetch-Site header. */
  fetchSite?: string | null;
}

/** Whether this request may carry the local admin file token. Reads no file. */
export function loopbackAdminAllowed(input: LoopbackAttachRequest): boolean {
  if (!isLoopbackHost(input.urlHost)) return false;
  if (!hostHeaderIsLoopback(input.hostHeader)) return false;
  if (isLoopbackVaultBootstrap(input.method, input.pathname)) {
    // Bootstrap reads return data, so a browser read from another page gets no
    // token. The unseal POSTs keep their old rule: they return no vault data
    // and still need the passphrase or a Hello assertion.
    if (input.method.toUpperCase() !== "GET") return true;
    return !browserSaysCrossOrigin(input.origin, input.fetchSite, input.hostHeader);
  }
  return (
    isLoopbackConsoleWrite(input.method, input.pathname) &&
    consoleOriginMatches(input.origin, input.fetchSite, input.hostHeader)
  );
}

function expandHome(value: string, homedir: string): string {
  const trimmed = value.trim();
  if (trimmed === "~") return homedir;
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return path.join(homedir, trimmed.slice(2));
  }
  return trimmed;
}

/** Same file FastAPI uses: OPENVAULT_ADMIN_TOKEN_PATH, else $OPENVAULT_HOME/admin_token. */
export function localAdminTokenPath(
  env: NodeJS.ProcessEnv = process.env,
  homedir: string = os.homedir(),
): string {
  const override = (env.OPENVAULT_ADMIN_TOKEN_PATH ?? "").trim();
  if (override) return expandHome(override, homedir);
  const home = (env.OPENVAULT_HOME ?? "").trim();
  const root = home ? expandHome(home, homedir) : path.join(homedir, ".openvault");
  return path.join(root, "admin_token");
}

/** Reject blank, huge, or header-breaking values. Never logs the input. */
export function sanitizeAdminToken(raw: string): string {
  const token = raw.trim();
  if (!token || token.length > 512) return "";
  if (/[\r\n\0,]/.test(token)) return "";
  return token;
}

export function readLocalAdminToken(
  env: NodeJS.ProcessEnv = process.env,
  read: (file: string) => string = (file) => readFileSync(file, "utf8"),
): string {
  try {
    return sanitizeAdminToken(read(localAdminTokenPath(env)));
  } catch {
    return "";
  }
}

/**
 * Set the upstream admin header. Returns false when the request must stay
 * unauthenticated at this layer. `urlHost` is the middleware URL host and
 * `hostHeader` is the raw request Host header; both must be loopback. Console
 * writes also need `origin` to match (see {@link consoleOriginMatches}).
 */
export function applyLoopbackAdminHeader(
  headers: Headers,
  input: LoopbackAttachRequest & { token: string },
): boolean {
  if (!loopbackAdminAllowed(input)) return false;
  const token = sanitizeAdminToken(input.token);
  if (!token) return false;
  headers.set(LOOPBACK_ADMIN_HEADER, token);
  return true;
}
