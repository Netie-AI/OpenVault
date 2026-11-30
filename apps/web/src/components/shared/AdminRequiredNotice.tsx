"use client";

import type { ReactNode } from "react";
import Link from "next/link";
import { KeyRound, RefreshCw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

/** Default wording for a 401 from an action that needs the admin token. */
export const ADMIN_REQUIRED_TITLE = "This needs the admin token";
export const ADMIN_REQUIRED_TEXT =
  "Open OpenVault on the computer that runs it, or paste the admin token on the Providers page, then try again.";

export interface AdminRequiredNoticeProps {
  /** Short headline. Defaults to "This needs the admin token". */
  title?: string;
  /** What to do. Defaults to the shared sentence above. */
  message?: ReactNode;
  /** Shows a "Try again" button that calls this. */
  onRetry?: () => void;
  /** Hide the "Open Providers" link, e.g. on the Providers page itself. */
  hideProvidersLink?: boolean;
  className?: string;
}

/**
 * Shown when OpenVault answered 401 because the action needs the admin token.
 * UI only: it explains the fix and links to the Providers page, where the
 * token is pasted. It does not sign anyone in.
 */
export function AdminRequiredNotice({
  title = ADMIN_REQUIRED_TITLE,
  message = ADMIN_REQUIRED_TEXT,
  onRetry,
  hideProvidersLink = false,
  className,
}: AdminRequiredNoticeProps) {
  return (
    <div
      role="status"
      className={cn(
        "flex items-start gap-3 rounded-xl border border-warning-border bg-warning-bg p-4",
        className,
      )}
    >
      <KeyRound className="mt-0.5 size-4 shrink-0 text-warning" aria-hidden="true" />
      <div className="min-w-0 flex-1">
        <p className="text-sm font-medium text-foreground">{title}</p>
        <div className="mt-0.5 text-sm leading-relaxed text-foreground/80">{message}</div>
        <p className="mt-1 text-xs text-muted-foreground">
          The token is in the file named admin_token in your OpenVault data folder.
        </p>
        {(!hideProvidersLink || onRetry) && (
          <div className="mt-3 flex flex-wrap items-center gap-2">
            {!hideProvidersLink && (
              <Button asChild size="sm">
                <Link href="/providers">
                  <KeyRound aria-hidden="true" />
                  Open Providers
                </Link>
              </Button>
            )}
            {onRetry && (
              <Button size="sm" variant="outline" onClick={onRetry}>
                <RefreshCw aria-hidden="true" />
                Try again
              </Button>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

export default AdminRequiredNotice;
