"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useParams } from "next/navigation";
import { ArrowLeft, RefreshCw } from "lucide-react";
import { apiGet, apiPost, isApiError, isNotFound } from "@/lib/api/client";
import { adminRequiredMessage } from "@/keys/errors";
import { AdminRequiredNotice } from "@/components/shared/AdminRequiredNotice";
import { TechnicalDetails } from "@/components/shared/TechnicalDetails";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { PageContainer } from "@/components/ui/PageContainer";
import { PageHeader } from "@/components/ui/PageHeader";
import { StatusBadge, type StatusTone } from "@/components/ui/StatusBadge";
import { WarningCallout } from "@/components/ui/WarningCallout";
import { cn } from "@/lib/utils";

// No user_code here on purpose. The API only returns the code to the app that
// asked for the grant; the human reads it off that app's screen and types it
// below. If this page could display it, any other local process could read it
// back off the same endpoint and approve its own grant (KB A-0009).
type GrantView = {
  grant_id?: string;
  client_name?: string;
  label?: string;
  status?: string;
  /** "vault": the app wants to keep and use secrets here. Else it wants a model key. */
  scope?: string;
  expires_at?: number;
};

/** app_grants.py mints 4 hex characters. */
const CODE_LENGTH = 4;
/** app_grants.py MAX_CODE_ATTEMPTS. */
const MAX_TRIES = 5;
const POLL_MS = 5_000;

/** Every status app_grants.py can return. */
const STATUS: Record<string, { label: string; tone: StatusTone; text: string }> = {
  pending: { label: "Waiting", tone: "warning", text: "" },
  ready: {
    label: "Approved",
    tone: "success",
    text: "The app can finish setting up. Its key is never shown here.",
  },
  delivered: { label: "Key sent", tone: "success", text: "The app has its key." },
  denied: { label: "Denied", tone: "danger", text: "The app did not get a key." },
  expired: {
    label: "Expired",
    tone: "neutral",
    text: "Requests last 15 minutes. Ask the app to request again.",
  },
};

function statusInfo(status: string | undefined) {
  return (
    STATUS[status ?? ""] ?? {
      label: "Unknown",
      tone: "neutral" as StatusTone,
      text: "Go back to the list and open the request again.",
    }
  );
}

/** app.py _require_loopback: 403 "... is loopback-only". */
const LOOPBACK_ONLY = "Open the console on the computer that runs OpenVault.";

/** The decide route's 403 for a wrong pairing code (GrantRefusedError). */
function isWrongCode(err: unknown): boolean {
  return (
    isApiError(err) && err.status === 403 && /code/i.test(typeof err.detail === "string" ? err.detail : "")
  );
}

type LoadError = { text: string; detail?: string; signIn?: boolean };

function loadErrorMessage(err: unknown): LoadError {
  if (isApiError(err)) {
    if (err.status === 401) return { text: adminRequiredMessage(), signIn: true };
    if (err.status === 403) return { text: LOOPBACK_ONLY };
    if (err.kind === "http" && typeof err.detail === "string" && err.detail.trim()) {
      return { text: "OpenVault refused the request. Try again.", detail: err.detail.trim() };
    }
  }
  return { text: "OpenVault is not answering. Check it is running, then try again." };
}

function decideErrorMessage(err: unknown): string {
  if (isApiError(err)) {
    if (err.kind === "network" || err.kind === "timeout") {
      return "OpenVault is not answering, so nothing was saved. Check it is running, then try again.";
    }
    if (err.status === 401) return adminRequiredMessage();
    if (err.status === 403 && !isWrongCode(err)) return LOOPBACK_ONLY;
    if (err.status === 403) {
      return `Wrong code. Check the app's screen; ${MAX_TRIES} wrong tries cancel the request.`;
    }
    const detail = typeof err.detail === "string" ? err.detail : "";
    if (err.status === 400 && detail.includes("expired")) {
      return "This request expired. Ask the app to request again.";
    }
    if (err.status === 400 && detail.startsWith("grant is")) {
      return "This request was already answered.";
    }
  }
  return "Your answer was not saved. Try again.";
}

function expiresIn(expiresAt: number | undefined, now: number): string | null {
  if (typeof expiresAt !== "number" || !Number.isFinite(expiresAt)) return null;
  const ms = expiresAt * 1000 - now;
  if (ms <= 0) return "Expiring now";
  const min = Math.ceil(ms / 60_000);
  return min <= 1 ? "Under a minute left" : `${min} min left`;
}

function BackLink() {
  return (
    <Link
      href="/grant"
      className="mb-4 inline-flex items-center gap-1.5 rounded text-sm text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
    >
      <ArrowLeft aria-hidden className="size-4" />
      All requests
    </Link>
  );
}

export default function GrantDecidePage() {
  const params = useParams<{ id: string }>();
  const id = String(params?.id || "");
  const [row, setRow] = useState<GrantView | null>(null);
  const [notFound, setNotFound] = useState(false);
  const [loadError, setLoadError] = useState<LoadError | null>(null);
  const [reloading, setReloading] = useState(false);
  const [code, setCode] = useState("");
  const [decideError, setDecideError] = useState("");
  const [decideSignIn, setDecideSignIn] = useState(false);
  const [wrongCode, setWrongCode] = useState(false);
  const [busy, setBusy] = useState<"approve" | "deny" | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const inFlight = useRef<AbortController | null>(null);
  const codeInput = useRef<HTMLInputElement>(null);

  const load = useCallback(async () => {
    if (!id) return;
    inFlight.current?.abort();
    const ac = new AbortController();
    inFlight.current = ac;
    try {
      const data = await apiGet<GrantView>(`/api/local/grants/${encodeURIComponent(id)}`, {
        signal: ac.signal,
      });
      if (ac.signal.aborted) return;
      setRow(data);
      setNotFound(false);
      setLoadError(null);
      setNow(Date.now());
    } catch (err) {
      if (ac.signal.aborted || (isApiError(err) && err.kind === "aborted")) return;
      if (isNotFound(err)) {
        setRow(null);
        setNotFound(true);
        setLoadError(null);
      } else {
        setLoadError(loadErrorMessage(err));
      }
    } finally {
      if (inFlight.current === ac) inFlight.current = null;
    }
  }, [id]);

  const retry = useCallback(async () => {
    setReloading(true);
    try {
      await load();
    } finally {
      setReloading(false);
    }
  }, [load]);

  useEffect(() => {
    void load();
    return () => {
      inFlight.current?.abort();
      inFlight.current = null;
    };
  }, [load]);

  const pending = row?.status === "pending";

  // While the request is open, keep its status fresh (it can expire, or the
  // app can cancel it) and keep the countdown moving.
  useEffect(() => {
    if (!pending) return;
    const timer = setInterval(() => {
      if (document.visibilityState !== "visible" || inFlight.current || busy) return;
      void load();
    }, POLL_MS);
    return () => clearInterval(timer);
  }, [pending, busy, load]);

  // After a wrong code the input was cleared; put the cursor back for the retry.
  useEffect(() => {
    if (wrongCode && pending && busy === null) codeInput.current?.focus();
  }, [wrongCode, pending, busy]);

  async function decide(approve: boolean) {
    // A status poll still in flight must not land after this answer.
    inFlight.current?.abort();
    inFlight.current = null;
    setBusy(approve ? "approve" : "deny");
    setDecideError("");
    setDecideSignIn(false);
    setWrongCode(false);
    try {
      const data = await apiPost<GrantView>(
        row?.scope === "vault"
          ? `/api/vault/box/join/${encodeURIComponent(id)}`
          : `/api/local/grants/${encodeURIComponent(id)}/decide`,
        { approve, user_code: code.trim() },
      );
      setRow(data);
      setCode("");
    } catch (err) {
      if (isNotFound(err)) {
        setRow(null);
        setNotFound(true);
      } else {
        setDecideError(decideErrorMessage(err));
        setDecideSignIn(isApiError(err) && err.status === 401);
        if (isWrongCode(err)) {
          setWrongCode(true);
          setCode("");
        }
        // A wrong code counts against the request and can cancel it; an
        // expired or already-answered request has a new status. Show it.
        await load();
      }
    } finally {
      setBusy(null);
    }
  }

  const codeComplete = code.length === CODE_LENGTH;
  const armed = pending && codeComplete && busy === null;
  const info = statusInfo(row?.status);
  const expiry = pending ? expiresIn(row?.expires_at, now) : null;
  const showLabel = row?.label && row.label !== row.client_name;
  // One line under the name: the app's own label, then the time left.
  const subline = [showLabel ? row?.label : null, expiry].filter(Boolean).join(" · ");
  // Five wrong codes flip the request to denied. Say so instead of a bare "Denied".
  const burned = wrongCode && row?.status === "denied";
  const needsSignIn = Boolean(loadError?.signIn) || decideSignIn;
  const codeError = Boolean(decideError) && !decideSignIn;

  if (notFound) {
    return (
      <PageContainer>
        <PageHeader title="Request not found" description="It may have expired. Ask the app to request again." />
        <Button asChild>
          <Link href="/grant">See requests</Link>
        </Button>
      </PageContainer>
    );
  }

  return (
    <PageContainer>
      <BackLink />
      <PageHeader title="Approve app" />

      <div className="max-w-lg space-y-4">
        {needsSignIn && (
          <AdminRequiredNotice
            title="Sign in to answer app requests"
            message={loadError?.signIn ? loadError.text : decideError}
            onSignedIn={() => {
              setDecideSignIn(false);
              setDecideError("");
              void retry();
            }}
            onRetry={() => {
              setDecideSignIn(false);
              setDecideError("");
              void retry();
            }}
          />
        )}

        {loadError && !loadError.signIn && (
          <WarningCallout
            tone="danger"
            title="Could not load this request"
            description={loadError.text}
            actions={
              <Button size="sm" variant="outline" disabled={reloading} onClick={() => void retry()}>
                <RefreshCw aria-hidden className={cn(reloading && "animate-spin")} />
                {reloading ? "Checking…" : "Try again"}
              </Button>
            }
          >
            {loadError.detail ? (
              <TechnicalDetails className="mt-2" rows={[["Server said", loadError.detail]]} />
            ) : null}
          </WarningCallout>
        )}

        {!row && !loadError && <p className="text-sm text-muted-foreground">Loading…</p>}

        {row && (
          <section data-glass className="rounded-2xl border border-border bg-card p-4 sm:p-6">
            <div className="flex items-start justify-between gap-3">
              <div className="min-w-0">
                <h2 className="break-words text-lg font-semibold text-foreground">
                  {row.client_name || "Unnamed app"}
                </h2>
                {subline && <p className="break-words text-sm text-muted-foreground">{subline}</p>}
              </div>
              <span aria-live="polite" className="shrink-0">
                <StatusBadge tone={info.tone}>{burned ? "Cancelled" : info.label}</StatusBadge>
              </span>
            </div>

            {row.scope === "vault" && pending ? (
              <p className="mt-4 text-sm text-foreground">
                This app wants to use your vault. It can add keys and sign-ins, and its helpers can use the ones you
                allow. Of the rest it sees only the names of your AI keys, their last 4 characters and when they were tested, never a key and never a card.
              </p>
            ) : null}
            {pending && (
              <div className="mt-6 space-y-2">
                <Label htmlFor="grant-code">Code shown in the app</Label>
                <Input
                  ref={codeInput}
                  id="grant-code"
                  className="h-14 w-full text-center font-mono text-2xl uppercase tracking-[0.3em] sm:max-w-[12rem]"
                  value={code}
                  onChange={(event) =>
                    setCode(
                      event.target.value
                        .toUpperCase()
                        .replace(/[^0-9A-Z]/g, "")
                        .slice(0, CODE_LENGTH),
                    )
                  }
                  maxLength={CODE_LENGTH}
                  placeholder="A1B2"
                  autoComplete="off"
                  autoCapitalize="characters"
                  spellCheck={false}
                  autoFocus
                  disabled={busy !== null}
                  aria-describedby="grant-code-hint"
                  aria-invalid={wrongCode || undefined}
                />
                {/* Keyed so a new error mounts a fresh alert and screen readers announce it. */}
                {codeError ? (
                  <p key="error" id="grant-code-hint" role="alert" className="text-sm text-danger">
                    {decideError}
                  </p>
                ) : (
                  <p key="hint" id="grant-code-hint" className="min-h-5 text-sm text-muted-foreground">
                    {codeComplete ? null : `Enter all ${CODE_LENGTH} characters to answer.`}
                  </p>
                )}
                {/* Two big buttons side by side, in thumb reach on a phone. */}
                <div className="grid grid-cols-2 gap-3 pt-2 sm:max-w-sm">
                  <Button
                    size="lg"
                    className="w-full px-4"
                    onClick={() => void decide(true)}
                    disabled={!armed}
                  >
                    {busy === "approve" ? "Approving…" : "Approve"}
                  </Button>
                  <Button
                    size="lg"
                    variant="outline"
                    className="w-full px-4"
                    onClick={() => void decide(false)}
                    disabled={!armed}
                  >
                    {busy === "deny" ? "Denying…" : "Deny"}
                  </Button>
                </div>
              </div>
            )}

            {!pending && (
              <p className="mt-4 text-sm text-foreground" aria-live="polite">
                {burned
                  ? "Too many wrong codes, so the request was cancelled. Ask the app to request again."
                  : decideError && !decideSignIn && !wrongCode
                    ? decideError
                    : info.text}
              </p>
            )}
          </section>
        )}
      </div>
    </PageContainer>
  );
}
