"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { ChevronRight, RefreshCw } from "lucide-react";
import { apiGet, isApiError } from "@/lib/api/client";
import { Button } from "@/components/ui/button";
import { PageContainer } from "@/components/ui/PageContainer";
import { PageHeader } from "@/components/ui/PageHeader";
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

/** Requests last 15 minutes (TTL_S in app_grants.py); poll so new ones show up. */
const POLL_MS = 5_000;

function describeError(err: unknown): string {
  if (isApiError(err)) {
    if (err.status === 401) {
      return "OpenVault wants the admin key for this. Open the console on this computer, or paste the admin token on the Providers page.";
    }
    if (err.status === 403) {
      // app.py _require_loopback: the list only answers on this computer.
      return "OpenVault only shows app requests on the computer it runs on. Open the console on that computer.";
    }
    if (err.kind === "http" && typeof err.detail === "string" && err.detail.trim()) {
      return `OpenVault said: ${err.detail.trim()}. Press Try again.`;
    }
  }
  return "Could not load app requests. Make sure OpenVault is running, then press Try again.";
}

function expiresIn(expiresAt: number | undefined, now: number): string | null {
  if (typeof expiresAt !== "number" || !Number.isFinite(expiresAt)) return null;
  const ms = expiresAt * 1000 - now;
  if (ms <= 0) return "Expiring now";
  const min = Math.ceil(ms / 60_000);
  return min <= 1 ? "Expires in under a minute" : `Expires in ${min} min`;
}

export default function GrantListPage() {
  const [rows, setRows] = useState<GrantView[] | null>(null);
  const [error, setError] = useState("");
  const [now, setNow] = useState(() => Date.now());
  const [busy, setBusy] = useState(false);
  const inFlight = useRef<AbortController | null>(null);

  const load = useCallback(async () => {
    // One request at a time; a newer load replaces a slow one.
    inFlight.current?.abort();
    const ac = new AbortController();
    inFlight.current = ac;
    setBusy(true);
    try {
      const data = await apiGet<{ grants?: GrantView[] }>("/api/local/grants", {
        signal: ac.signal,
      });
      if (ac.signal.aborted) return;
      setRows(data.grants ?? []);
      setError("");
      setNow(Date.now());
    } catch (err) {
      // Unmount, StrictMode's double effect, or a newer load. Not a failure.
      if (ac.signal.aborted || (isApiError(err) && err.kind === "aborted")) return;
      setError(describeError(err));
    } finally {
      if (inFlight.current === ac) {
        inFlight.current = null;
        setBusy(false);
      }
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

  const loading = rows === null && !error;

  return (
    <PageContainer>
      <PageHeader
        title="App requests"
        description="Apps on this computer that asked for their own OpenVault key. Open a request, type the code the app shows, then approve or deny it."
      />

      <div className="max-w-2xl space-y-4">
        {error && (
          <WarningCallout
            tone="danger"
            title="Could not load app requests"
            description={error}
            actions={
              <Button size="sm" variant="outline" disabled={busy} onClick={() => void load()}>
                <RefreshCw className={cn("size-3.5", busy && "animate-spin")} />
                {busy ? "Trying…" : "Try again"}
              </Button>
            }
          />
        )}

        {loading && (
          <div data-glass className="rounded-2xl border border-border bg-card p-6">
            <p className="text-sm text-muted-foreground">Loading app requests…</p>
          </div>
        )}

        {rows !== null && rows.length === 0 && !error && (
          <div data-glass className="rounded-2xl border border-border bg-card p-6">
            <p className="text-sm font-medium text-foreground">No apps are waiting</p>
            <p className="mt-1 text-sm text-muted-foreground">
              When an app on this computer asks for a key, it shows up here within a few
              seconds. You can leave this page open.
            </p>
            <details className="mt-4 text-xs text-muted-foreground">
              <summary className="cursor-pointer select-none font-medium text-foreground/80 hover:text-foreground">
                Technical details
              </summary>
              <p className="mt-2">An app on this computer starts a request with:</p>
              <code className="mt-1 block break-all rounded-lg border border-border bg-background/60 px-3 py-2 font-mono text-foreground">
                openvault grant request --client MyApp
              </code>
            </details>
          </div>
        )}

        {rows !== null && rows.length > 0 && (
          <ul className="space-y-2">
            {rows.map((row) => {
              const expiry = expiresIn(row.expires_at, now);
              const showLabel = row.label && row.label !== row.client_name;
              return (
                <li key={row.grant_id}>
                  <Link
                    href={`/grant/${encodeURIComponent(row.grant_id)}`}
                    data-glass
                    className="flex items-center gap-3 rounded-2xl border border-border bg-card px-4 py-3 transition-colors hover:bg-accent/40"
                  >
                    <div className="min-w-0 flex-1">
                      <p className="truncate text-sm font-semibold text-foreground">
                        {row.client_name || "Unnamed app"}
                      </p>
                      {showLabel && (
                        <p className="truncate text-xs text-muted-foreground">{row.label}</p>
                      )}
                      <div className="mt-1.5 flex flex-wrap items-center gap-2 text-xs">
                        <span className="inline-flex items-center gap-1.5 rounded-full border border-warning-border bg-warning-bg px-2.5 py-0.5 font-medium text-warning">
                          <span aria-hidden className="size-1.5 rounded-full bg-warning" />
                          Waiting for you
                        </span>
                        {expiry && <span className="text-muted-foreground">{expiry}</span>}
                      </div>
                    </div>
                    <span className="hidden shrink-0 text-xs font-medium text-foreground/70 sm:inline">
                      Review
                    </span>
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
