/**
 * Middleware handlers for console sign-in (see consoleSession.ts).
 *
 *   POST /console/login {code}   from the /signin page a sign-in link opens
 *   POST /console/login {token}  paste the admin token once
 *   GET  /console/session        { signed_in, ready } for the session header sent
 *
 * Both need the middleware URL host to be loopback and the raw Host header to
 * be 127.0.0.1 (the DNS-rebinding gate; sign-in lives on that one address).
 * The POST also needs Origin to be this console's origin. A good sign-in
 * returns the session value in a no-store JSON body; the console page keeps it
 * in localStorage and sends it back in the X-OpenVault-Console header. Nothing
 * here sets a cookie, redirects, logs, or returns the admin token.
 */

import { NextResponse, type NextRequest } from "next/server";

import {
  CONSOLE_SESSION_HEADER,
  CONSOLE_SESSION_PATH,
  CONSOLE_SIGNIN_PATH,
  SESSION_TTL_S,
  mintSessionValue,
  pastedTokenMatches,
  verifyLoginCode,
  verifySessionValue,
} from "./consoleSession";
import {
  consoleOriginMatches,
  hostHeaderIsSignInHost,
  readLocalAdminToken,
  sanitizeAdminToken,
} from "./loopbackVaultAdmin";
import { isLoopbackHost } from "./routeGuard";

export const CONSOLE_AUTH_PATHS: readonly string[] = [CONSOLE_SIGNIN_PATH, CONSOLE_SESSION_PATH];

/** A sign-in body is `{"token": "..."}` or `{"code": "..."}`; anything bigger is refused. */
const MAX_BODY_BYTES = 4096;

const NO_STORE = { "cache-control": "no-store" };

function json(body: Record<string, unknown>, status: number): NextResponse {
  return NextResponse.json(body, { status, headers: NO_STORE });
}

function onSignInHost(request: NextRequest): boolean {
  return (
    isLoopbackHost(request.nextUrl.hostname) && hostHeaderIsSignInHost(request.headers.get("host"))
  );
}

function fromConsolePage(request: NextRequest): boolean {
  return consoleOriginMatches(
    request.headers.get("origin"),
    request.headers.get("sec-fetch-site"),
    request.headers.get("host"),
  );
}

type SignInBody = { token: string } | { code: string } | null;

async function readSignInBody(request: NextRequest): Promise<SignInBody> {
  const declared = Number(request.headers.get("content-length") ?? "0");
  if (!Number.isFinite(declared) || declared > MAX_BODY_BYTES) return null;
  try {
    const text = await request.text();
    if (!text || text.length > MAX_BODY_BYTES) return null;
    const body = JSON.parse(text) as { token?: unknown; code?: unknown } | null;
    if (typeof body?.code === "string") return { code: body.code };
    if (typeof body?.token === "string") return { token: sanitizeAdminToken(body.token) };
    return null;
  } catch {
    return null;
  }
}

export async function handleConsoleAuth(request: NextRequest): Promise<NextResponse> {
  const { pathname } = request.nextUrl;
  const method = request.method.toUpperCase();
  if (!onSignInHost(request)) {
    return json(
      { error: "Sign-in only works at http://127.0.0.1 on the computer that runs OpenVault." },
      403,
    );
  }

  if (pathname === CONSOLE_SESSION_PATH) {
    if (method !== "GET") return json({ error: "Method not allowed" }, 405);
    const token = readLocalAdminToken();
    const signedIn = verifySessionValue(request.headers.get(CONSOLE_SESSION_HEADER), token);
    return json({ signed_in: signedIn, ready: Boolean(token) }, 200);
  }

  // CONSOLE_SIGNIN_PATH
  if (method !== "POST") return json({ error: "Method not allowed" }, 405);
  if (!fromConsolePage(request)) return json({ error: "Not from the console page." }, 403);
  const token = readLocalAdminToken();
  if (!token) {
    return json({ signed_in: false, error: "OpenVault has no admin token file yet." }, 503);
  }
  const body = await readSignInBody(request);
  if (body && "code" in body) {
    if (!verifyLoginCode(body.code, token)) {
      return json({ signed_in: false, error: "That sign-in link expired or is not right." }, 401);
    }
  } else if (!body || !pastedTokenMatches(body.token, token)) {
    return json({ signed_in: false, error: "That admin token is not right." }, 401);
  }
  return json(
    { signed_in: true, session: mintSessionValue(token), expires_in: SESSION_TTL_S },
    200,
  );
}
