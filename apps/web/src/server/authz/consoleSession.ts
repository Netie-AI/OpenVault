/**
 * Console sign-in for the localhost console (founder decision 2026-11-30).
 *
 * The loopback attach gives the console page the local admin token for every
 * console admin action, reveal included. Origin and Sec-Fetch-Site prove the
 * page is the console against other web pages, but any non-browser client
 * (another OS user on this machine, a WSL or container process with localhost
 * forwarding) can set those headers. So console admin routes also need this
 * session cookie, which only a browser that signed in holds.
 *
 * A browser signs in once, either by opening a short-lived sign-in link that a
 * process able to read the admin file computes (scripts/windows/
 * Open-OpenVaultConsole.ps1), or by pasting the admin token once. The cookie
 * is HttpOnly, SameSite=Strict and host-only. Its value is a timestamp plus
 * HMAC-SHA256(admin token, purpose + timestamp), so it carries no secret,
 * nobody without the admin file can mint one, and rotating the admin token
 * signs every browser out. Cookies are shared across ports on one host, so the
 * attach still requires the Origin / Sec-Fetch-Site proof as well.
 */

import { createHmac, timingSafeEqual } from "node:crypto";

export const CONSOLE_SESSION_COOKIE = "ov_console";

/** Sign-in and sign-out live under this prefix; the middleware handles them. */
export const CONSOLE_SIGNIN_PATH = "/console/login";
export const CONSOLE_SIGNOUT_PATH = "/console/logout";
export const CONSOLE_SESSION_PATH = "/console/session";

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
  const m = STAMPED.exec(value.trim());
  if (!m) return false;
  const ts = Number(m[1]);
  if (!Number.isSafeInteger(ts)) return false;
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

/** Set-Cookie attributes. Host-only (no Domain), whole console, not readable by scripts. */
export function sessionCookieAttributes(maxAgeS: number = SESSION_TTL_S): {
  httpOnly: true;
  sameSite: "strict";
  path: "/";
  maxAge: number;
  secure: false;
} {
  return { httpOnly: true, sameSite: "strict", path: "/", maxAge: maxAgeS, secure: false };
}
