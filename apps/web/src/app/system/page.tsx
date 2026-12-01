"use client";

/**
 * System: hardware checks, who can connect, and the plan catalog.
 *
 * Every /api/system/* and /api/control/* route answers only on the computer
 * that runs OpenVault. Hardware actions are always sent with dry_run=true and
 * confirm=false, so this page reads or previews and never changes hardware.
 */

import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { RefreshCw } from "lucide-react";
import { AdminRequiredNotice } from "@/components/shared/AdminRequiredNotice";
import { TechnicalDetails } from "@/components/shared/TechnicalDetails";
import { Button } from "@/components/ui/button";
import { PageContainer } from "@/components/ui/PageContainer";
import { PageHeader } from "@/components/ui/PageHeader";
import { StatusBadge } from "@/components/ui/StatusBadge";
import { WarningCallout } from "@/components/ui/WarningCallout";
import { apiGet, apiPost, isApiError } from "@/lib/api/client";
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

type CapabilityAction = { id: string; capability?: boolean; mutates?: boolean };

type Capabilities = {
  platform?: string;
  gpu_status_detail?: string;
  gpu_power_detail?: string;
  cpu_hint_detail?: string;
  fan_detail?: string;
  actions?: CapabilityAction[];
};

type GpuDevice = {
  name?: string;
  util_gpu_pct?: number;
  mem_used_mb?: number;
  mem_total_mb?: number;
  temp_c?: number | null;
};

type ActionResult = {
  ok?: boolean;
  error?: string;
  devices?: GpuDevice[];
  recommendation?: string;
  applied?: boolean;
};

type ActionResponse = { action?: string; dry_run?: boolean; result?: ActionResult };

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

type ActionCopy = { title: string; body: string; button: string; busy: string; unavailable: string };

const ACTION_COPY: Record<string, ActionCopy> = {
  "gpu.status": {
    title: "Graphics card",
    body: "Temperature, load and memory use.",
    button: "Check",
    busy: "Checking...",
    unavailable: "OpenVault cannot read the graphics card here.",
  },
  "cpu.hint": {
    title: "Processor power",
    body: "A suggested power setting for steady speed.",
    button: "Preview",
    busy: "Previewing...",
    unavailable: "No suggestion for this computer.",
  },
  "gpu.power_hint": {
    title: "Graphics card power",
    body: "How much power the graphics card may use.",
    button: "Preview",
    busy: "Previewing...",
    unavailable: "This computer does not allow it yet.",
  },
  "fan.set": {
    title: "Fan speed",
    body: "How fast the fans spin.",
    button: "Preview",
    busy: "Previewing...",
    unavailable: "This computer does not allow it. Use its power settings.",
  },
};

function copyFor(id: string): ActionCopy {
  return (
    ACTION_COPY[id] ?? {
      title: id,
      body: "",
      button: "Preview",
      busy: "Previewing...",
      unavailable: "Not available on this computer.",
    }
  );
}

function detailFor(caps: Capabilities, id: string): string | undefined {
  if (id === "gpu.status") return caps.gpu_status_detail;
  if (id === "gpu.power_hint") return caps.gpu_power_detail;
  if (id === "cpu.hint") return caps.cpu_hint_detail;
  if (id === "fan.set") return caps.fan_detail;
  return undefined;
}

function formatGb(mb: number | undefined): string {
  return typeof mb === "number" ? `${(mb / 1024).toFixed(1)} GB` : "?";
}

/**
 * The hint is either a shell line ("powercfg /setactive ...", "cpupower ... -g
 * performance") or a plain sentence ("Use OS energy settings ..."). Only a
 * lowercase tool name followed by a switch counts as a command.
 */
function looksLikeCommand(text: string): boolean {
  return /^[a-z][\w.-]*\s/.test(text) && /\s[-/]\w/.test(text);
}

function ResultView({ id, result }: { id: string; result: ActionResult }) {
  const box = "mt-3 rounded-lg bg-muted/40 p-3 text-sm";
  if (!result.ok) {
    return (
      <div className={box}>
        <p className="text-foreground">
          {id === "gpu.status" ? "Could not read the graphics card." : "No suggestion this time."}
        </p>
        <TechnicalDetails className="mt-2" rows={[["Error", result.error]]} />
      </div>
    );
  }
  if (id === "gpu.status") {
    const devices = result.devices ?? [];
    return (
      <div className={box}>
        {devices.length === 0 ? (
          <p className="text-muted-foreground">No graphics card found.</p>
        ) : (
          <ul className="space-y-1">
            {devices.map((d, i) => (
              <li key={`${d.name}-${i}`} className="text-foreground">
                <span className="font-medium">{d.name || "Graphics card"}</span>
                <span className="text-muted-foreground">
                  {": "}
                  {typeof d.temp_c === "number" ? `${d.temp_c}°C, ` : ""}
                  {typeof d.util_gpu_pct === "number" ? `${d.util_gpu_pct}% busy, ` : ""}
                  {formatGb(d.mem_used_mb)} of {formatGb(d.mem_total_mb)} memory used.
                </span>
              </li>
            ))}
          </ul>
        )}
      </div>
    );
  }
  if (result.recommendation) {
    const command = result.recommendation.split("#")[0].trim();
    if (!looksLikeCommand(command)) {
      return (
        <div className={box}>
          <p className="text-muted-foreground">Suggestion. Nothing was changed.</p>
          <p className="mt-1 text-foreground">{result.recommendation.trim()}</p>
        </div>
      );
    }
    return (
      <div className={box}>
        <p className="text-muted-foreground">Nothing was changed. To apply it, run this in a terminal:</p>
        <code className="mt-2 block break-all rounded-md bg-card px-2 py-1.5 font-mono text-xs text-foreground">
          {command}
        </code>
      </div>
    );
  }
  return <p className="mt-3 text-sm text-muted-foreground">Done. Nothing was changed.</p>;
}

function Row({ k, v }: { k: string; v: string }) {
  return (
    <div className="flex flex-col gap-0.5 py-2 sm:flex-row sm:items-center sm:justify-between sm:gap-4">
      <dt className="text-sm text-muted-foreground">{k}</dt>
      <dd className="text-sm font-medium text-foreground">{v}</dd>
    </div>
  );
}

const SECTION = "rounded-2xl border border-border bg-card p-5";

export default function SystemPage() {
  const [catalog, setCatalog] = useState<Settled<Catalog>>({ state: "loading" });
  const [bind, setBind] = useState<Settled<Bind>>({ state: "loading" });
  const [caps, setCaps] = useState<Settled<Capabilities>>({ state: "loading" });
  const [busy, setBusy] = useState(true);
  const [round, setRound] = useState(0);
  const [running, setRunning] = useState<string | null>(null);
  const [results, setResults] = useState<Record<string, ActionResult>>({});
  const [actionErr, setActionErr] = useState<Record<string, string>>({});
  // A hardware check can need sign-in even when the page itself loaded.
  const [actionSignIn, setActionSignIn] = useState(false);

  const load = useCallback(async (signal: AbortSignal) => {
    const [cat, b, c] = await Promise.allSettled([
      apiGet<Catalog>("/api/system/catalog", { signal }),
      apiGet<Bind>("/api/system/bind", { signal }),
      apiGet<Capabilities>("/api/control/capabilities", { signal }),
    ]);
    if (signal.aborted) return;
    if ([cat, b, c].some((r) => r.status === "rejected" && wasCancelled(r.reason))) return;
    setCatalog(settle(cat, {}));
    setBind(settle(b, {}));
    setCaps(settle(c, {}));
    setBusy(false);
  }, []);

  useEffect(() => {
    const ctrl = new AbortController();
    void load(ctrl.signal);
    return () => ctrl.abort();
  }, [load, round]);

  function refresh() {
    setBusy(true);
    setResults({});
    setActionErr({});
    setActionSignIn(false);
    setRound((n) => n + 1);
  }

  async function runPreview(id: string) {
    setRunning(id);
    setActionErr((prev) => ({ ...prev, [id]: "" }));
    try {
      // Always a preview: never dry_run=false or confirm=true from this page.
      const res = await apiPost<ActionResponse>("/api/control/action", {
        action: id,
        dry_run: true,
        confirm: false,
      });
      setResults((prev) => ({ ...prev, [id]: res?.result ?? {} }));
    } catch (err) {
      if (needsSignIn(err)) setActionSignIn(true);
      setActionErr((prev) => ({
        ...prev,
        [id]: needsSignIn(err)
          ? "Sign in above, then try again."
          : errorText(err, "That did not finish. Try again."),
      }));
    } finally {
      setRunning(null);
    }
  }

  const loads = [catalog, bind, caps];
  const signIn = actionSignIn || loads.some((s) => s.state === "error" && needsSignIn(s.error));
  const allLocalOnly = loads.every((s) => s.state === "error" && isLocalOnly(s.error));

  const plans = catalog.state === "ok" ? Object.values(catalog.value.plans ?? {}) : [];
  const usage = catalog.state === "ok" ? catalog.value.usage : undefined;
  const actions = caps.state === "ok" ? caps.value.actions ?? [] : [];
  const firstRunnable = actions.find((a) => a.capability)?.id;
  const host = bind.state === "ok" ? bind.value.default_host : undefined;

  return (
    <PageContainer>
      <PageHeader
        title="System"
        description="Hardware, connections and plans for this computer."
        actions={
          <Button variant="outline" onClick={refresh} disabled={busy}>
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
          <section data-glass aria-labelledby="hw-title" className={SECTION}>
            <h2 id="hw-title" className="text-base font-semibold text-foreground">
              Hardware
            </h2>
            <p className="mt-1 text-sm text-muted-foreground">Nothing here changes your hardware.</p>

            {caps.state === "loading" ? (
              <p role="status" className="mt-4 text-sm text-muted-foreground">
                Loading...
              </p>
            ) : caps.state === "error" ? (
              <p role="alert" className="mt-4 text-sm text-danger">
                {sectionError(caps.error, "Could not load hardware checks. Press Refresh to try again.")}
              </p>
            ) : actions.length === 0 ? (
              <p className="mt-4 text-sm text-muted-foreground">No hardware checks on this computer.</p>
            ) : (
              <>
                <ul className="mt-4 divide-y divide-border">
                  {actions.map((a) => {
                    const copy = copyFor(a.id);
                    const available = a.capability === true;
                    return (
                      <li key={a.id} className="py-3 first:pt-0 last:pb-0">
                        <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
                          <div className="min-w-0">
                            <div className="flex flex-wrap items-center gap-2">
                              <h3 className="text-sm font-medium text-foreground">{copy.title}</h3>
                              {!available ? <StatusBadge tone="neutral">Not available</StatusBadge> : null}
                            </div>
                            <p className="mt-0.5 text-sm text-muted-foreground">
                              {available ? copy.body : copy.unavailable}
                            </p>
                          </div>
                          {available ? (
                            <Button
                              size="sm"
                              variant={a.id === firstRunnable ? "default" : "outline"}
                              className="shrink-0 self-start"
                              disabled={running !== null}
                              onClick={() => void runPreview(a.id)}
                            >
                              {running === a.id ? copy.busy : copy.button}
                            </Button>
                          ) : null}
                        </div>
                        <div aria-live="polite">
                          {actionErr[a.id] ? (
                            <p className="mt-2 text-sm text-danger">{actionErr[a.id]}</p>
                          ) : null}
                          {results[a.id] ? <ResultView id={a.id} result={results[a.id]} /> : null}
                        </div>
                      </li>
                    );
                  })}
                </ul>
                {caps.state === "ok" ? (
                  <TechnicalDetails
                    className="mt-4"
                    rows={[
                      ["Platform", caps.value.platform],
                      ...actions.map((a) => {
                        const detail = detailFor(caps.value, a.id);
                        return [copyFor(a.id).title, detail ? `${a.id}: ${detail}` : a.id] as const;
                      }),
                    ]}
                  />
                ) : null}
              </>
            )}
          </section>

          <section data-glass aria-labelledby="conn-title" className={SECTION}>
            <h2 id="conn-title" className="text-base font-semibold text-foreground">
              Connections
            </h2>
            <p className="mt-1 text-sm text-muted-foreground">
              Never paste your OpenVault token into another app or a chat.
            </p>
            {bind.state === "loading" ? (
              <p role="status" className="mt-4 text-sm text-muted-foreground">
                Loading...
              </p>
            ) : bind.state === "error" ? (
              <p role="alert" className="mt-4 text-sm text-danger">
                {sectionError(bind.error, "Could not load connection settings. Press Refresh to try again.")}
              </p>
            ) : (
              <>
                <dl className="mt-3 divide-y divide-border">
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
            <div className="mt-4 flex flex-wrap gap-2">
              <Button asChild size="sm" variant="outline">
                <Link href="/keys">Manage keys</Link>
              </Button>
              <Button asChild size="sm" variant="ghost">
                <Link href="/freeroute">Open FreeRoute</Link>
              </Button>
            </div>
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
            <p className="mt-1 text-sm text-muted-foreground">Prices shown only. Nobody is billed here.</p>
            {catalog.state === "loading" ? (
              <p role="status" className="mt-4 text-sm text-muted-foreground">
                Loading...
              </p>
            ) : catalog.state === "error" ? (
              <p role="alert" className="mt-4 text-sm text-danger">
                {sectionError(catalog.error, "Could not load plans. Press Refresh to try again.")}
              </p>
            ) : plans.length === 0 ? (
              <p className="mt-4 text-sm text-muted-foreground">No plans set up yet.</p>
            ) : (
              <ul className="mt-3 divide-y divide-border">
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
