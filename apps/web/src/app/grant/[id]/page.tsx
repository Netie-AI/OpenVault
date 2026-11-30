"use client";

import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import Link from "next/link";
import { useParams } from "next/navigation";
import { ArrowLeft, SearchX } from "lucide-react";
import { apiGet, apiPost, isApiError, isNotFound } from "@/lib/api/client";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { PageContainer } from "@/components/ui/PageContainer";
import { PageHeader } from "@/components/ui/PageHeader";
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
  expires_at?: number;
};

/** app_grants.py mints 4 hex characters. */
const CODE_LENGTH = 4;
/** app_grants.py MAX_CODE_ATTEMPTS. */
const MAX_TRIES = 5;
const POLL_MS = 5_000;

type Tone = "success" | "danger" | "warning" | "neutral";

const TONE: Record<Tone, { box: string; dot: string }> = {
  success: { box: "border-success-border bg-success-bg text-success", dot: "bg-success" },
  danger: { box: "border-danger-border bg-danger-bg text-danger", dot: "bg-danger" },
  warning: { box: "border-warning-border bg-warning-bg text-warning", dot: "bg-warning" },
  neutral: { box: "border-border bg-muted/40 text-muted-foreground", dot: "bg-muted-foreground/60" },
};

function StatusBadge({ tone, children }: { tone: Tone; children: ReactNode }) {
  return (
    <span
      className={cn(
        "inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs font-medium",
        TONE[tone].box,
      )}
    >
      <span aria-hidden className={cn("size-1.5 shrink-0 rounded-full", TONE[tone].dot)} />
      {children}
    </span>
  );
}

/** Every status app_grants.py can return. */
const STATUS: Record<string, { label: string; tone: Tone; text: string }> = {
  pending: {
    label: "Waiting for your answer",
    tone: "warning",
    text: "",
  },
  ready: {
    label: "Approved",
    tone: "success",
    text: "Approved. The app can now finish setting up. For your safety the key is never shown on this page.",
  },
  delivered: {
    label: "Approved, key sent",
    tone: "success",
    text: "Approved. The app has its key.",
  },
  denied: {
    label: "Denied",
    tone: "danger",
    text: "Denied. The app did not get a key.",
  },
  expired: {
    label: "Expired",
    tone: "neutral",
    text: "This request has expired. Requests last 15 minutes. Ask the app to request again.",
  },
};

function statusInfo(status: string | undefined) {
  return (
    STATUS[status ?? ""] ?? {
      label: "Unknown",
      tone: "neutral" as Tone,
      text: "OpenVault reported a status this page does not know. Go back to the list and open the request again.",
    }
  );
}

function adminMessage(): string {
  return "OpenVault wants the admin key for this. Open the console on this computer, or paste the admin token on the Providers page.";
}

/** app.py _require_loopback: 403 "... is loopback-only". */
const LOOPBACK_ONLY =
  "OpenVault only answers app requests on the computer it runs on. Open the console on that computer and try again.";

/** The decide route's 403 for a wrong pairing code (GrantRefusedError). */
function isWrongCode(err: unknown): boolean {
  return (
    isApiError(err) && err.status === 403 && /code/i.test(typeof err.detail === "string" ? err.detail : "")
  );
}

function loadErrorMessage(err: unknown): string {
  if (isApiError(err)) {
    if (err.status === 401) return adminMessage();
    if (err.status === 403) return LOOPBACK_ONLY;
    if (err.kind === "http" && typeof err.detail === "string" && err.detail.trim()) {
      return `OpenVault said: ${err.detail.trim()}. Try again.`;
    }
  }
  return "OpenVault is not answering. Make sure it is running, then try again.";
}

function decideErrorMessage(err: unknown): string {
  if (isApiError(err)) {
    if (err.kind === "network" || err.kind === "timeout") {
      return "OpenVault is not answering, so your answer was not saved. Make sure it is running, then try again.";
    }
    if (err.status === 401) return adminMessage();
    if (err.status === 403 && !isWrongCode(err)) return LOOPBACK_ONLY;
    if (err.status === 403) {
      return `That code does not match. Check the code on the app's screen and try again. After ${MAX_TRIES} wrong tries the request is cancelled.`;
    }
    const detail = typeof err.detail === "string" ? err.detail : "";
    if (err.status === 400 && detail.includes("expired")) {
      return "This request has expired. Ask the app to request again.";
    }
    if (err.status === 400 && detail.startsWith("grant is")) {
      return "This request was already answered.";
    }
  }
  return "Could not save your answer. Try again.";
}

function expiresIn(expiresAt: number | undefined, now: number): string | null {
  if (typeof expiresAt !== "number" || !Number.isFinite(expiresAt)) return null;
  const ms = expiresAt * 1000 - now;
  if (ms <= 0) return "Expiring now";
  const min = Math.ceil(ms / 60_000);
  return min <= 1 ? "Expires in under a minute" : `Expires in ${min} min`;
}

function BackLink() {
  return (
    <Link
      href="/grant"
      className="mb-4 inline-flex items-center gap-1.5 text-sm text-muted-foreground hover:text-foreground"
    >
      <ArrowLeft className="size-4" />
      All app requests
    </Link>
  );
}

export default function GrantDecidePage() {
  const params = useParams<{ id: string }>();
  const id = String(params?.id || "");
  const [row, setRow] = useState<GrantView | null>(null);
  const [notFound, setNotFound] = useState(false);
  const [loadError, setLoadError] = useState("");
  const [code, setCode] = useState("");
  const [decideError, setDecideError] = useState("");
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
      setLoadError("");
      setNow(Date.now());
    } catch (err) {
      if (ac.signal.aborted || (isApiError(err) && err.kind === "aborted")) return;
      if (isNotFound(err)) {
        setRow(null);
        setNotFound(true);
        setLoadError("");
      } else {
        setLoadError(loadErrorMessage(err));
      }
    } finally {
      if (inFlight.current === ac) inFlight.current = null;
    }
  }, [id]);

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
    setWrongCode(false);
    try {
      const data = await apiPost<GrantView>(
        `/api/local/grants/${encodeURIComponent(id)}/decide`,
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

  const armed = pending && code.length === CODE_LENGTH && busy === null;
  const info = statusInfo(row?.status);
  const expiry = pending ? expiresIn(row?.expires_at, now) : null;
  const showLabel = row?.label && row.label !== row.client_name;
  // Five wrong codes flip the request to denied. Say so instead of a bare "Denied".
  const burned = wrongCode && row?.status === "denied";

  return (
    <PageContainer>
      <BackLink />
      <PageHeader
        title="Approve an app"
        description="An app on this computer wants its own OpenVault key. Type the code the app is showing, then approve or deny. The key goes straight to the app and is never shown here."
      />

      <div className="max-w-lg space-y-4">
        {loadError && (
          <WarningCallout
            tone="danger"
            title="Could not load this request"
            description={loadError}
            actions={
              <Button size="sm" variant="outline" onClick={() => void load()}>
                Try again
              </Button>
            }
          />
        )}

        {!row && !notFound && !loadError && (
          <div data-glass className="rounded-2xl border border-border bg-card p-6">
            <p className="text-sm text-muted-foreground">Loading request…</p>
          </div>
        )}

        {notFound && (
          <div data-glass className="rounded-2xl border border-border bg-card p-6">
            <div className="flex items-start gap-3">
              <div className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-muted/60 text-muted-foreground">
                <SearchX className="size-4" />
              </div>
              <div className="min-w-0">
                <h2 className="text-base font-semibold text-foreground">Request not found</h2>
                <p className="mt-1 text-sm text-muted-foreground">
                  This app request does not exist or has expired. Requests last 15 minutes. Ask
                  the app to request again if you still want to approve it.
                </p>
              </div>
            </div>
            <Button asChild className="mt-5">
              <Link href="/grant">See all app requests</Link>
            </Button>
          </div>
        )}

        {row && (
          <div data-glass className="rounded-2xl border border-border bg-card p-6">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div className="min-w-0">
                <p className="text-xs text-muted-foreground">App</p>
                <p className="break-words text-lg font-semibold text-foreground">
                  {row.client_name || "Unnamed app"}
                </p>
                {showLabel && (
                  <p className="break-words text-sm text-muted-foreground">{row.label}</p>
                )}
              </div>
              <div className="flex flex-col items-start gap-1 sm:items-end">
                <StatusBadge tone={info.tone}>{burned ? "Cancelled" : info.label}</StatusBadge>
                {expiry && <span className="text-xs text-muted-foreground">{expiry}</span>}
              </div>
            </div>

            {decideError && !burned && (
              <WarningCallout
                tone={wrongCode && pending ? "warning" : "danger"}
                title={wrongCode ? "Wrong code" : "Your answer was not saved"}
                description={decideError}
                className="mt-5"
              />
            )}

            {pending && (
              <div className="mt-5 space-y-2">
                <Label htmlFor="grant-code">Code from the app</Label>
                <p className="text-sm text-muted-foreground">
                  Type the {CODE_LENGTH}-character code the app is showing. This makes sure you
                  are approving the right app.
                </p>
                <Input
                  ref={codeInput}
                  id="grant-code"
                  className="max-w-[10rem] font-mono text-lg uppercase tracking-widest"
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
                />
                <div className="flex flex-wrap gap-2 pt-3">
                  <Button onClick={() => void decide(true)} disabled={!armed}>
                    {busy === "approve" ? "Approving…" : "Approve"}
                  </Button>
                  <Button variant="outline" onClick={() => void decide(false)} disabled={!armed}>
                    {busy === "deny" ? "Denying…" : "Deny"}
                  </Button>
                </div>
              </div>
            )}

            {!pending && (
              <>
                <p className="mt-5 text-sm text-foreground">
                  {burned
                    ? "Too many wrong codes, so OpenVault cancelled this request. Ask the app to request again."
                    : info.text}
                </p>
                <Button asChild variant="outline" className="mt-5">
                  <Link href="/grant">Back to app requests</Link>
                </Button>
              </>
            )}
          </div>
        )}
      </div>
    </PageContainer>
  );
}
