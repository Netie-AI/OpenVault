/**
 * Console sign-in for the localhost console (founder decision 2026-11-30).
 *
 * The loopback attach gives the console page the local admin token for every
 * console admin action, reveal included. Origin and Sec-Fetch-Site prove the
 * page is the console against other web pages, but any non-browser client
 * (another OS user on this machine, a WSL or container process with localhost
 * forwarding) can set those headers. So console admin routes also need a
 * session value that only a signed-in console page holds.
 *
 * The value travels in the `X-OpenVault-Console` request header, never in a
 * cookie. Cookies are not isolated by port: a browser sends a 127.0.0.1 cookie
 * to every 127.0.0.1 port, so any local listener the user visits would get a
 * replayable copy (security review 2026-11-30). The console page keeps the
 * value in localStorage, which the browser scopes to scheme, host and port, and
 * only its own same-origin requests carry the header. The middleware strips the
 * header before anything is forwarded.
 *
 * A browser signs in once, either through a ten-minute sign-in link that a
 * process able to read the admin file computes (scripts/windows/
 * Open-OpenVaultConsole.ps1, or the desktop shell), or by pasting the admin
 * token once. Both go through POST /console/login, which returns the session
 * value in a no-store JSON body. The value is a timestamp plus
 * HMAC-SHA256(admin token, purpose + timestamp): it carries no secret, nobody
 * without the admin file can mint one, and rotating the admin token signs every
 * browser out.
 */

import { createHmac, timingSafeEqual } from "node:crypto";

/** Request header that carries the session value from the console page. */
export const CONSOLE_SESSION_HEADER = "X-OpenVault-Console";

/** Middleware endpoints. */
export const CONSOLE_SIGNIN_PATH = "/console/login";
export const CONSOLE_SESSION_PATH = "/console/session";

/** The console page a sign-in link opens: `/signin#code=<code>&next=<path>`. */
export const CONSOLE_SIGNIN_PAGE = "/signin";

/** A sign-in link is good for ten minutes. */
export const LOGIN_CODE_TTL_S = 10 * 60;
/** A signed-in browser stays signed in for thirty days. */
export const SESSION_TTL_S = 30 * 24 * 60 * 60;
/** Clock skew allowed for a code or session stamped slightly in the future. */
const FUTURE_SKEW_S = 60;

const LOGIN_PURPOSE = "openvault-console-login:v1:";
const SESSION_PURPOSE = "openvault-console-session:v1:";

const STAMPED = /^(\d{9,12})\.([0-9a-f]{64})$/;

function mac(token: string, purpose: string, ts: number): string {
  return createHmac("sha256", token).update(`${purpose}${ts}`).digest("hex");
}

function stamp(token: string, purpose: string, nowS: number): string {
  const ts = Math.floor(nowS);
  return `${ts}.${mac(token, purpose, ts)}`;
}

function verify(
  value: string | null | undefined,
  token: string,
  purpose: string,
  ttlS: number,
  nowS: number,
): boolean {
  if (!value || !token) return false;
  const m = STAMPED.exec(value);
  if (!m) return false;
  const ts = Number(m[1]);
  if (!Number.isSafeInteger(ts)) return false;
  // One spelling per timestamp: a leading zero would mint a second valid value.
  if (String(ts) !== m[1]) return false;
  if (ts > nowS + FUTURE_SKEW_S) return false;
  if (nowS - ts > ttlS) return false;
  const expected = Buffer.from(mac(token, purpose, ts), "hex");
  const presented = Buffer.from(m[2], "hex");
  return expected.length === presented.length && timingSafeEqual(expected, presented);
}

export function nowSeconds(): number {
  return Math.floor(Date.now() / 1000);
}

/** The code a sign-in link carries. Only a process that can read the admin file can make it. */
export function mintLoginCode(token: string, nowS: number = nowSeconds()): string {
  return stamp(token, LOGIN_PURPOSE, nowS);
}

export function verifyLoginCode(
  code: string | null | undefined,
  token: string,
  nowS: number = nowSeconds(),
): boolean {
  return verify(code, token, LOGIN_PURPOSE, LOGIN_CODE_TTL_S, nowS);
}

export function mintSessionValue(token: string, nowS: number = nowSeconds()): string {
  return stamp(token, SESSION_PURPOSE, nowS);
}

export function verifySessionValue(
  value: string | null | undefined,
  token: string,
  nowS: number = nowSeconds(),
): boolean {
  return verify(value, token, SESSION_PURPOSE, SESSION_TTL_S, nowS);
}

/** Timing-safe check of a pasted admin token against the file token. */
export function pastedTokenMatches(pasted: string, token: string): boolean {
  if (!pasted || !token) return false;
  const a = createHmac("sha256", "openvault-console-paste").update(pasted).digest();
  const b = createHmac("sha256", "openvault-console-paste").update(token).digest();
  return timingSafeEqual(a, b);
}
