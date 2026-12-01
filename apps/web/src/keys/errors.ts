import { isApiError, type ApiError } from "../lib/api/client.ts";
import {
  ADMIN_REQUIRED,
  ADMIN_REQUIRED_HERE,
  LOOPBACK_ONLY,
  NOT_RESPONDING,
  SITE_PASSWORD_HINT,
  VAULT_LOCKED_RETRY,
  WRONG_PASSPHRASE,
} from "./copy.ts";

const LOOPBACK_PAGE_HOSTS: ReadonlySet<string> = new Set([
  "127.0.0.1",
  "localhost",
  "[::1]",
  "::1",
]);

/** True when this page is open on the console of the computer OpenVault runs on. */
function onLoopbackPage(): boolean {
  if (typeof window === "undefined") return false;
  const host = window.location?.hostname ?? "";
  return LOOPBACK_PAGE_HOSTS.has(host.toLowerCase());
}

/** What to do about a 401 from the admin guard, worded for where the page is open. */
export function adminRequiredMessage(): string {
  return onLoopbackPage() ? ADMIN_REQUIRED_HERE : ADMIN_REQUIRED;
}

/** The admin guard answers `{error: {message: "unauthorized"}}`; a handler 401 carries its own detail. */
function isGuardRefusal(err: ApiError): boolean {
  return err.status === 401 && err.message.trim().toLowerCase() === "unauthorized";
}

/** True when the admin guard refused the call: this browser needs to sign in. */
export function isSignInRefusal(err: unknown): boolean {
  return isApiError(err) && isGuardRefusal(err);
}

/** Plain sentence for failures every vault and key action shares, or "" if none fits. */
function commonError(err: ApiError): string {
  if (err.kind === "network" || err.kind === "timeout") return NOT_RESPONDING;
  if (err.status === 403 && /loopback/i.test(err.message)) return LOOPBACK_ONLY;
  if (err.status === 403 && /sealed/i.test(err.message)) return VAULT_LOCKED_RETRY;
  return "";
}

/** Message for a failed key save or Cortex key issue. A 401 says what to do next. */
export function keyActionError(err: unknown, fallback: string): string {
  if (!isApiError(err)) return fallback;
  if (err.status === 401) return adminRequiredMessage();
  const common = commonError(err);
  if (common) return common;
  if (err.status === 400 && err.message.includes("/api/secrets/passwords")) {
    return SITE_PASSWORD_HINT;
  }
  if (err.kind !== "http" || err.status === 422) return fallback;
  return err.message || fallback;
}

/**
 * Message for a failed lock, unlock, passphrase, backup or passkey action.
 * Server details there are crypto internals, so anything unmapped uses `fallback`.
 * With `unlocking`, a 401 that is not the admin guard means a wrong passphrase.
 */
export function vaultActionError(
  err: unknown,
  fallback: string,
  opts: { unlocking?: boolean } = {},
): string {
  if (!isApiError(err)) return fallback;
  if (opts.unlocking && err.status === 401 && !isGuardRefusal(err)) return WRONG_PASSPHRASE;
  if (err.status === 401) return adminRequiredMessage();
  return commonError(err) || fallback;
}
