/**
 * Plain-language messages for the vault page and its dialogs.
 *
 * The backend answers with terse details ("unauthorized", "vault is sealed;
 * POST /api/vault/unseal ...", "key not found"). These helpers turn the common
 * refusals into a sentence that says what to do next, so no raw status text
 * reaches the screen.
 */

import { isApiError } from "@/lib/api/client";

export const ADMIN_RETRY = "Needs admin access. Paste the admin token above and it will retry.";

export const REVEAL_TTL_MS = 15_000;

/** HTTP 401: this tab has no admin session for an admin-only route. */
export function deniedAdmin(err: unknown): boolean {
  return isApiError(err) && err.status === 401;
}

/** The caller cancelled (unmount or a newer load); not worth a message. */
export function wasAborted(err: unknown, signal?: AbortSignal): boolean {
  return Boolean(signal?.aborted) || (isApiError(err) && err.kind === "aborted");
}

/** First body field FastAPI's validation refused, from its `loc` path. */
function rejectedField(detail: unknown): string {
  if (!Array.isArray(detail)) return "";
  for (const item of detail) {
    const loc = item && typeof item === "object" ? (item as { loc?: unknown }).loc : undefined;
    if (Array.isArray(loc) && loc[0] === "body" && typeof loc[1] === "string") return loc[1];
  }
  return "";
}

export function explainVaultError(err: unknown, fallback: string): string {
  if (!isApiError(err)) {
    return err instanceof Error && err.message ? err.message : fallback;
  }
  if (err.status === 401) return "This needs admin access. Paste the admin token, then try again.";
  if (err.status === 403 && /sealed/i.test(err.message)) {
    return "The vault is sealed. Unseal it, then try again.";
  }
  if (err.status === 403 && /loopback/i.test(err.message)) {
    return "That only works on the computer running OpenVault.";
  }
  if (err.status === 404) return "That item no longer exists. The list has been refreshed.";
  if (err.status === 400 && /site passwords go to/i.test(err.message)) {
    return "That looks like a website password, not an API key. Save it under Site passwords & cards.";
  }
  if (err.status === 422 && rejectedField(err.detail) === "provider") {
    return "OpenVault cannot store keys for this provider yet. Pick another provider.";
  }
  if (err.status === 428) return "Revealing needs a direct click. Try the button again.";
  if (err.kind === "network") {
    return "Could not reach OpenVault. Check that it is running, then try again.";
  }
  if (err.kind === "timeout") return "OpenVault took too long to answer. Try again in a moment.";
  if (err.kind === "aborted") return fallback;
  return err.message || fallback;
}

/** Relative time from epoch seconds, as the backend stores precheck times. */
export function formatAgo(epochSeconds: number | null | undefined, now: number = Date.now()): string {
  if (epochSeconds == null || !Number.isFinite(epochSeconds) || epochSeconds <= 0) return "Never";
  const sec = Math.max(0, Math.round(now / 1000 - epochSeconds));
  if (sec < 45) return "Just now";
  const min = Math.round(sec / 60);
  if (min < 60) return `${min} min ago`;
  const hr = Math.round(min / 60);
  if (hr < 24) return `${hr} h ago`;
  const day = Math.round(hr / 24);
  if (day < 30) return `${day} d ago`;
  return new Date(epochSeconds * 1000).toLocaleDateString();
}

export function formatWhen(epochSeconds: number | null | undefined): string {
  if (epochSeconds == null || !Number.isFinite(epochSeconds) || epochSeconds <= 0) return "";
  return new Date(epochSeconds * 1000).toLocaleString();
}
