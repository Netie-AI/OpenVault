"use client";

/**
 * System: hardware checks, who can connect, and the plan catalog.
 *
 * Every /api/system/* and /api/control/* route answers only on the computer
 * that runs OpenVault. Hardware actions are always sent with dry_run=true and
 * confirm=false, so this page reads or previews and never changes hardware.
 */

import Link from "next/link";
import { useCallback, useEffect, useState, type ReactNode } from "react";
import { RefreshCw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { PageContainer } from "@/components/ui/PageContainer";
import { PageHeader } from "@/components/ui/PageHeader";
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

const LOCAL_ONLY =
  "This page only works on the computer running OpenVault. Open the console there.";

function isLocalOnly(err: unknown): boolean {
  return isApiError(err) && (err.status === 401 || err.status === 403);
}

function errorText(err: unknown, fallback: string): string {
  if (isApiError(err) && err.status === 401) return adminRequiredMessage();
  if (isLocalOnly(err)) return LOCAL_ONLY;
  if (isApiError(err) && (err.kind === "network" || err.kind === "timeout")) {
    return "Could not reach OpenVault. Check that it is running, then click Refresh.";
  }
  return fallback;
}

function wasCancelled(err: unknown): boolean {
  return isApiError(err) && err.kind === "aborted";
}

type Tone = "success" | "warning" | "info" | "neutral";

const TONE: Record<Tone, { box: string; dot: string }> = {
  success: { box: "border-success-border bg-success-bg text-success", dot: "bg-success" },
  warning: { box: "border-warning-border bg-warning-bg text-warning", dot: "bg-warning" },
  info: { box: "border-info-border bg-info-bg text-info", dot: "bg-info" },
  neutral: { box: "border-border bg-muted/40 text-muted-foreground", dot: "bg-muted-foreground/60" },
};

function StatusBadge({ tone, children }: { tone: Tone; children: ReactNode }) {
  return (
    <span
      className={cn(
        "inline-flex shrink-0 items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-xs font-medium",
        TONE[tone].box,
      )}
    >
      <span aria-hidden className={cn("size-1.5 rounded-full", TONE[tone].dot)} />
      {children}
    </span>
  );
}

function TechnicalDetails({ rows }: { rows: Array<[string, string | null | undefined]> }) {
  const shown = rows.filter((row): row is [string, string] => Boolean(row[1]));
  if (shown.length === 0) return null;
  return (
    <details className="mt-4 text-xs text-muted-foreground">
      <summary className="cursor-pointer select-none font-medium text-foreground/80 hover:text-foreground">
        Technical details
      </summary>
      <dl className="mt-2 space-y-1.5">
        {shown.map(([k, v]) => (
          <div key={k} className="min-w-0">
            <dt className="inline text-muted-foreground">{k}: </dt>
            <dd className="inline break-all font-mono text-foreground">{v}</dd>
          </div>
        ))}
      </dl>
    </details>
  );
}

function Row({ k, v }: { k: string; v: string }) {
  return (
    <div className="flex flex-col gap-0.5 py-2 sm:flex-row sm:items-center sm:justify-between sm:gap-4">
      <dt className="text-sm text-muted-foreground">{k}</dt>
      <dd className="text-sm font-medium text-foreground">{v}</dd>
    </div>
  );
}

const ACTION_COPY: Record<string, { title: string; body: string; button: string; unavailable: string }> = {
  "gpu.status": {
    title: "Graphics card status",
    body: "Read the temperature, load and memory use of the graphics card.",
    button: "Check now",
    unavailable: "OpenVault cannot read the graphics card on this computer.",
  },
  "cpu.hint": {
    title: "Processor power plan",
    body: "See the power setting OpenVault suggests for steady speed. Nothing is changed.",
    button: "Preview suggestion",
    unavailable: "OpenVault cannot suggest a power plan on this computer.",
  },
  "gpu.power_hint": {
    title: "Graphics card power",
    body: "Change how much power the graphics card may use.",
    button: "Preview",
    unavailable: "Not available yet. OpenVault cannot change graphics card power on this computer.",
  },
  "fan.set": {
    title: "Fan speed",
    body: "Set how fast the fans spin.",
    button: "Preview",
    unavailable:
      "Not available. This computer does not let apps set the fan speed. Use your system's power settings instead.",
  },
};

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
  if (!result.ok) {
    return (
      <div className="mt-3 rounded-lg border border-border bg-background/60 p-3 text-sm">
        <p className="text-foreground">
          {id === "gpu.status" ? "Could not read the graphics card." : "Nothing to show for this one."}
        </p>
        <TechnicalDetails rows={[["Error", result.error]]} />
      </div>
    );
  }
  if (id === "gpu.status") {
    const devices = result.devices ?? [];
    return (
      <div className="mt-3 rounded-lg border border-border bg-background/60 p-3 text-sm">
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
        <div className="mt-3 rounded-lg border border-border bg-background/60 p-3 text-sm">
          <p className="text-foreground">OpenVault did not change anything. Its suggestion:</p>
          <p className="mt-2 text-foreground">{result.recommendation.trim()}</p>
        </div>
      );
    }
    return (
      <div className="mt-3 rounded-lg border border-border bg-background/60 p-3 text-sm">
        <p className="text-foreground">
          OpenVault did not change anything. To apply the suggestion yourself, run this in a terminal:
        </p>
        <code className="mt-2 block break-all rounded-md border border-border bg-card px-2 py-1.5 font-mono text-xs text-foreground">
          {command}
        </code>
      </div>
    );
  }
  return (
    <p className="mt-3 text-sm text-muted-foreground">Preview finished. Nothing was changed.</p>
  );
}

export default function SystemPage() {
  const [catalog, setCatalog] = useState<Settled<Catalog>>({ state: "loading" });
  const [bind, setBind] = useState<Settled<Bind>>({ state: "loading" });
  const [caps, setCaps] = useState<Settled<Capabilities>>({ state: "loading" });
  const [busy, setBusy] = useState(true);
  const [round, setRound] = useState(0);
  const [running, setRunning] = useState<string | null>(null);
  const [results, setResults] = useState<Record<string, ActionResult>>({});
  const [actionErr, setActionErr] = useState<Record<string, string>>({});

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
      setActionErr((prev) => ({
        ...prev,
        [id]: errorText(err, "That check did not finish. Try again."),
      }));
    } finally {
      setRunning(null);
    }
  }

  const allLocalOnly =
    [catalog, bind, caps].every((s) => s.state === "error" && isLocalOnly(s.error));

  const plans = catalog.state === "ok" ? Object.values(catalog.value.plans ?? {}) : [];
  const actions = caps.state === "ok" ? caps.value.actions ?? [] : [];
  const firstRunnable = actions.find((a) => a.capability)?.id;

  return (
    <PageContainer>
      <PageHeader
        title="System"
        description="Check this computer's hardware, see who can connect to OpenVault, and see your plans."
      />

      <div className="-mt-4 mb-4 flex justify-end">
        <Button variant="outline" size="sm" onClick={refresh} disabled={busy}>
          <RefreshCw className={cn("size-3.5", busy && "animate-spin")} />
          {busy ? "Checking..." : "Refresh"}
        </Button>
      </div>

      {allLocalOnly ? (
        <WarningCallout tone="warning" title="Open this on the OpenVault computer" description={LOCAL_ONLY} />
      ) : (
        <div className="space-y-6">
          <section data-glass aria-labelledby="hw-title" className="rounded-2xl border border-border bg-card p-5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h2 id="hw-title" className="text-sm font-semibold text-foreground">
                Hardware
              </h2>
              <StatusBadge tone="info">Preview only</StatusBadge>
            </div>
            <p className="mt-1 text-sm text-muted-foreground">
              OpenVault only reads or previews here. It never changes your hardware from this page.
            </p>

            {caps.state === "loading" ? (
              <p className="mt-4 text-sm text-muted-foreground">Checking what OpenVault can control...</p>
            ) : caps.state === "error" ? (
              <p className="mt-4 text-sm text-danger">
                {errorText(caps.error, "Could not check the hardware controls. Click Refresh to try again.")}
              </p>
            ) : actions.length === 0 ? (
              <p className="mt-4 text-sm text-muted-foreground">
                No hardware controls are available on this computer.
              </p>
            ) : (
              <ul className="mt-4 divide-y divide-border">
                {actions.map((a) => {
                  const copy = ACTION_COPY[a.id] ?? {
                    title: a.id,
                    body: "",
                    button: "Preview",
                    unavailable: "Not available on this computer.",
                  };
                  const available = a.capability === true;
                  return (
                    <li key={a.id} className="py-4 first:pt-0 last:pb-0">
                      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
                        <div className="min-w-0">
                          <div className="flex flex-wrap items-center gap-2">
                            <h3 className="text-sm font-medium text-foreground">{copy.title}</h3>
                            {!available ? (
                              <StatusBadge tone="neutral">Not available</StatusBadge>
                            ) : null}
                          </div>
                          <p className="mt-1 text-sm text-muted-foreground">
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
                            {running === a.id ? "Checking..." : copy.button}
                          </Button>
                        ) : null}
                      </div>
                      {actionErr[a.id] ? (
                        <p className="mt-2 text-sm text-danger">{actionErr[a.id]}</p>
                      ) : null}
                      {results[a.id] ? <ResultView id={a.id} result={results[a.id]} /> : null}
                      {caps.state === "ok" ? (
                        <TechnicalDetails
                          rows={[
                            ["Action", a.id],
                            ["Detail", detailFor(caps.value, a.id)],
                          ]}
                        />
                      ) : null}
                    </li>
                  );
                })}
              </ul>
            )}
          </section>

          <section data-glass aria-labelledby="conn-title" className="rounded-2xl border border-border bg-card p-5">
            <h2 id="conn-title" className="text-sm font-semibold text-foreground">
              Connections
            </h2>
            <p className="mt-1 text-sm text-muted-foreground">Who can reach OpenVault on this computer.</p>
            {bind.state === "loading" ? (
              <p className="mt-4 text-sm text-muted-foreground">Loading...</p>
            ) : bind.state === "error" ? (
              <p className="mt-4 text-sm text-danger">
                {errorText(bind.error, "Could not load the connection settings. Click Refresh to try again.")}
              </p>
            ) : (
              <>
                <dl className="mt-3 divide-y divide-border">
                  <Row
                    k="Reachable from other computers"
                    v={bind.value.public_bind_allowed ? "Yes" : "No"}
                  />
                  <Row
                    k="Listens on"
                    v={
                      !bind.value.default_host ||
                      ["127.0.0.1", "localhost", "::1"].includes(bind.value.default_host)
                        ? "This computer only"
                        : bind.value.default_host
                    }
                  />
                  <Row
                    k="New app keys can be issued"
                    v={bind.value.mint_loopback_only ? "Only from this computer" : "From other computers too"}
                  />
                </dl>
                <p className="mt-3 text-sm text-muted-foreground">
                  Never paste an OpenVault token into another app or a chat.
                </p>
                <TechnicalDetails
                  rows={[
                    [
                      "Address",
                      bind.value.default_host
                        ? `${bind.value.default_host}${bind.value.custody_port ? `:${bind.value.custody_port}` : ""}`
                        : null,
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
                <Link href="/freeroute">Check FreeRoute</Link>
              </Button>
              <Button asChild size="sm" variant="outline">
                <Link href="/keys">Manage keys</Link>
              </Button>
            </div>
          </section>

          <section aria-labelledby="plans-title">
            <h2 id="plans-title" className="text-sm font-semibold text-foreground">
              Plans
            </h2>
            <p className="mb-3 mt-1 text-sm text-muted-foreground">
              The plans you offer. Prices here are for display only. Nobody is billed from this page.
              {catalog.state === "ok"
                ? catalog.value.usage?.priced
                  ? catalog.value.usage.unit_sign
                    ? ` Usage is priced at ${catalog.value.usage.unit_sign}.`
                    : " Usage pricing is set."
                  : " Usage pricing is not set yet."
                : ""}
            </p>
            {catalog.state === "loading" ? (
              <p className="text-sm text-muted-foreground">Loading plans...</p>
            ) : catalog.state === "error" ? (
              <p className="text-sm text-danger">
                {errorText(catalog.error, "Could not load the plans. Click Refresh to try again.")}
              </p>
            ) : plans.length === 0 ? (
              <p className="text-sm text-muted-foreground">No plans are set up yet.</p>
            ) : (
              <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
                {plans.map((p) => {
                  const team = p.family === "team";
                  const price = p.display_usd_sign || "";
                  const seat = p.seat_usd_sign || "";
                  return (
                    <div key={p.id} data-glass className="rounded-2xl border border-border bg-card p-4">
                      <div className="flex items-start justify-between gap-2">
                        <p className="text-sm font-semibold text-foreground">{p.display_name}</p>
                        <span className="text-sm font-semibold tabular-nums text-foreground">{price}</span>
                      </div>
                      <p className="mt-1 text-sm text-muted-foreground">
                        {team
                          ? seat
                            ? `For teams. Plus ${seat} for each seat.`
                            : "For teams."
                          : "For one person."}
                        {p.usage_credit_discount_pct
                          ? ` Includes ${p.usage_credit_discount_pct}% off usage.`
                          : ""}
                      </p>
                    </div>
                  );
                })}
              </div>
            )}
          </section>
        </div>
      )}
    </PageContainer>
  );
}
