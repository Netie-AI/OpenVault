/**
 * Middleware handlers for console sign-in (see consoleSession.ts).
 *
 *   GET  /console/login?code=…  sign-in link from Open-OpenVaultConsole.ps1
 *   POST /console/login {token} paste the admin token once
 *   POST /console/logout        sign this browser out
 *   GET  /console/session       { signed_in } for the UI; no secret
 *
 * Every handler needs a loopback URL host and a loopback raw Host header (the
 * DNS-rebinding gate). The POSTs also need Origin to be this console's origin.
 * Nothing here logs or returns the admin token or the cookie value.
 */

import { NextResponse, type NextRequest } from "next/server";

import {
  CONSOLE_SESSION_COOKIE,
  CONSOLE_SESSION_PATH,
  CONSOLE_SIGNIN_PATH,
  CONSOLE_SIGNOUT_PATH,
  mintSessionValue,
  pastedTokenMatches,
  sessionCookieAttributes,
  verifyLoginCode,
  verifySessionValue,
} from "./consoleSession";
import {
  consoleOriginMatches,
  hostHeaderIsLoopback,
  readLocalAdminToken,
  sanitizeAdminToken,
} from "./loopbackVaultAdmin";
import { isLoopbackHost } from "./routeGuard";

export const CONSOLE_AUTH_PATHS: readonly string[] = [
  CONSOLE_SIGNIN_PATH,
  CONSOLE_SIGNOUT_PATH,
  CONSOLE_SESSION_PATH,
];

const NO_STORE = { "cache-control": "no-store" };

function json(body: Record<string, unknown>, status: number): NextResponse {
  return NextResponse.json(body, { status, headers: NO_STORE });
}

function isLoopbackRequest(request: NextRequest): boolean {
  return (
    isLoopbackHost(request.nextUrl.hostname) && hostHeaderIsLoopback(request.headers.get("host"))
  );
}

function fromConsolePage(request: NextRequest): boolean {
  return consoleOriginMatches(
    request.headers.get("origin"),
    request.headers.get("sec-fetch-site"),
    request.headers.get("host"),
  );
}

/** Only a same-console path: starts with one slash, no scheme, no backslash. */
export function safeNextPath(raw: string | null): string {
  if (!raw || !raw.startsWith("/") || raw.startsWith("//") || raw.includes("\\")) return "/";
  if (raw.startsWith(CONSOLE_SIGNIN_PATH)) return "/";
  return raw;
}

/** Redirect within the console, built from the loopback Host the browser dialed. */
function redirectTo(request: NextRequest, pathAndQuery: string): NextResponse {
  const host = request.headers.get("host") ?? request.nextUrl.host;
  const res = NextResponse.redirect(`${request.nextUrl.protocol}//${host}${pathAndQuery}`, 303);
  res.headers.set("cache-control", "no-store");
  res.headers.set("referrer-policy", "no-referrer");
  return res;
}

function setSession(res: NextResponse, token: string): NextResponse {
  res.cookies.set(CONSOLE_SESSION_COOKIE, mintSessionValue(token), sessionCookieAttributes());
  return res;
}

async function pastedToken(request: NextRequest): Promise<string> {
  try {
    const body = (await request.json()) as { token?: unknown } | null;
    return typeof body?.token === "string" ? sanitizeAdminToken(body.token) : "";
  } catch {
    return "";
  }
}

export async function handleConsoleAuth(request: NextRequest): Promise<NextResponse> {
  const { pathname } = request.nextUrl;
  const method = request.method.toUpperCase();
  if (!isLoopbackRequest(request)) {
    return json({ error: "Console sign-in only works on this computer." }, 403);
  }

  if (pathname === CONSOLE_SESSION_PATH) {
    if (method !== "GET") return json({ error: "Method not allowed" }, 405);
    const token = readLocalAdminToken();
    const signedIn = verifySessionValue(request.cookies.get(CONSOLE_SESSION_COOKIE)?.value, token);
    return json({ signed_in: signedIn, ready: Boolean(token) }, 200);
  }

  if (pathname === CONSOLE_SIGNOUT_PATH) {
    if (method !== "POST") return json({ error: "Method not allowed" }, 405);
    if (!fromConsolePage(request)) return json({ error: "Not from the console page." }, 403);
    const res = json({ signed_in: false }, 200);
    res.cookies.set(CONSOLE_SESSION_COOKIE, "", sessionCookieAttributes(0));
    return res;
  }

  // CONSOLE_SIGNIN_PATH
  const token = readLocalAdminToken();
  if (method === "GET") {
    const next = safeNextPath(request.nextUrl.searchParams.get("next"));
    if (!token || !verifyLoginCode(request.nextUrl.searchParams.get("code"), token)) {
      return redirectTo(request, "/settings?signin=expired");
    }
    return setSession(redirectTo(request, next), token);
  }
  if (method === "POST") {
    if (!fromConsolePage(request)) return json({ error: "Not from the console page." }, 403);
    if (!token) {
      return json({ signed_in: false, error: "OpenVault has no admin token file yet." }, 503);
    }
    const pasted = await pastedToken(request);
    if (!pastedTokenMatches(pasted, token)) {
      return json({ signed_in: false, error: "That admin token is not right." }, 401);
    }
    return setSession(json({ signed_in: true }, 200), token);
  }
  return json({ error: "Method not allowed" }, 405);
}
