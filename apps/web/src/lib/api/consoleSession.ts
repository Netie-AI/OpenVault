/**
 * This browser's console sign-in (server side: server/authz/consoleSession.ts).
 *
 * The cookie is HttpOnly, so the page never sees it. The page can only ask
 * whether it is signed in, sign in by sending the pasted admin token once, and
 * sign out. The pasted token is sent in a POST body, never in a URL, and is
 * not kept after the request.
 */

export const CONSOLE_SESSION_URL = "/console/session";
export const CONSOLE_SIGNIN_URL = "/console/login";
export const CONSOLE_SIGNOUT_URL = "/console/logout";

/** Script that signs this computer's browser in without pasting. */
export const CONSOLE_SIGNIN_SCRIPT = "scripts\\windows\\Open-OpenVaultConsole.ps1";

export interface ConsoleSessionState {
  signedIn: boolean;
  /** False when OpenVault has not written its admin token file yet. */
  ready: boolean;
}

export type ConsoleSignInResult = { ok: true } | { ok: false; message: string };

const LOOPBACK_PAGE_HOSTS: ReadonlySet<string> = new Set([
  "127.0.0.1",
  "localhost",
  "[::1]",
  "::1",
]);

/** True when this page is open on this computer's console address. */
export function onLoopbackConsole(): boolean {
  if (typeof window === "undefined") return false;
  return LOOPBACK_PAGE_HOSTS.has((window.location?.hostname ?? "").toLowerCase());
}

/** Plain sentence for a refused sign-in. */
export function signInErrorText(status: number): string {
  switch (status) {
    case 401:
      return "That admin token is not right. Copy it again from the admin_token file, then retry.";
    case 403:
      return "Sign-in only works in a browser on the computer that runs OpenVault, at 127.0.0.1 or localhost.";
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

export async function fetchConsoleSession(
  signal?: AbortSignal,
): Promise<ConsoleSessionState | null> {
  try {
    const res = await fetch(CONSOLE_SESSION_URL, { cache: "no-store", signal });
    if (!res.ok) return null;
    return parseConsoleSession(await res.json());
  } catch {
    return null;
  }
}

export async function signInConsole(token: string): Promise<ConsoleSignInResult> {
  const pasted = token.trim();
  if (!pasted) return { ok: false, message: "Paste the admin token first." };
  try {
    const res = await fetch(CONSOLE_SIGNIN_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ token: pasted }),
      cache: "no-store",
    });
    return res.ok ? { ok: true } : { ok: false, message: signInErrorText(res.status) };
  } catch {
    return {
      ok: false,
      message: "Could not reach the console. Check that OpenVault is running, then try again.",
    };
  }
}

export async function signOutConsole(): Promise<boolean> {
  try {
    const res = await fetch(CONSOLE_SIGNOUT_URL, { method: "POST", cache: "no-store" });
    return res.ok;
  } catch {
    return false;
  }
}
