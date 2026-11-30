"use client";

/**
 * One app grant: type the code the app shows, then Approve or Deny.
 * The token goes to that app, never into this page (see ../grantShared.ts for
 * why the code is not displayed here either, KB A-0009).
 */

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { useParams } from "next/navigation";
import { ArrowLeft, Ban, CircleCheck, Clock, SearchX } from "lucide-react";
import { apiGet, isApiError } from "@/lib/api/client";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { PageContainer } from "@/components/ui/PageContainer";
import { PageHeader } from "@/components/ui/PageHeader";
import { EmptyState, Notice, Panel, StatusBadge, StatusBar } from "@/components/ui/Panel";
import { AdminAccessBar } from "@/app/keys/AdminAccessBar";
import {
  deniedAdmin,
  expiresIn,
  friendlyError,
  useAdminRetry,
  wasAborted,
} from "@/app/system/consoleErrors";
import {
  decideError,
  decideGrant,
  grantBadge,
  isWrongCode,
  normalizeCode,
  type GrantView,
} from "../grantShared";

export default function GrantDecidePage() {
  const params = useParams<{ id: string }>();
  const id = String(params?.id || "");
  const [row, setRow] = useState<GrantView | null>(null);
  const [loading, setLoading] = useState(true);
  const [missing, setMissing] = useState(false);
  const [code, setCode] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState<"approve" | "deny" | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const { needsAdmin, requestAdmin, onAdminSaved, dismissAdmin } = useAdminRetry();

  const load = useCallback(
    async (signal?: AbortSignal, keepError = false): Promise<void> => {
      if (!id) return;
      setLoading(true);
      try {
        const data = await apiGet<GrantView>(`/api/local/grants/${encodeURIComponent(id)}`, { signal });
        setRow(data);
        setMissing(false);
        if (!keepError) setError("");
        setNow(Date.now());
      } catch (err) {
        if (wasAborted(err)) return;
        if (isApiError(err) && err.status === 404) {
          setRow(null);
          setMissing(true);
          setError("");
        } else {
          if (deniedAdmin(err)) requestAdmin(() => void load());
          setError(friendlyError(err, "Reading this request"));
        }
      } finally {
        if (!signal?.aborted) setLoading(false);
      }
    },
    [id, requestAdmin],
  );

  useEffect(() => {
    const ac = new AbortController();
    void load(ac.signal);
    return () => ac.abort();
  }, [load]);

  async function decide(approve: boolean) {
    if (!row) return;
    setBusy(approve ? "approve" : "deny");
    setError("");
    try {
      const data = await decideGrant(id, approve, code);
      setRow(data);
      setCode("");
    } catch (err) {
      if (deniedAdmin(err)) requestAdmin(() => void decide(approve));
      const appName = row.client_name || "the app";
      setError(decideError(err, approve, appName));
      if (isWrongCode(err)) {
        // A wrong code counts toward the limit; the last one cancels the request.
        try {
          const fresh = await apiGet<GrantView>(`/api/local/grants/${encodeURIComponent(id)}`);
          setRow(fresh);
          setNow(Date.now());
          if (fresh.status !== "pending") {
            setError(`Too many wrong codes. This request was cancelled. Ask ${appName} to start a new one.`);
          }
        } catch {
          void load(undefined, true);
        }
      } else {
        void load(undefined, true);
      }
    } finally {
      setBusy(null);
    }
  }

  const app = row?.client_name || "This app";
  const pending = row?.status === "pending";
  const armed = pending && code.trim().length > 0;
  const badge = grantBadge(row?.status);
  const expiry = pending ? expiresIn(row?.expires_at, now) : "";

  return (
    <PageContainer>
      <PageHeader
        title="Approve app"
        description="A local app asked for an OpenVault key. The token goes to that app, not into this page."
        actions={
          <Button asChild variant="outline" size="sm">
            <Link href="/grant">
              <ArrowLeft />
              All requests
            </Link>
          </Button>
        }
      />

      {needsAdmin ? (
        <div className="max-w-4xl">
          <AdminAccessBar onSaved={onAdminSaved} onDismiss={dismissAdmin} />
        </div>
      ) : null}

      <div className="max-w-4xl space-y-6">

        {loading && !row && !missing ? (
          <Panel>
            <p className="text-sm text-muted-foreground">Loading this request...</p>
          </Panel>
        ) : null}

        {missing ? (
          <EmptyState
            icon={<SearchX />}
            title="This request is gone"
            description="It may have expired or been answered already. Ask the app to start a new one."
            action={
              <Button asChild size="sm">
                <Link href="/grant">See all requests</Link>
              </Button>
            }
          />
        ) : null}

        {!row && !missing && !loading && error ? (
          <StatusBar
            tone="error"
            icon={<SearchX />}
            title="Could not read this request"
            detail={error}
            actions={
              <Button size="sm" variant="outline" onClick={() => void load()}>
                Try again
              </Button>
            }
          />
        ) : null}

        {row ? (
          <Panel
            testId="grant-decide"
            title={row.client_name}
            description={
              [row.label && row.label !== row.client_name ? row.label : "", "Asked for an OpenVault key", expiry]
                .filter(Boolean)
                .join(" · ")
            }
            actions={<StatusBadge tone={badge.tone}>{badge.label}</StatusBadge>}
          >
            {pending ? (
              <div className="space-y-3">
                <p className="text-sm text-muted-foreground">
                  Type the code {app} is showing. Only the app that asked knows it, so the code is what
                  says which app you are approving.
                </p>
                <div className="flex flex-col gap-2 sm:flex-row sm:items-end">
                  <div className="space-y-1.5">
                    <Label htmlFor="grant-code">Pairing code</Label>
                    <Input
                      id="grant-code"
                      className="h-10 w-full font-mono text-lg uppercase tracking-widest sm:w-40"
                      value={code}
                      onChange={(event) => setCode(normalizeCode(event.target.value))}
                      onKeyDown={(event) => {
                        if (event.key === "Enter" && armed) void decide(true);
                      }}
                      placeholder="A1B2"
                      autoComplete="off"
                      spellCheck={false}
                      autoFocus
                      aria-label="Pairing code"
                    />
                  </div>
                  <div className="flex items-center gap-2 sm:ml-auto">
                    <Button
                      variant="outline"
                      className="flex-1 sm:flex-none"
                      onClick={() => void decide(false)}
                      disabled={busy !== null || !armed}
                    >
                      {busy === "deny" ? "Denying..." : "Deny"}
                    </Button>
                    <Button
                      className="flex-1 sm:flex-none"
                      onClick={() => void decide(true)}
                      disabled={busy !== null || !armed}
                    >
                      {busy === "approve" ? "Approving..." : "Approve"}
                    </Button>
                  </div>
                </div>
                {error ? <Notice tone="error">{error}</Notice> : null}
              </div>
            ) : (
              <div className="space-y-3">
                {row.status === "ready" || row.status === "delivered" ? (
                  <p className="flex items-center gap-2 text-sm text-success">
                    <CircleCheck className="size-4 shrink-0" />
                    Approved. {app} can continue. This page never shows the key.
                  </p>
                ) : row.status === "denied" ? (
                  <p className="flex items-center gap-2 text-sm text-destructive">
                    <Ban className="size-4 shrink-0" />
                    Denied. {app} gets no key.
                  </p>
                ) : row.status === "expired" ? (
                  <p className="flex items-center gap-2 text-sm text-muted-foreground">
                    <Clock className="size-4 shrink-0" />
                    This request expired. Ask {app} to start a new one.
                  </p>
                ) : (
                  <p className="text-sm text-muted-foreground">This request is {row.status}.</p>
                )}
                {error ? <Notice tone="error">{error}</Notice> : null}
              </div>
            )}
          </Panel>
        ) : null}
      </div>
    </PageContainer>
  );
}
