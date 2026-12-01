/**
 * Loopback console attach for vault bootstrap (#123).
 *
 * FastAPI still requires X-OpenVault-Admin on /api/vault and /api/keys,
 * including from 127.0.0.1. The browser must not paste that token. When the
 * request is addressed to a loopback host, this reads the local admin file and
 * sets the header on the upstream request. Next applies that header to the
 * /ov-api rewrite and strips it from the browser response.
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
 * Bootstrap routes (vault status, passphrase unseal, Hello unseal; #125) need
 * no sign-in, so the vault can be unlocked from a fresh browser or the CLI.
 * When a browser sends them, it must be the console page itself: a
 * `Sec-Fetch-Site` other than `same-origin` or `none`, or an `Origin` other
 * than the console's, gets nothing. A page on another local port could
 * otherwise drive them, and loopback CORS would let it read the answer.
 *
 * Console admin routes (every other key, secret, vault and GitHub-token action
 * the console page makes, the key list and reveal included; founder decision
 * 2026-11-30) attach only when all of these hold:
 *   - the Host header is 127.0.0.1 (with any port). `localhost` can resolve to
 *     ::1, where another OS user could listen on the same port while the
 *     console only binds 127.0.0.1, so sign-in lives on one address only;
 *   - the browser proves the page is the console: a write (POST, PUT, PATCH,
 *     DELETE) sends `Origin` equal to the console origin and `Sec-Fetch-Site`,
 *     when sent, is `same-origin`; a read (GET) sends
 *     `Sec-Fetch-Site: same-origin` (browsers omit Origin on a same-origin
 *     GET) and an Origin, when sent, matches too;
 *   - the `X-OpenVault-Console` header carries a session value minted from the
 *     same admin token (consoleSession.ts). Page scripts cannot set Origin or
 *     Sec-Fetch-*, but any non-browser client can, so the session value is the
 *     part such a client cannot produce. It lives in the console origin's
 *     localStorage, which no other port can read.
 *
 * READY-02 (#196): FastAPI needs a credential on every GET under /api/ outside
 * its public allowlist, loopback included. Every other /ov-api GET the console
 * page makes (usage, providers, system, ship status) is therefore a console
 * read under the same three conditions above. An anonymous loopback GET gets
 * no admin header; the public paths never do.
 *
 * `/api/apikeys`, `/api/accounts/*`, `/api/cloud/*` and the `/keys/*` signing
 * routes are not console routes and never attach. The file is not read for any
 * other method or path, and never when the Host header is missing, empty,
 * repeated, or not loopback. A trusted X-Forwarded-For does not count.
 */

import { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { verifySessionValue } from "./consoleSession";
import { isLoopbackHost } from "./routeGuard";

export const LOOPBACK_ADMIN_HEADER = "X-OpenVault-Admin";

const BOOTSTRAP: ReadonlyArray<{ method: string; path: string }> = [
  { method: "GET", path: "/api/vault/status" },
  { method: "POST", path: "/api/vault/unseal" },
  { method: "POST", path: "/api/vault/webauthn/unseal/begin" },
  { method: "POST", path: "/api/vault/webauthn/unseal/finish" },
];

/** Console admin roots: the root itself and every path under it. */
const CONSOLE_ROOTS: readonly string[] = [
  "/api/keys",
  "/api/secrets",
  "/api/vault",
  "/api/keyvault",
];

/** Console admin paths matched exactly. */
const CONSOLE_EXACT: readonly string[] = ["/api/ship/github/pat"];

/**
 * Console admin writes matched by exact method and path (PR #210). Reads of
 * these paths and every sibling under /api/local stay on the read rule or none.
 */
const HANDSHAKE_DECIDE = /^\/api\/local\/handshake\/[^/]+\/decide$/;
function isConsoleWriteRoute(verb: string, bare: string): boolean {
  if (verb === "POST" && HANDSHAKE_DECIDE.test(bare)) return true;
  return verb === "PUT" && bare === "/api/local/mesh/config";
}

/**
 * Backend GETs that answer with no credential (READY-02). Mirrors
 * PUBLIC_READ_ALLOWLIST in OpenMW/openmw/openvault/vault/http_guard.py, exact
 * paths only. The admin file is never attached to them.
 */
const PUBLIC_READ_PATHS: ReadonlySet<string> = new Set([
  "/api/healthz",
  "/api/freeroute/status",
  "/api/freeroute/onboard",
  "/api/freeroute/ratelimit",
  "/api/openfree/ratelimit",
  "/api/tool/register",
]);

/**
 * Backend roots the console page never reads and never attaches for, signed in
 * or not: issued `ov_` keys, accounts and cloud devices. The CLI and scripts
 * send the admin token themselves.
 */
const NEVER_ATTACH_ROOTS: readonly string[] = ["/api/apikeys", "/api/accounts", "/api/cloud"];

/**
 * The console's own Next route that adds a key from a provider card. It is
 * not under /ov-api; the middleware attaches for it (the route never reads the
 * admin file) and the route forwards the header to POST /api/keys/cards.
 */
export const PROVIDER_CARDS_ROUTE = "/api/provider-cards";

const CONSOLE_READ_METHODS: ReadonlySet<string> = new Set(["GET"]);
const CONSOLE_WRITE_METHODS: ReadonlySet<string> = new Set(["POST", "PUT", "PATCH", "DELETE"]);

/** Percent-encoded dot, slash or backslash: refused so no path can climb out of a root. */
const ENCODED_TRAVERSAL = /%(?:2e|2f|5c)/i;

/** Path after the /ov-api prefix, with no query and no traversal. */
export function vaultBackendPath(pathname: string): string {
  let raw = (pathname.split("?")[0] ?? pathname).trim();
  if (!raw || raw.includes("\\") || raw.includes("..") || ENCODED_TRAVERSAL.test(raw)) return "";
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

function matchesRoute(
  rows: ReadonlyArray<{ method: string; path: string }>,
  method: string,
  pathname: string,
): boolean {
  const verb = method.toUpperCase();
  const bare = vaultBackendPath(pathname);
  if (!bare) return false;
  return rows.some((row) => row.method === verb && row.path === bare);
}

/**
 * True only for a Host header naming 127.0.0.1, with an optional port. Console
 * sign-in and console admin attaches use this address only (see the header
 * comment on why not `localhost`).
 */
export function hostHeaderIsSignInHost(hostHeader: string | null | undefined): boolean {
  if (!hostHeader || !hostHeaderIsLoopback(hostHeader)) return false;
  return hostHeader === "127.0.0.1" || /^127\.0\.0\.1:\d{1,5}$/.test(hostHeader);
}

/**
 * A bootstrap request may come from the console page or from a client that is
 * not a browser page (CLI, scripts). It may not come from another web page:
 * those always send Sec-Fetch-Site (`same-site` or `cross-site`) and an Origin
 * that is not the console's.
 */
export function bootstrapCallerAllowed(
  origin: string | null | undefined,
  fetchSite: string | null | undefined,
  hostHeader: string | null | undefined,
): boolean {
  if (fetchSite != null && fetchSite !== "same-origin" && fetchSite !== "none") return false;
  if (origin != null && !consoleOriginMatches(origin, null, hostHeader)) return false;
  return true;
}

export function isLoopbackVaultBootstrap(method: string, pathname: string): boolean {
  return matchesRoute(BOOTSTRAP, method, pathname);
}

/** True for a console admin path (a root, anything under a root, or an exact path). */
export function isConsoleAdminPath(pathname: string): boolean {
  const bare = vaultBackendPath(pathname);
  if (!bare) return false;
  if (CONSOLE_EXACT.includes(bare)) return true;
  return CONSOLE_ROOTS.some((root) => bare === root || bare.startsWith(`${root}/`));
}

/** A console admin read: GET on a console admin path. */
export function isLoopbackConsoleRead(method: string, pathname: string): boolean {
  if (!CONSOLE_READ_METHODS.has(method.toUpperCase())) return false;
  return isConsoleAdminPath(pathname) || isGatedBackendRead(pathname);
}

/**
 * READY-02: a GET on the /ov-api rewrite to a backend /api/ path that is not
 * public. Such a read is a console read: it attaches only under the console
 * read rule (Host 127.0.0.1, Sec-Fetch-Site same-origin, a valid session).
 * Only the /ov-api prefix counts (a bare /api/* path here is a Next route);
 * public paths and {@link NEVER_ATTACH_ROOTS} are never gated reads.
 */
export function isGatedBackendRead(pathname: string): boolean {
  const raw = (pathname.split("?")[0] ?? pathname).trim();
  if (raw !== "/ov-api" && !raw.startsWith("/ov-api/")) return false;
  const bare = vaultBackendPath(pathname);
  if (!bare.startsWith("/api/")) return false;
  if (PUBLIC_READ_PATHS.has(bare)) return false;
  return !NEVER_ATTACH_ROOTS.some((root) => bare === root || bare.startsWith(`${root}/`));
}

/**
 * A console admin write: POST, PUT, PATCH or DELETE on a console admin path,
 * or POST to the console's provider-cards route.
 */
export function isLoopbackConsoleWrite(method: string, pathname: string): boolean {
  const verb = method.toUpperCase();
  if (verb === "POST" && vaultBackendPath(pathname) === PROVIDER_CARDS_ROUTE) return true;
  if (isConsoleWriteRoute(verb, vaultBackendPath(pathname))) return true;
  return CONSOLE_WRITE_METHODS.has(verb) && isConsoleAdminPath(pathname);
}

/**
 * Same-origin proof for a console read. Browsers omit Origin on a same-origin
 * GET, so Sec-Fetch-Site must say `same-origin`; an Origin, when sent, must
 * still be this console's. Fails closed.
 */
export function consoleReadIsSameOrigin(
  origin: string | null | undefined,
  fetchSite: string | null | undefined,
  hostHeader: string | null | undefined,
): boolean {
  if (!hostHeader || !hostHeaderIsLoopback(hostHeader)) return false;
  if (fetchSite !== "same-origin") return false;
  if (origin == null) return true;
  return consoleOriginMatches(origin, fetchSite, hostHeader);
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

export interface LoopbackAttachRequest {
  method: string;
  pathname: string;
  /** Middleware URL host. */
  urlHost: string;
  /** Raw request Host header. */
  hostHeader: string | null;
  /** Raw request Origin header. Needed for console admin routes only. */
  origin?: string | null;
  /** Raw request Sec-Fetch-Site header. Required for console reads. */
  fetchSite?: string | null;
  /** The X-OpenVault-Console session value. Required for console admin routes. */
  session?: string | null;
}

/**
 * Which attach rule a request falls under, before any file is read:
 * `bootstrap` (status, unseal; #125) or `console` (every other console admin
 * route; also needs a valid session value, checked in
 * {@link applyLoopbackAdminHeader} against the file token). Null = no attach.
 */
export function loopbackAttachKind(input: LoopbackAttachRequest): "bootstrap" | "console" | null {
  if (!isLoopbackHost(input.urlHost)) return null;
  if (!hostHeaderIsLoopback(input.hostHeader)) return null;
  if (isLoopbackVaultBootstrap(input.method, input.pathname)) {
    return bootstrapCallerAllowed(input.origin, input.fetchSite, input.hostHeader)
      ? "bootstrap"
      : null;
  }
  if (!hostHeaderIsSignInHost(input.hostHeader)) return null;
  if (isLoopbackConsoleRead(input.method, input.pathname)) {
    return consoleReadIsSameOrigin(input.origin, input.fetchSite, input.hostHeader)
      ? "console"
      : null;
  }
  if (
    isLoopbackConsoleWrite(input.method, input.pathname) &&
    consoleOriginMatches(input.origin, input.fetchSite, input.hostHeader)
  ) {
    return "console";
  }
  return null;
}

/**
 * Whether this request may carry the local admin file token, apart from the
 * session value (which needs the file to check). Reads no file. A console
 * route with no session value at all is refused here so the file is not read.
 */
export function loopbackAdminAllowed(input: LoopbackAttachRequest): boolean {
  const kind = loopbackAttachKind(input);
  if (kind === "bootstrap") return true;
  return kind === "console" && Boolean(input.session);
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
 * admin routes also need Host 127.0.0.1, a same-origin proof (see
 * {@link consoleOriginMatches} and {@link consoleReadIsSameOrigin}) and a
 * session value minted from this same token (see consoleSession.ts).
 */
export function applyLoopbackAdminHeader(
  headers: Headers,
  input: LoopbackAttachRequest & { token: string; nowS?: number },
): boolean {
  const kind = loopbackAttachKind(input);
  if (!kind) return false;
  const token = sanitizeAdminToken(input.token);
  if (!token) return false;
  if (kind === "console" && !verifySessionValue(input.session, token, input.nowS)) return false;
  headers.set(LOOPBACK_ADMIN_HEADER, token);
  return true;
}
