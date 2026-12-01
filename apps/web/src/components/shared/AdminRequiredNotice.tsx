"use client";

import { useEffect, useState, type ReactNode } from "react";
import Link from "next/link";
import { ExternalLink, KeyRound, RefreshCw } from "lucide-react";
import { ConsoleSignIn } from "@/components/shared/ConsoleSignIn";
import { Button } from "@/components/ui/button";
import { LOCAL_CONSOLE_URL } from "@/keys/copy";
import { consolePlace, signInHostUrl, type ConsolePlace } from "@/lib/api/consoleSession";
import { cn } from "@/lib/utils";

/** Default wording for a 401 from an action that needs a signed-in browser. */
export const ADMIN_REQUIRED_TITLE = "Sign in this browser to do this";
export const ADMIN_REQUIRED_TEXT =
  "OpenVault only lets a signed-in browser on this computer change keys, passwords and cards. " +
  "You sign in once.";
/** Shown on localhost or [::1]: sign-in lives on 127.0.0.1 only. */
export const ADMIN_REQUIRED_OTHER_LOCAL_TEXT =
  "Sign-in works at http://127.0.0.1, not at localhost. Open this page there and sign in once.";
/** Shown when the page is open from another device or address. */
export const ADMIN_REQUIRED_REMOTE_TEXT =
  `Open the console on the computer that runs OpenVault, at ${LOCAL_CONSOLE_URL}, and sign in ` +
  "there. From here, you can paste the admin token on the Providers page for this tab only.";

export interface AdminRequiredNoticeProps {
  /** Short headline. Defaults to "Sign in this browser to do this". */
  title?: string;
  /** What is blocked. Defaults to the shared sentence above. */
  message?: ReactNode;
  /** Runs after a good sign-in. Defaults to reloading the page. */
  onSignedIn?: () => void;
  /** Shows a "Try again" button that calls this. */
  onRetry?: () => void;
  className?: string;
}

/**
 * Shown when this browser is not signed in. On http://127.0.0.1 it offers the
 * one-time sign-in in place. On localhost it links to the same page on
 * 127.0.0.1. From another address sign-in is refused, so it says where to go.
 */
export function AdminRequiredNotice({
  title = ADMIN_REQUIRED_TITLE,
  message = ADMIN_REQUIRED_TEXT,
  onSignedIn,
  onRetry,
  className,
}: AdminRequiredNoticeProps) {
  // Read the address after mount so the server and first client render match.
  const [place, setPlace] = useState<ConsolePlace | null>(null);
  const [hereUrl, setHereUrl] = useState("");
  useEffect(() => {
    setPlace(consolePlace());
    setHereUrl(signInHostUrl());
  }, []);
  if (!place) return null;

  const text =
    place === "signin-host"
      ? message
      : place === "other-local"
        ? ADMIN_REQUIRED_OTHER_LOCAL_TEXT
        : ADMIN_REQUIRED_REMOTE_TEXT;

  return (
    <div
      data-glass
      role="status"
      className={cn(
        "flex items-start gap-3 rounded-2xl border border-warning-border bg-warning-bg p-4",
        className,
      )}
    >
      <KeyRound className="mt-0.5 size-4 shrink-0 text-warning" aria-hidden="true" />
      <div className="min-w-0 flex-1">
        <p className="text-sm font-medium text-foreground">{title}</p>
        <div className="mt-0.5 text-sm leading-relaxed text-foreground/80">{text}</div>
        {place === "signin-host" ? <ConsoleSignIn onSignedIn={onSignedIn} className="mt-3" /> : null}
        {place !== "signin-host" || onRetry ? (
          <div className="mt-3 flex flex-wrap items-center gap-2">
            {place === "other-local" ? (
              <Button asChild size="sm">
                <a href={hereUrl}>
                  <ExternalLink aria-hidden="true" />
                  Open on 127.0.0.1
                </a>
              </Button>
            ) : null}
            {place === "remote" ? (
              <Button asChild size="sm" variant="outline">
                <Link href="/providers">Open Providers</Link>
              </Button>
            ) : null}
            {onRetry ? (
              <Button size="sm" variant="outline" onClick={onRetry}>
                <RefreshCw aria-hidden="true" />
                Try again
              </Button>
            ) : null}
          </div>
        ) : null}
      </div>
    </div>
  );
}

export default AdminRequiredNotice;
