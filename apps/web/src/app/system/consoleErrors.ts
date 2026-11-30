/**
 * Error copy and the admin-retry hook shared by the Control, Peers, Gate,
 * Grants and Register pages.
 *
 * None of those routes need X-OpenVault-Admin today, but a 401 must still read
 * as "paste the admin token" (with AdminAccessBar) rather than the raw
 * "unauthorized" the backend sends.
 */

import { useCallback, useRef, useState } from "react";
import { isApiError } from "@/lib/api/client";

export const ADMIN_RETRY = "Needs admin access. Paste the admin token above and it will retry.";

export function deniedAdmin(err: unknown): boolean {
  return isApiError(err) && err.status === 401;
}

export function wasAborted(err: unknown): boolean {
  return isApiError(err) && err.kind === "aborted";
}

/**
 * One line a person can act on. `what` names the action ("Loading peers").
 * Callers handle route-specific statuses (a grant's wrong code, say) first.
 */
export function friendlyError(err: unknown, what: string): string {
  if (!isApiError(err)) return `${what} failed. Try again.`;
  if (err.status === 401) return ADMIN_RETRY;
  if (err.kind === "timeout") return `${what} took too long. Try again in a moment.`;
  if (err.kind === "network" || (err.status >= 500 && typeof err.body !== "object")) {
    return "OpenVault is not answering. Check that it is running, then try again.";
  }
  if (err.status === 403) {
    return `${what} only works on the vault machine. Open this console at 127.0.0.1 there.`;
  }
  const detail = err.message.trim().replace(/\.$/, "");
  return detail ? `${what} failed: ${detail}. Try again.` : `${what} failed. Try again.`;
}

/** Same flow as the Keys page: show AdminAccessBar on a 401, re-run the action once saved. */
export function useAdminRetry(): {
  needsAdmin: boolean;
  requestAdmin: (retry?: () => void) => void;
  onAdminSaved: () => void;
  dismissAdmin: () => void;
} {
  const [needsAdmin, setNeedsAdmin] = useState(false);
  const retryRef = useRef<(() => void) | null>(null);

  const requestAdmin = useCallback((retry?: () => void) => {
    retryRef.current = retry ?? null;
    setNeedsAdmin(true);
  }, []);

  const onAdminSaved = useCallback(() => {
    setNeedsAdmin(false);
    const retry = retryRef.current;
    retryRef.current = null;
    retry?.();
  }, []);

  const dismissAdmin = useCallback(() => {
    retryRef.current = null;
    setNeedsAdmin(false);
  }, []);

  return { needsAdmin, requestAdmin, onAdminSaved, dismissAdmin };
}

/** "in 12 min" / "in under a minute" / "now". Times are Unix seconds. */
export function expiresIn(expiresAt: number | null | undefined, nowMs: number): string {
  if (typeof expiresAt !== "number") return "";
  const mins = Math.floor((expiresAt * 1000 - nowMs) / 60_000);
  if (mins < 0) return "expired";
  if (mins === 0) return "expires in under a minute";
  return `expires in ${mins} min`;
}
