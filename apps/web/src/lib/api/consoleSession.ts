/**
 * This browser's console sign-in (server side: server/authz/consoleSession.ts).
 *
 * A sign-in returns a session value. It is kept in localStorage, which the
 * browser scopes to this console's scheme, host and port, and sent as the
 * X-OpenVault-Console header on this console's own requests only. It is not a
 * cookie, because cookies go to every port on 127.0.0.1. It holds no secret:
 * it is a timestamp and a MAC, good for 30 days, and useless after the admin
 * token is rotated.
 *
 * The pasted admin token is sent once in a POST body, never in a URL, and is
 * not kept.
 */

import { clearAdminSession } from "./adminSession";

export const CONSOLE_SESSION_URL = "/console/session";
export const CONSOLE_SIGNIN_URL = "/console/login";
/** Page a sign-in link opens: `/signin#code=<code>&next=<path>`. */
export const CONSOLE_SIGNIN_PAGE = "/signin";
export const CONSOLE_SESSION_HEADER = "X-OpenVault-Console";
export const CONSOLE_SESSION_KEY = "openvault.console";
/** Fired on window when this tab signs in or out. */
export const CONSOLE_SESSION_EVENT = "openvault:console-session";

/** Script that opens the default browser already signed in. */
export const CONSOLE_SIGNIN_SCRIPT = "scripts\\windows\\Open-OpenVaultConsole.ps1";

/** Sign-in only works on this address (see server/authz/loopbackVaultAdmin.ts). */
export const SIGN_IN_HOST = "127.0.0.1";

const SESSION_SHAPE = /^\d{9,12}\.[0-9a-f]{64}$/;

export interface ConsoleSessionState {
  signedIn: boolean;
  /** False when OpenVault has not written its admin token file yet. */
  ready: boolean;
}

export type ConsoleSignInResult = { ok: true } | { ok: false; message: string };

/**
 * Where this page is open:
 * - `signin-host`: http://127.0.0.1:<port>, where sign-in works;
 * - `other-local`: localhost or [::1] on this computer; sign-in needs 127.0.0.1;
 * - `remote`: anything else; sign-in is refused.
 */
export type ConsolePlace = "signin-host" | "other-local" | "remote";

const OTHER_LOCAL_HOSTS: ReadonlySet<string> = new Set(["localhost", "[::1]", "::1"]);

export function consolePlace(): ConsolePlace {
  if (typeof window === "undefined") return "remote";
  const host = (window.location?.hostname ?? "").toLowerCase();
  if (host === SIGN_IN_HOST) return "signin-host";
  return OTHER_LOCAL_HOSTS.has(host) ? "other-local" : "remote";
}

/** True when this page is open on this computer (any loopback name). */
export function onLoopbackConsole(): boolean {
  return consolePlace() !== "remote";
}

/** This page's address with 127.0.0.1 as the host, for the "open it here" link. */
export function signInHostUrl(pathAndQuery?: string): string {
  if (typeof window === "undefined") return `http://${SIGN_IN_HOST}:3010/`;
  const { protocol, port, pathname, search, hash } = window.location;
  const rest = pathAndQuery ?? `${pathname}${search}${hash}`;
  return `${protocol}//${SIGN_IN_HOST}${port ? `:${port}` : ""}${rest}`;
}

function storage(): Storage | null {
  try {
    return typeof window !== "undefined" && window.localStorage ? window.localStorage : null;
  } catch {
    return null;
  }
}

function announce(): void {
  try {
    window.dispatchEvent(new Event(CONSOLE_SESSION_EVENT));
  } catch {
    /* no window */
  }
}

export function readConsoleSession(): string {
  try {
    const value = storage()?.getItem(CONSOLE_SESSION_KEY) ?? "";
    return SESSION_SHAPE.test(value) ? value : "";
  } catch {
    return "";
  }
}

function writeConsoleSession(value: string): boolean {
  if (!SESSION_SHAPE.test(value)) return false;
  try {
    const store = storage();
    if (!store) return false;
    store.setItem(CONSOLE_SESSION_KEY, value);
  } catch {
    return false;
  }
  announce();
  return true;
}

export function clearConsoleSession(): void {
  try {
    storage()?.removeItem(CONSOLE_SESSION_KEY);
  } catch {
    /* storage unavailable */
  }
  announce();
}

/**
 * The session header for a request to this console. Only for a same-origin
 * path ("/..."), never a full URL or a protocol-relative one, so the value
 * cannot be sent anywhere else.
 */
export function consoleSessionHeaders(url: string): Record<string, string> {
  if (!url.startsWith("/") || url.startsWith("//")) return {};
  const value = readConsoleSession();
  return value ? { [CONSOLE_SESSION_HEADER]: value } : {};
}

/** Plain sentence for a refused sign-in. */
export function signInErrorText(status: number, viaLink = false): string {
  switch (status) {
    case 401:
      return viaLink
        ? "That sign-in link expired or is not right. A link works for 10 minutes. Run the script again, or paste the admin token below."
        : "That admin token is not right. Copy it again from the admin_token file, then retry.";
    case 403:
      return "Sign-in only works in a browser on the computer that runs OpenVault, at http://127.0.0.1.";
    case 503:
      return "OpenVault has not made its admin token yet. Start OpenVault once, then try again.";
    default:
      return "Could not sign in. Try again.";
  }
}

/** Reads `{signed_in, ready}`. Anything unexpected counts as signed out. */
export function parseConsoleSession(body: unknown): ConsoleSessionState {
  const row = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
  return { signedIn: row.signed_in === true, ready: row.ready === true };
}

/**
 * Ask the console whether this browser's stored session is still good. A
 * stored value the console no longer accepts (expired, or the admin token was
 * rotated) is removed.
 */
export async function fetchConsoleSession(
  signal?: AbortSignal,
): Promise<ConsoleSessionState | null> {
  try {
    const res = await fetch(CONSOLE_SESSION_URL, {
      cache: "no-store",
      signal,
      headers: consoleSessionHeaders(CONSOLE_SESSION_URL),
    });
    if (!res.ok) return null;
    const state = parseConsoleSession(await res.json());
    if (!state.signedIn && readConsoleSession()) clearConsoleSession();
    return state;
  } catch {
    return null;
  }
}

async function postSignIn(
  body: { token: string } | { code: string },
  viaLink: boolean,
): Promise<ConsoleSignInResult> {
  try {
    const res = await fetch(CONSOLE_SIGNIN_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      cache: "no-store",
    });
    if (!res.ok) return { ok: false, message: signInErrorText(res.status, viaLink) };
    const data = (await res.json().catch(() => null)) as { session?: unknown } | null;
    const session = typeof data?.session === "string" ? data.session : "";
    if (!writeConsoleSession(session)) {
      return {
        ok: false,
        message: "Signed in, but this browser could not save it. Allow site storage, then try again.",
      };
    }
    return { ok: true };
  } catch {
    return {
      ok: false,
      message: "Could not reach the console. Check that OpenVault is running, then try again.",
    };
  }
}

/** Sign in by pasting the admin token once. */
export async function signInConsole(token: string): Promise<ConsoleSignInResult> {
  const pasted = token.trim();
  if (!pasted) return { ok: false, message: "Paste the admin token first." };
  return postSignIn({ token: pasted }, false);
}

/** Sign in with the code from a sign-in link. */
export async function signInWithCode(code: string): Promise<ConsoleSignInResult> {
  if (!code) return { ok: false, message: signInErrorText(401, true) };
  return postSignIn({ code }, true);
}

/** Sign this browser out: drop the session and any admin token pasted in this tab. */
export function signOutConsole(): void {
  clearConsoleSession();
  clearAdminSession();
}

/**
 * Where to go after a sign-in link: a path on this console only. Anything that
 * resolves to another origin, a protocol-relative path, or the sign-in page
 * itself becomes "/".
 */
export function safeNextPath(raw: string | null | undefined, origin: string): string {
  if (!raw || !raw.startsWith("/")) return "/";
  let url: URL;
  try {
    url = new URL(raw, origin);
  } catch {
    return "/";
  }
  if (url.origin !== origin) return "/";
  if (url.pathname.startsWith("//")) return "/";
  if (url.pathname === CONSOLE_SIGNIN_PAGE || url.pathname.startsWith(`${CONSOLE_SIGNIN_PAGE}/`)) {
    return "/";
  }
  return `${url.pathname}${url.search}${url.hash}`;
}
