/**
 * Shared by /grant and /grant/[id].
 *
 * No user_code anywhere here on purpose. The API only returns the code to the
 * app that asked for the grant; the human reads it off that app's screen and
 * types it in. If the console could display it, any other local process could
 * read it back off the same endpoint and approve its own grant (KB A-0009).
 */

import { apiPost, isApiError } from "@/lib/api/client";
import type { Tone } from "@/components/ui/Panel";
import { friendlyError } from "@/app/system/consoleErrors";

export type GrantView = {
  grant_id: string;
  client_name: string;
  label?: string;
  status: string;
  created_at?: number;
  expires_at?: number;
};

/** Mirrors MAX_CODE_ATTEMPTS in OpenMW app_grants.py. */
export const MAX_CODE_TRIES = 5;

export function grantBadge(status: string | undefined): { label: string; tone: Tone } {
  switch (status) {
    case "pending":
      return { label: "Waiting for code", tone: "warn" };
    case "ready":
      return { label: "Approved", tone: "ok" };
    case "delivered":
      return { label: "Key delivered", tone: "ok" };
    case "denied":
      return { label: "Denied", tone: "error" };
    case "expired":
      return { label: "Expired", tone: "neutral" };
    default:
      return { label: status || "Unknown", tone: "neutral" };
  }
}

export function decideGrant(grantId: string, approve: boolean, code: string): Promise<GrantView> {
  return apiPost<GrantView>(`/api/local/grants/${encodeURIComponent(grantId)}/decide`, {
    approve,
    user_code: code.trim(),
  });
}

/**
 * The backend refuses a wrong code with 403 "pairing code does not match". The
 * loopback guard and the console's origin check also answer 403, so the status
 * alone does not mean the code was wrong.
 */
export function isWrongCode(err: unknown): boolean {
  return isApiError(err) && err.status === 403 && /pairing code/i.test(err.message);
}

/** What went wrong with an Approve or Deny, and what to do about it. */
export function decideError(err: unknown, approve: boolean, app: string): string {
  if (isApiError(err)) {
    if (isWrongCode(err)) {
      return `That code does not match what ${app} shows. Check it and try again. ${MAX_CODE_TRIES} wrong tries cancel the request.`;
    }
    if (err.status === 404) return "This request is gone. It may have expired. Refresh the list.";
    if (err.status === 400) {
      return /expired/i.test(err.message)
        ? `This request expired. Ask ${app} to start a new one.`
        : "This request was already approved or denied. Refresh to see where it stands.";
    }
  }
  return friendlyError(err, approve ? "Approving" : "Denying");
}

/** Codes are short and case-insensitive; uppercase reads like what the app prints. */
export function normalizeCode(raw: string): string {
  return raw.replace(/\s+/g, "").toUpperCase().slice(0, 12);
}
