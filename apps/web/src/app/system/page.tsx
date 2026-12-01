"use client";

/**
 * System: who can connect, and the plan catalog. Hardware checks live on
 * Device health (/detect), next to the device readings.
 *
 * Every /api/system/* route answers only on the computer that runs OpenVault.
 */

import { useCallback, useEffect, useState } from "react";
import { RefreshCw } from "lucide-react";
import { AdminRequiredNotice } from "@/components/shared/AdminRequiredNotice";
import { TechnicalDetails } from "@/components/shared/TechnicalDetails";
import { Button } from "@/components/ui/button";
import { PageContainer } from "@/components/ui/PageContainer";
import { PageHeader } from "@/components/ui/PageHeader";
import { StatusBadge } from "@/components/ui/StatusBadge";
import { WarningCallout } from "@/components/ui/WarningCallout";
import { apiGet, isApiError } from "@/lib/api/client";
import { adminRequiredMessage } from "@/keys/errors";
import { cn } from "@/lib/utils";

type Bind = {
  public_bind_allowed?: boolean;
  default_host?: string;
  custody_port?: number;
  internal_writers_url?: string;
  jwks_uri?: string;
  jwks_url?: string;
  mint_loopback_only?: boolean;
  live_key_id?: string | null;
  live_key_secret_manager?: string;
};

type Plan = {
  id: string;
  display_name: string;
  family?: string;
  display_usd_sign?: string;
  seat_usd_sign?: string;
  usage_credit_discount_pct?: number;
};

type Catalog = {
  public_rate_page?: boolean;
  usage?: { unit_status?: string; priced?: boolean; unit_sign?: string };
  plans?: Record<string, Plan>;
};

type Settled<T> =
  | { state: "loading" }
  | { state: "ok"; value: T }
  | { state: "error"; error: unknown };

function settle<T>(result: PromiseSettledResult<T>, empty: T): Settled<T> {
  return result.status === "fulfilled"
    ? { state: "ok", value: result.value ?? empty }
    : { state: "error", error: result.reason };
}

const LOCAL_ONLY = "This page only works on the computer running OpenVault. Open the console there.";
const SIGN_IN_FIRST = "Sign in above to see this.";

function needsSignIn(err: unknown): boolean {
  return isApiError(err) && err.status === 401;
}

function isLocalOnly(err: unknown): boolean {
  return isApiError(err) && (err.status === 401 || err.status === 403);
}

function errorText(err: unknown, fallback: string): string {
  if (needsSignIn(err)) return adminRequiredMessage();
  if (isLocalOnly(err)) return LOCAL_ONLY;
  if (isApiError(err) && (err.kind === "network" || err.kind === "timeout")) {
    return "Could not reach OpenVault. Check that it is running, then press Refresh.";
  }
  return fallback;
}

/** Section text for a failed load. A 401 points at the one sign-in box at the top. */
function sectionError(err: unknown, fallback: string): string {
  return needsSignIn(err) ? SIGN_IN_FIRST : errorText(err, fallback);
}

function wasCancelled(err: unknown): boolean {
  return isApiError(err) && err.kind === "aborted";
}

function Row({ k, v }: { k: string; v: string }) {
  return (
    <div className="flex flex-col gap-0.5 py-2 sm:flex-row sm:items-center sm:justify-between sm:gap-4">
      <dt className="text-sm text-muted-foreground">{k}</dt>
      <dd className="text-sm font-medium text-foreground">{v}</dd>
    </div>
  );
}

const SECTION = "rounded-2xl border border-border bg-card p-4 sm:p-5";

export default function SystemPage() {
  const [catalog, setCatalog] = useState<Settled<Catalog>>({ state: "loading" });
  const [bind, setBind] = useState<Settled<Bind>>({ state: "loading" });
  const [busy, setBusy] = useState(true);
  const [round, setRound] = useState(0);

  const load = useCallback(async (signal: AbortSignal) => {
    const [cat, b] = await Promise.allSettled([
      apiGet<Catalog>("/api/system/catalog", { signal }),
      apiGet<Bind>("/api/system/bind", { signal }),
    ]);
    if (signal.aborted) return;
    if ([cat, b].some((r) => r.status === "rejected" && wasCancelled(r.reason))) return;
    setCatalog(settle(cat, {}));
    setBind(settle(b, {}));
    setBusy(false);
  }, []);

  useEffect(() => {
    const ctrl = new AbortController();
    void load(ctrl.signal);
    return () => ctrl.abort();
  }, [load, round]);

  function refresh() {
    setBusy(true);
    setRound((n) => n + 1);
  }

  const loads = [catalog, bind];
  const signIn = loads.some((s) => s.state === "error" && needsSignIn(s.error));
  const allLocalOnly = loads.every((s) => s.state === "error" && isLocalOnly(s.error));

  const plans = catalog.state === "ok" ? Object.values(catalog.value.plans ?? {}) : [];
  const usage = catalog.state === "ok" ? catalog.value.usage : undefined;
  const host = bind.state === "ok" ? bind.value.default_host : undefined;

  return (
    <PageContainer>
      <PageHeader
        title="System"
        actions={
          <Button variant="outline" size="sm" onClick={refresh} disabled={busy}>
            <RefreshCw aria-hidden className={cn("size-3.5", busy && "animate-spin")} />
            {busy ? "Refreshing..." : "Refresh"}
          </Button>
        }
      />

      {signIn ? (
        <AdminRequiredNotice
          title="Sign in to see system details"
          message={adminRequiredMessage()}
          onSignedIn={refresh}
          className="mb-6"
        />
      ) : null}

      {allLocalOnly && !signIn ? (
        <WarningCallout tone="warning" title="Open this on the OpenVault computer" description={LOCAL_ONLY} />
      ) : allLocalOnly ? null : (
        <div className="space-y-6">
          <section data-glass aria-labelledby="access-title" className={SECTION}>
            <h2 id="access-title" className="text-base font-semibold text-foreground">
              Network access
            </h2>
            {bind.state === "loading" ? (
              <p role="status" className="mt-3 text-sm text-muted-foreground">
                Loading...
              </p>
            ) : bind.state === "error" ? (
              <p role="alert" className="mt-3 text-sm text-danger">
                {sectionError(bind.error, "Could not load connection settings. Press Refresh to try again.")}
              </p>
            ) : (
              <>
                <dl className="mt-2 divide-y divide-border">
                  <Row k="Other computers can connect" v={bind.value.public_bind_allowed ? "Yes" : "No"} />
                  <Row
                    k="Listens on"
                    v={!host || ["127.0.0.1", "localhost", "::1"].includes(host) ? "This computer only" : host}
                  />
                  <Row
                    k="New app keys"
                    v={bind.value.mint_loopback_only ? "This computer only" : "Any computer"}
                  />
                </dl>
                <p className="mt-3 text-sm text-muted-foreground">
                  Never paste your OpenVault token into another app or a chat.
                </p>
                <TechnicalDetails
                  className="mt-3"
                  rows={[
                    [
                      "Address",
                      host ? `${host}${bind.value.custody_port ? `:${bind.value.custody_port}` : ""}` : null,
                    ],
                    ["Internal writers", bind.value.internal_writers_url],
                    ["Public keys (JWKS)", bind.value.jwks_url || bind.value.jwks_uri],
                    ["Live key id", bind.value.live_key_id || "Not set"],
                    ["Secret Manager name", bind.value.live_key_secret_manager],
                  ]}
                />
              </>
            )}
          </section>

          <section data-glass aria-labelledby="plans-title" className={SECTION}>
            <div className="flex flex-wrap items-center gap-2">
              <h2 id="plans-title" className="text-base font-semibold text-foreground">
                Plans
              </h2>
              {usage ? (
                <StatusBadge tone={usage.priced ? "success" : "neutral"}>
                  {usage.priced
                    ? usage.unit_sign
                      ? `Usage ${usage.unit_sign}`
                      : "Usage priced"
                    : "Usage price not set"}
                </StatusBadge>
              ) : null}
            </div>
            <p className="mt-1 text-sm text-muted-foreground">Prices only. Nobody is billed here.</p>
            {catalog.state === "loading" ? (
              <p role="status" className="mt-3 text-sm text-muted-foreground">
                Loading...
              </p>
            ) : catalog.state === "error" ? (
              <p role="alert" className="mt-3 text-sm text-danger">
                {sectionError(catalog.error, "Could not load plans. Press Refresh to try again.")}
              </p>
            ) : plans.length === 0 ? (
              <p className="mt-3 text-sm text-muted-foreground">No plans set up yet.</p>
            ) : (
              <ul className="mt-2 divide-y divide-border">
                {plans.map((p) => {
                  const team = p.family === "team";
                  const seat = p.seat_usd_sign || "";
                  return (
                    <li key={p.id} className="flex items-start justify-between gap-3 py-3 last:pb-0">
                      <div className="min-w-0">
                        <p className="text-sm font-medium text-foreground">{p.display_name}</p>
                        <p className="mt-0.5 text-sm text-muted-foreground">
                          {team ? (seat ? `For teams. Plus ${seat} per seat.` : "For teams.") : "For one person."}
                          {p.usage_credit_discount_pct
                            ? ` ${p.usage_credit_discount_pct}% off usage.`
                            : ""}
                        </p>
                      </div>
                      <span className="shrink-0 text-sm font-semibold tabular-nums text-foreground">
                        {p.display_usd_sign || ""}
                      </span>
                    </li>
                  );
                })}
              </ul>
            )}
          </section>
        </div>
      )}
    </PageContainer>
  );
}
