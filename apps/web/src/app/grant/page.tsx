"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { ChevronRight, RefreshCw } from "lucide-react";
import { apiGet, isApiError } from "@/lib/api/client";
import { adminRequiredMessage } from "@/keys/errors";
import { AdminRequiredNotice } from "@/components/shared/AdminRequiredNotice";
import { TechnicalDetails } from "@/components/shared/TechnicalDetails";
import { Button } from "@/components/ui/button";
import { PageContainer } from "@/components/ui/PageContainer";
import { PageHeader } from "@/components/ui/PageHeader";
import { StatusBadge } from "@/components/ui/StatusBadge";
import { WarningCallout } from "@/components/ui/WarningCallout";
import { cn } from "@/lib/utils";

// No user_code: the list is readable by anything on loopback, and the code is
// the one thing that must not be. See the note in grant/[id]/page.tsx.
type GrantView = {
  grant_id: string;
  client_name: string;
  label?: string;
  status: string;
  expires_at?: number;
};

type LoadError = { text: string; detail?: string; signIn?: boolean };

/** Requests last 15 minutes (TTL_S in app_grants.py); poll so new ones show up. */
const POLL_MS = 5_000;

function describeError(err: unknown): LoadError {
  if (isApiError(err)) {
    if (err.status === 401) return { text: adminRequiredMessage(), signIn: true };
    if (err.status === 403) {
      // app.py _require_loopback: the list only answers on this computer.
      return { text: "Open the console on the computer that runs OpenVault." };
    }
    if (err.kind === "http" && typeof err.detail === "string" && err.detail.trim()) {
      return { text: "OpenVault refused the request. Try again.", detail: err.detail.trim() };
    }
  }
  return { text: "OpenVault is not answering. Check it is running, then try again." };
}

function expiresIn(expiresAt: number | undefined, now: number): string | null {
  if (typeof expiresAt !== "number" || !Number.isFinite(expiresAt)) return null;
  const ms = expiresAt * 1000 - now;
  if (ms <= 0) return "Expiring now";
  const min = Math.ceil(ms / 60_000);
  return min <= 1 ? "Under a minute left" : `${min} min left`;
}

export default function GrantListPage() {
  const [rows, setRows] = useState<GrantView[] | null>(null);
  const [error, setError] = useState<LoadError | null>(null);
  const [now, setNow] = useState(() => Date.now());
  // Only a check the user asked for shows "Checking…"; the 5 s poll stays quiet.
  const [checking, setChecking] = useState(false);
  const inFlight = useRef<AbortController | null>(null);

  const load = useCallback(async () => {
    // One request at a time; a newer load replaces a slow one.
    inFlight.current?.abort();
    const ac = new AbortController();
    inFlight.current = ac;
    try {
      const data = await apiGet<{ grants?: GrantView[] }>("/api/local/grants", {
        signal: ac.signal,
      });
      if (ac.signal.aborted) return;
      setRows(data.grants ?? []);
      setError(null);
      setNow(Date.now());
    } catch (err) {
      // Unmount, StrictMode's double effect, or a newer load. Not a failure.
      if (ac.signal.aborted || (isApiError(err) && err.kind === "aborted")) return;
      setError(describeError(err));
    } finally {
      if (inFlight.current === ac) inFlight.current = null;
    }
  }, []);

  useEffect(() => {
    void load();
    const timer = setInterval(() => {
      if (typeof document !== "undefined" && document.visibilityState !== "visible") return;
      if (inFlight.current) return;
      void load();
    }, POLL_MS);
    const onVisible = () => {
      if (document.visibilityState === "visible") void load();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
      inFlight.current?.abort();
      inFlight.current = null;
    };
  }, [load]);

  const checkNow = useCallback(async () => {
    setChecking(true);
    try {
      await load();
    } finally {
      setChecking(false);
    }
  }, [load]);

  const loading = rows === null && !error;
  const empty = rows !== null && rows.length === 0 && !error;
  const checkButton = (label: string) => (
    <Button size="sm" variant="outline" disabled={checking} onClick={() => void checkNow()}>
      <RefreshCw aria-hidden className={cn(checking && "animate-spin")} />
      {checking ? "Checking…" : label}
    </Button>
  );

  return (
    <PageContainer>
      <PageHeader title="App requests" description="Apps on this computer that want their own key." />

      <div className="max-w-2xl space-y-4">
        {error?.signIn && (
          <AdminRequiredNotice
            title="Sign in to see app requests"
            message={error.text}
            onSignedIn={() => void checkNow()}
            onRetry={() => void checkNow()}
          />
        )}

        <div aria-live="polite" className="empty:hidden">
          {error && !error.signIn && (
            <WarningCallout
              tone="danger"
              title="Could not load requests"
              description={error.text}
              actions={checkButton("Try again")}
            >
              {error.detail ? (
                <TechnicalDetails className="mt-2" rows={[["Server said", error.detail]]} />
              ) : null}
            </WarningCallout>
          )}
          {loading && <p className="text-sm text-muted-foreground">Loading…</p>}
          {empty && (
            <p className="text-sm text-muted-foreground">
              No apps are waiting. New requests show up here on their own.
            </p>
          )}
        </div>

        {empty && (
          <div className="space-y-3">
            {checkButton("Check now")}
            <TechnicalDetails summary="How an app asks">
              <code className="block break-all rounded-lg border border-border bg-background/60 px-3 py-2 font-mono text-foreground">
                openvault grant request --client MyApp
              </code>
            </TechnicalDetails>
          </div>
        )}

        {rows !== null && rows.length > 0 && (
          <ul className="divide-y divide-border overflow-hidden rounded-2xl border border-border bg-card" data-glass>
            {rows.map((row) => {
              const expiry = expiresIn(row.expires_at, now);
              const name = row.client_name || "Unnamed app";
              const showLabel = row.label && row.label !== row.client_name;
              return (
                <li key={row.grant_id}>
                  <Link
                    href={`/grant/${encodeURIComponent(row.grant_id)}`}
                    className="flex items-center gap-3 px-4 py-3 transition-colors hover:bg-accent/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40"
                  >
                    <div className="min-w-0 flex-1">
                      <p className="truncate text-sm font-semibold text-foreground">{name}</p>
                      {showLabel && (
                        <p className="truncate text-xs text-muted-foreground">{row.label}</p>
                      )}
                    </div>
                    {expiry && (
                      <span className="shrink-0 text-xs text-muted-foreground">
                        {expiry}
                      </span>
                    )}
                    <StatusBadge tone="warning">Waiting</StatusBadge>
                    <ChevronRight aria-hidden className="size-4 shrink-0 text-muted-foreground" />
                  </Link>
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </PageContainer>
  );
}
