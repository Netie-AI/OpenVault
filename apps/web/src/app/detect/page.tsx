"use client";

/**
 * Device health: readings for the disk, graphics card and processor, the
 * hardware checks, and where the time goes when a model loads from disk.
 *
 * /api/control/* answers only on the computer that runs OpenVault. Hardware
 * actions are always sent with dry_run=true and confirm=false, so this page
 * reads or previews and never changes hardware.
 */

import { useCallback, useEffect, useState } from "react";
import { Cpu, HardDrive, MonitorSmartphone, RefreshCw, type LucideIcon } from "lucide-react";
import { apiGet, apiPost, isApiError } from "@/lib/api/client";
import { adminRequiredMessage } from "@/keys/errors";
import { AdminRequiredNotice } from "@/components/shared/AdminRequiredNotice";
import { TechnicalDetails } from "@/components/shared/TechnicalDetails";
import { Button } from "@/components/ui/button";
import { PageContainer } from "@/components/ui/PageContainer";
import { PageHeader } from "@/components/ui/PageHeader";
import { StatusBadge } from "@/components/ui/StatusBadge";
import { WarningCallout } from "@/components/ui/WarningCallout";
import { cn } from "@/lib/utils";

type Device = {
  /** Can be missing or blank in a partial reply. */
  kind?: string | null;
  name: string;
  /** Unset when the source could not score health. Never invented. */
  health_pct?: number | null;
  status?: string;
  metric_label?: string;
  metric_value?: string;
  secondary_label?: string;
  secondary_value?: string;
};

type ProfileSource = "live" | "fallback_flag" | "fallback_substituted" | string;

type Hop = {
  hop_id?: string;
  label?: string;
  duration_ms?: number | null;
  is_bottleneck?: boolean;
};

type PathTrace = {
  hop_timeline?: Hop[];
  bottleneck_hop?: string;
  bottleneck_label?: string;
  gpu_idle_pct_waiting_on_io?: number | null;
};

type HealthPayload = {
  generated_at?: string;
  demo_mode?: boolean;
  profile_source?: ProfileSource;
  profile_degraded_reason?: string | null;
  degraded_reason?: string | null;
  profile?: { gpu_name?: string; nvme_model?: string; nvme_seq_read_gbps?: number | null };
  devices?: Device[];
  path_trace?: PathTrace;
};

type Observe = PathTrace & {
  source?: string;
  degraded?: boolean;
  degraded_reason?: string | null;
  device_path?: string;
};

type SentinelDevices = {
  source?: string;
  degraded_reason?: string | null;
  devices?: Array<{
    device_path?: string;
    friendly_name?: string;
    model?: string;
    serial?: string;
    size_bytes?: number;
    bus_type?: string;
    is_nvme?: boolean;
    drive_letters?: string[];
  }>;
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

/** Where the device list came from, for the Technical details block. */
type Via = "health" | "sentinel";

type Tone = "success" | "warning" | "danger" | "info" | "neutral";

const TEXT: Record<Tone, string> = {
  success: "text-success",
  warning: "text-warning",
  danger: "text-danger",
  info: "text-info",
  neutral: "text-muted-foreground",
};

const BAR: Record<Tone, string> = {
  success: "bg-success-solid",
  warning: "bg-warning-solid",
  danger: "bg-danger-solid",
  info: "bg-info-solid",
  neutral: "bg-muted-foreground/60",
};

const KIND: Record<string, { label: string; icon: LucideIcon }> = {
  nvme: { label: "Disk", icon: HardDrive },
  disk: { label: "Disk", icon: HardDrive },
  sata: { label: "Disk", icon: HardDrive },
  usb: { label: "USB disk", icon: HardDrive },
  gpu: { label: "Graphics card", icon: MonitorSmartphone },
  cpu: { label: "Processor", icon: Cpu },
};

function kindOf(kind: string | null | undefined): { label: string; icon: LucideIcon } {
  const key = typeof kind === "string" ? kind.toLowerCase() : "";
  return KIND[key] ?? { label: "Device", icon: HardDrive };
}

/** The health endpoint's metric labels, in plain words. */
const METRIC_LABEL: Record<string, string> = {
  "Seq Read": "Read speed",
  Endurance: "Lifetime writes",
  VRAM: "Graphics memory",
  Bandwidth: "Memory speed",
  "System RAM": "Memory",
  Inference: "Runs AI on",
};

const METRIC_VALUE: Record<string, string> = {
  "GPU primary": "Graphics card",
  "CPU mode": "Processor",
};

function metricValue(value: string): string {
  return METRIC_VALUE[value] ?? value.replace(/\bTBW\b/, "TB");
}

function deviceStatus(d: Device): { tone: Tone; label: string } {
  const s = (d.status || "").toLowerCase();
  if (["good", "ok", "healthy"].includes(s)) return { tone: "success", label: "Healthy" };
  if (["caution", "warn", "warning", "degraded"].includes(s)) {
    return { tone: "warning", label: "Needs attention" };
  }
  if (["critical", "bad", "fail", "failing", "error"].includes(s)) {
    return { tone: "danger", label: "Failing" };
  }
  return { tone: "neutral", label: "Not read" };
}

function healthTone(pct: number): Tone {
  if (pct >= 80) return "success";
  if (pct >= 50) return "warning";
  return "danger";
}

const HOP_LABEL: Record<string, string> = {
  ssd_admin: "Disk commands",
  driver_ioctl: "Disk driver",
  pcie_link: "Disk to computer link",
  ram_to_vram: "Memory to graphics card",
  gpu_compute: "Graphics card work",
};

function hopLabel(hop: { hop_id?: string; label?: string }): string {
  return (hop.hop_id && HOP_LABEL[hop.hop_id]) || hop.label || hop.hop_id || "Step";
}

function formatMs(ms: number): string {
  return `${ms < 10 ? ms.toFixed(1) : Math.round(ms)} ms`;
}

function formatBytes(bytes: number | undefined): string {
  if (!bytes || bytes <= 0) return "";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let n = bytes;
  let i = 0;
  while (n >= 1000 && i < units.length - 1) {
    n /= 1000;
    i += 1;
  }
  return `${n >= 10 ? Math.round(n) : n.toFixed(1)} ${units[i]}`;
}

/**
 * Disk-only view from the sentinel when the health read fails. It has no
 * health score, so none is shown.
 */
function fromSentinel(sentinel: SentinelDevices): HealthPayload {
  const sample = sentinel.source === "mock";
  const devices: Device[] = (sentinel.devices || []).map((d) => {
    const bus = String(d.bus_type || "").toLowerCase();
    return {
      kind: d.is_nvme || bus === "nvme" ? "nvme" : bus === "usb" ? "usb" : "disk",
      name: String(d.friendly_name || d.model || d.device_path || "Disk"),
      metric_label: "Size",
      metric_value: formatBytes(d.size_bytes),
      secondary_label: "Drive",
      secondary_value: (d.drive_letters || []).join(", "),
    };
  });
  return {
    demo_mode: sample,
    profile_source: sample ? "fallback_flag" : "live",
    profile_degraded_reason: sentinel.degraded_reason ?? null,
    profile: { nvme_model: devices[0]?.name },
    devices,
  };
}

function wasCancelled(err: unknown): boolean {
  return isApiError(err) && err.kind === "aborted";
}

function rawError(err: unknown): string {
  return isApiError(err) ? err.message : String(err);
}

const LOCAL_ONLY = "This only works on the computer running OpenVault. Open the console there.";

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

function sourceBadge(
  health: HealthPayload | null,
  busy: boolean,
  via: Via | null,
): { tone: Tone; label: string; note: string | null } {
  if (!health) {
    return busy
      ? { tone: "neutral", label: "Checking...", note: null }
      : { tone: "neutral", label: "Unknown", note: null };
  }
  const src = health.profile_source || (health.demo_mode ? "fallback_flag" : "");
  if (src === "live") {
    return {
      tone: "success",
      label: "Live",
      note:
        via === "sentinel"
          ? "Only disk details could be read, so there are no health scores."
          : null,
    };
  }
  if (src === "fallback_substituted") {
    return {
      tone: "warning",
      label: "Estimated",
      note: "Some parts could not be read. Typical values are shown.",
    };
  }
  if (src === "fallback_flag" || health.demo_mode) {
    return {
      tone: "info",
      label: "Sample data",
      note: "Example numbers, not readings from your hardware.",
    };
  }
  return { tone: "neutral", label: "Unknown", note: null };
}

function plainDegraded(reason: string | null | undefined): string | null {
  if (!reason) return null;
  if (/fixture|test vector/i.test(reason)) return "This is a test device, not your disk.";
  return "Some readings could not be taken.";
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
  const box = "mt-2 rounded-lg bg-muted/40 p-3 text-sm";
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
  return <p className="mt-2 text-sm text-muted-foreground">Done. Nothing was changed.</p>;
}

const SECTION = "rounded-2xl border border-border bg-card px-4 py-3 sm:px-5";

export default function DetectPage() {
  const [health, setHealth] = useState<HealthPayload | null>(null);
  const [via, setVia] = useState<Via | null>(null);
  const [healthErr, setHealthErr] = useState("");
  const [healthBusy, setHealthBusy] = useState(true);
  const [observe, setObserve] = useState<Observe | null>(null);
  const [observeBusy, setObserveBusy] = useState(true);
  const [caps, setCaps] = useState<Settled<Capabilities>>({ state: "loading" });
  const [running, setRunning] = useState<string | null>(null);
  const [results, setResults] = useState<Record<string, ActionResult>>({});
  const [actionErr, setActionErr] = useState<Record<string, string>>({});
  // A hardware check can need sign-in even when the list itself loaded.
  const [actionSignIn, setActionSignIn] = useState(false);
  const [round, setRound] = useState(0);

  useEffect(() => {
    const ctrl = new AbortController();
    const { signal } = ctrl;

    // Health, the path trace and the hardware checks are independent; none waits for another.
    void (async () => {
      try {
        const payload = await apiGet<HealthPayload>("/api/health/devices", { signal });
        if (signal.aborted) return;
        setHealth(payload ?? {});
        setVia("health");
        setHealthErr("");
      } catch (first) {
        if (signal.aborted || wasCancelled(first)) return;
        try {
          const sentinel = await apiGet<SentinelDevices>("/api/sentinel/devices", { signal });
          if (signal.aborted) return;
          setHealth(fromSentinel(sentinel ?? {}));
          setVia("sentinel");
          setHealthErr("");
        } catch (second) {
          if (signal.aborted || wasCancelled(second)) return;
          setHealth(null);
          setVia(null);
          setHealthErr(rawError(first));
        }
      } finally {
        if (!signal.aborted) setHealthBusy(false);
      }
    })();

    void (async () => {
      try {
        const obs = await apiGet<Observe>("/api/observe/path", { signal });
        if (!signal.aborted) setObserve(obs ?? null);
      } catch (err) {
        if (!signal.aborted && !wasCancelled(err)) setObserve(null);
      } finally {
        if (!signal.aborted) setObserveBusy(false);
      }
    })();

    void (async () => {
      try {
        const c = await apiGet<Capabilities>("/api/control/capabilities", { signal });
        if (!signal.aborted) setCaps({ state: "ok", value: c ?? {} });
      } catch (err) {
        if (!signal.aborted && !wasCancelled(err)) setCaps({ state: "error", error: err });
      }
    })();

    return () => ctrl.abort();
  }, [round]);

  const refresh = useCallback(() => {
    setHealthBusy(true);
    setObserveBusy(true);
    setCaps({ state: "loading" });
    setResults({});
    setActionErr({});
    setActionSignIn(false);
    setRound((n) => n + 1);
  }, []);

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

  const busy = healthBusy || observeBusy;
  const p = health?.profile || {};
  const badge = sourceBadge(health, healthBusy, via);
  const degraded = health?.profile_degraded_reason || health?.degraded_reason || null;
  const degradedText = plainDegraded(degraded);
  const names = [p.gpu_name, p.nvme_model].filter(Boolean).join(" and ");
  const devices = health?.devices || [];
  const trace: PathTrace | null =
    observe && (observe.hop_timeline?.length ?? 0) > 0 ? observe : health?.path_trace ?? null;
  const traceSample = observe ? observe.source === "mock" : Boolean(health?.demo_mode);

  const actions = caps.state === "ok" ? caps.value.actions ?? [] : [];
  const checksSignIn = actionSignIn || (caps.state === "error" && needsSignIn(caps.error));

  const summary =
    healthBusy && !health
      ? "Reading your hardware..."
      : names || (devices.length ? devices.map((d) => d.name).join(" and ") : "");

  return (
    <PageContainer>
      <PageHeader
        title="Device health"
        actions={
          <Button type="button" variant="outline" size="sm" onClick={refresh} disabled={busy}>
            <RefreshCw aria-hidden="true" className={cn(busy && "animate-spin")} />
            {busy ? "Checking..." : "Refresh"}
          </Button>
        }
      />

      <div className="space-y-6">
        <section data-glass aria-label="Devices" className={SECTION}>
          <div aria-live="polite" className="flex flex-wrap items-center gap-2">
            <StatusBadge tone={badge.tone}>{badge.label}</StatusBadge>
            {summary ? (
              <p className="min-w-0 break-words text-sm font-medium text-foreground">{summary}</p>
            ) : null}
          </div>
          {degradedText ? (
            <p className="mt-1 text-sm text-warning">{degradedText}</p>
          ) : badge.note ? (
            <p className="mt-1 text-sm text-muted-foreground">{badge.note}</p>
          ) : null}

          {healthErr && !health ? (
            <WarningCallout
              tone="danger"
              title="Could not read device health"
              description="Make sure OpenVault is running, then refresh."
              className="mt-3"
            >
              <TechnicalDetails className="mt-2" rows={[["Error", healthErr]]} />
            </WarningCallout>
          ) : null}

          {health && devices.length === 0 ? (
            <p className="mt-3 text-sm text-muted-foreground">
              No devices found. Run OpenVault as Administrator, then refresh.
            </p>
          ) : null}

          {devices.length > 0 ? (
            <ul className="mt-2 divide-y divide-border">
              {devices.map((d, i) => (
                <DeviceRow key={`${d.kind ?? ""}-${d.name}-${i}`} device={d} />
              ))}
            </ul>
          ) : null}

          <TechnicalDetails
            className="mt-2"
            rows={[
              [
                "Disk read speed",
                p.nvme_seq_read_gbps != null ? `${Number(p.nvme_seq_read_gbps).toFixed(1)} GB/s` : null,
              ],
              // Both notes can apply at once; the line above shows only one.
              ["Note", degradedText ? badge.note : null],
              ["Data source", health?.profile_source],
              [
                "Read from",
                via === "sentinel"
                  ? "/api/sentinel/devices (the health read failed)"
                  : via === "health"
                    ? "/api/health/devices"
                    : null,
              ],
              ["Reason", degraded],
              ["Read at", health?.generated_at],
            ]}
          />
        </section>

        <section data-glass aria-labelledby="checks-title" className={SECTION}>
          <div className="flex flex-wrap items-baseline gap-x-2">
            <h2 id="checks-title" className="text-sm font-semibold text-foreground">
              Hardware checks
            </h2>
            <span className="text-xs text-muted-foreground">Previews only. Nothing is changed.</span>
          </div>

          {checksSignIn ? (
            <AdminRequiredNotice
              title="Sign in to run hardware checks"
              message={adminRequiredMessage()}
              onSignedIn={refresh}
              className="mt-3"
            />
          ) : null}

          {caps.state === "loading" ? (
            <p role="status" className="mt-2 text-sm text-muted-foreground">
              Loading...
            </p>
          ) : caps.state === "error" ? (
            needsSignIn(caps.error) ? null : (
              <p role="alert" className="mt-2 text-sm text-danger">
                {errorText(caps.error, "Could not load hardware checks. Press Refresh to try again.")}
              </p>
            )
          ) : actions.length === 0 ? (
            <p className="mt-2 text-sm text-muted-foreground">No hardware checks on this computer.</p>
          ) : (
            <>
              <ul className="mt-1 divide-y divide-border">
                {actions.map((a) => {
                  const copy = copyFor(a.id);
                  const available = a.capability === true;
                  return (
                    <li key={a.id} className="py-3">
                      <div className="flex items-center gap-3">
                        <div className="min-w-0 flex-1">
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
                            variant="outline"
                            className="shrink-0"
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
                  className="mt-1"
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

        <section data-glass aria-labelledby="trace-title" className={SECTION}>
          <div className="flex flex-wrap items-center gap-2">
            <h2 id="trace-title" className="text-sm font-semibold text-foreground">
              Where the time goes
            </h2>
            {trace ? (
              traceSample ? (
                <StatusBadge tone="info">Sample data</StatusBadge>
              ) : (
                <StatusBadge tone="success">Live</StatusBadge>
              )
            ) : null}
          </div>

          <div aria-live="polite" className="mt-1">
            {!trace ? (
              <p className="text-sm text-muted-foreground">
                {observeBusy || healthBusy ? "Measuring..." : "No timing data yet. Refresh to try again."}
              </p>
            ) : (
              <TraceView trace={trace} sample={traceSample} />
            )}
          </div>

          <TechnicalDetails
            className="mt-2"
            rows={[
              ["Trace source", observe?.source],
              ["Device", observe?.device_path],
              ["Reason", observe?.degraded_reason],
            ]}
          />
        </section>
      </div>
    </PageContainer>
  );
}

function DeviceRow({ device: d }: { device: Device }) {
  const kind = kindOf(d.kind);
  const Icon = kind.icon;
  const status = deviceStatus(d);
  const pct = typeof d.health_pct === "number" ? Math.max(0, Math.min(100, d.health_pct)) : null;
  const metrics: string[] = [];
  if (d.metric_label && d.metric_value) {
    metrics.push(`${METRIC_LABEL[d.metric_label] ?? d.metric_label} ${metricValue(d.metric_value)}`);
  }
  if (d.secondary_label && d.secondary_value) {
    metrics.push(
      `${METRIC_LABEL[d.secondary_label] ?? d.secondary_label} ${metricValue(d.secondary_value)}`,
    );
  }
  return (
    <li className="flex items-start gap-3 py-3">
      <Icon aria-hidden className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <p className="min-w-0 break-words text-sm font-medium text-foreground">{d.name}</p>
          <StatusBadge tone={status.tone}>{status.label}</StatusBadge>
        </div>
        <p className="mt-0.5 text-xs text-muted-foreground">
          {kind.label}
          {pct != null ? (
            <>
              {" · "}
              <span
                role="meter"
                aria-label={`${kind.label} health`}
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={pct}
                className={cn("font-medium tabular-nums", TEXT[healthTone(pct)])}
              >
                Health {pct}%
              </span>
            </>
          ) : null}
          {metrics.map((m) => ` · ${m}`).join("")}
        </p>
      </div>
    </li>
  );
}

function TraceView({ trace, sample }: { trace: PathTrace; sample: boolean }) {
  const hops = (trace.hop_timeline || []).filter((h) => typeof h.duration_ms === "number");
  const max = Math.max(1, ...hops.map((h) => h.duration_ms ?? 0));
  const slowest =
    hops.find((h) => h.is_bottleneck) ??
    (trace.bottleneck_hop ? hops.find((h) => h.hop_id === trace.bottleneck_hop) : undefined);
  const idle = trace.gpu_idle_pct_waiting_on_io;

  return (
    <div>
      {slowest || trace.bottleneck_label ? (
        <p className="text-sm text-foreground">
          Slowest step: {slowest ? hopLabel(slowest) : trace.bottleneck_label}.
          {typeof idle === "number"
            ? ` The graphics card waits for data ${Math.round(idle)}% of the time.`
            : ""}
        </p>
      ) : null}
      {sample ? (
        <p className="mt-1 text-sm text-muted-foreground">
          Run OpenVault as Administrator to measure your disk.
        </p>
      ) : null}
      {hops.length > 0 ? (
        <TechnicalDetails className="mt-2" summary="Time per step">
          <ul className="space-y-2.5">
            {hops.map((hop, i) => {
              const ms = hop.duration_ms ?? 0;
              const isSlowest = hop === slowest;
              return (
                <li key={`${hop.hop_id}-${i}`} className="text-xs">
                  <div className="mb-1 flex items-center justify-between gap-3">
                    <span className="flex min-w-0 items-center gap-2 text-foreground">
                      <span className="truncate">{hopLabel(hop)}</span>
                      {isSlowest ? <StatusBadge tone="warning">Slowest</StatusBadge> : null}
                    </span>
                    <span className="shrink-0 tabular-nums text-muted-foreground">{formatMs(ms)}</span>
                  </div>
                  <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
                    <div
                      className={cn("h-full rounded-full", isSlowest ? BAR.warning : "bg-muted-foreground/50")}
                      style={{ width: `${Math.max(2, (ms / max) * 100)}%` }}
                    />
                  </div>
                </li>
              );
            })}
          </ul>
        </TechnicalDetails>
      ) : null}
    </div>
  );
}
