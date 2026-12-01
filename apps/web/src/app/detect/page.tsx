"use client";

import { useEffect, useState, type ReactNode } from "react";
import { Cpu, HardDrive, MonitorSmartphone, RefreshCw, type LucideIcon } from "lucide-react";
import { apiGet, isApiError } from "@/lib/api/client";
import { Button } from "@/components/ui/button";
import { PageContainer } from "@/components/ui/PageContainer";
import { PageHeader } from "@/components/ui/PageHeader";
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

/** Where the device list came from, for the Technical details block. */
type Via = "health" | "sentinel";

type Tone = "success" | "warning" | "danger" | "info" | "neutral";

const TONE: Record<Tone, { box: string; dot: string; bar: string }> = {
  success: {
    box: "border-success-border bg-success-bg text-success",
    dot: "bg-success",
    bar: "bg-success-solid",
  },
  warning: {
    box: "border-warning-border bg-warning-bg text-warning",
    dot: "bg-warning",
    bar: "bg-warning-solid",
  },
  danger: {
    box: "border-danger-border bg-danger-bg text-danger",
    dot: "bg-danger",
    bar: "bg-danger-solid",
  },
  info: {
    box: "border-info-border bg-info-bg text-info",
    dot: "bg-info",
    bar: "bg-info-solid",
  },
  neutral: {
    box: "border-border bg-muted/40 text-muted-foreground",
    dot: "bg-muted-foreground/60",
    bar: "bg-muted-foreground/60",
  },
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
  return { tone: "neutral", label: "Health not read" };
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
          ? "Only disk details could be read, so no health scores are shown."
          : null,
    };
  }
  if (src === "fallback_substituted") {
    return {
      tone: "warning",
      label: "Estimated",
      note: "Some parts could not be read, so typical values are shown.",
    };
  }
  if (src === "fallback_flag" || health.demo_mode) {
    return {
      tone: "info",
      label: "Sample data",
      note: "These are example numbers, not readings from your hardware.",
    };
  }
  return { tone: "neutral", label: "Unknown", note: null };
}

function plainDegraded(reason: string | null | undefined): string | null {
  if (!reason) return null;
  if (/fixture|test vector/i.test(reason)) return "This is a test device, not your real disk.";
  return "Some readings could not be taken.";
}

export default function DetectPage() {
  const [health, setHealth] = useState<HealthPayload | null>(null);
  const [via, setVia] = useState<Via | null>(null);
  const [healthErr, setHealthErr] = useState("");
  const [healthBusy, setHealthBusy] = useState(true);
  const [observe, setObserve] = useState<Observe | null>(null);
  const [observeBusy, setObserveBusy] = useState(true);
  const [round, setRound] = useState(0);

  useEffect(() => {
    const ctrl = new AbortController();
    const { signal } = ctrl;

    // Health and the path trace are independent; neither waits for the other.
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

    return () => ctrl.abort();
  }, [round]);

  function refresh() {
    setHealthBusy(true);
    setObserveBusy(true);
    setRound((n) => n + 1);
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

  return (
    <PageContainer>
      <PageHeader
        title="Device health"
        description="How healthy this computer's disk, graphics card and processor are. Click Refresh after you change hardware."
      />

      <section
        data-glass
        aria-label="Summary"
        className="mb-6 rounded-2xl border border-border bg-card p-5"
      >
        <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
          <div className="min-w-0">
            <p className="text-sm font-medium text-foreground">
              {healthBusy && !health
                ? "Reading your hardware..."
                : names || (devices.length ? devices.map((d) => d.name).join(" and ") : "No hardware details yet")}
            </p>
            {p.nvme_seq_read_gbps != null ? (
              <p className="mt-1 text-sm text-muted-foreground">
                Disk reads at {Number(p.nvme_seq_read_gbps).toFixed(1)} GB/s.
              </p>
            ) : null}
            {badge.note ? <p className="mt-1 text-sm text-muted-foreground">{badge.note}</p> : null}
            {degradedText ? <p className="mt-1 text-sm text-warning">{degradedText}</p> : null}
          </div>
          <div className="flex shrink-0 items-center gap-2">
            <StatusBadge tone={badge.tone}>{badge.label}</StatusBadge>
            <Button type="button" variant="outline" size="sm" onClick={refresh} disabled={busy}>
              <RefreshCw className={cn("size-3.5", busy && "animate-spin")} />
              {busy ? "Checking..." : "Refresh"}
            </Button>
          </div>
        </div>
        <TechnicalDetails
          rows={[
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

      {healthErr && !health ? (
        <WarningCallout
          tone="danger"
          title="Could not read device health"
          description="Check that OpenVault is running, then click Refresh."
          className="mb-6"
        >
          <TechnicalDetails rows={[["Error", healthErr]]} />
        </WarningCallout>
      ) : null}

      {health && devices.length === 0 ? (
        <WarningCallout
          tone="info"
          title="No devices found"
          description="Click Refresh. To read the disk directly, run OpenVault as Administrator."
          className="mb-6"
        />
      ) : null}

      {devices.length > 0 ? (
        <div className="mb-6 grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
          {devices.map((d, i) => {
            const kind = kindOf(d.kind);
            const Icon = kind.icon;
            const status = deviceStatus(d);
            const pct = typeof d.health_pct === "number" ? Math.max(0, Math.min(100, d.health_pct)) : null;
            const metrics: Array<[string, string]> = [];
            if (d.metric_label && d.metric_value) {
              metrics.push([METRIC_LABEL[d.metric_label] ?? d.metric_label, metricValue(d.metric_value)]);
            }
            if (d.secondary_label && d.secondary_value) {
              metrics.push([
                METRIC_LABEL[d.secondary_label] ?? d.secondary_label,
                metricValue(d.secondary_value),
              ]);
            }
            return (
              <div
                key={`${d.kind ?? ""}-${d.name}-${i}`}
                data-glass
                className="rounded-2xl border border-border bg-card p-5"
              >
                <div className="mb-3 flex items-center justify-between gap-2">
                  <span className="inline-flex items-center gap-2 text-xs text-muted-foreground">
                    <Icon className="size-4" aria-hidden />
                    {kind.label}
                  </span>
                  <StatusBadge tone={status.tone}>{status.label}</StatusBadge>
                </div>
                <p className="break-words text-sm font-medium text-foreground">{d.name}</p>
                {pct != null ? (
                  <div className="mt-3">
                    <div className="mb-1 flex items-center justify-between text-xs">
                      <span className="text-muted-foreground">Health</span>
                      <span className="font-medium tabular-nums text-foreground">{pct}%</span>
                    </div>
                    <div
                      className="h-1.5 w-full overflow-hidden rounded-full bg-muted"
                      role="meter"
                      aria-label={`${kind.label} health`}
                      aria-valuemin={0}
                      aria-valuemax={100}
                      aria-valuenow={pct}
                    >
                      <div
                        className={cn("h-full rounded-full", TONE[healthTone(pct)].bar)}
                        style={{ width: `${pct}%` }}
                      />
                    </div>
                  </div>
                ) : null}
                {metrics.length > 0 ? (
                  <dl className="mt-3 space-y-1 text-xs">
                    {metrics.map(([k, v]) => (
                      <div key={k} className="flex justify-between gap-3">
                        <dt className="text-muted-foreground">{k}</dt>
                        <dd className="text-right text-foreground">{v}</dd>
                      </div>
                    ))}
                  </dl>
                ) : null}
              </div>
            );
          })}
        </div>
      ) : null}

      <section
        data-glass
        aria-labelledby="trace-title"
        className="rounded-2xl border border-border bg-card p-5"
      >
        <div className="mb-1 flex flex-wrap items-center justify-between gap-2">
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
        <p className="mb-4 text-sm text-muted-foreground">
          How long each step takes when an AI model loads data from the disk.
        </p>

        {!trace ? (
          <p className="text-sm text-muted-foreground">
            {observeBusy || healthBusy
              ? "Measuring..."
              : "Timing data is not available right now. Click Refresh to try again."}
          </p>
        ) : (
          <TraceView trace={trace} sample={traceSample} />
        )}

        <TechnicalDetails
          rows={[
            ["Trace source", observe?.source],
            ["Device", observe?.device_path],
            ["Reason", observe?.degraded_reason],
          ]}
        />
      </section>
    </PageContainer>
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
            ? ` The graphics card spends ${Math.round(idle)}% of its time waiting for data.`
            : ""}
        </p>
      ) : null}
      {sample ? (
        <p className="mt-1 text-sm text-muted-foreground">
          These timings are an example. To measure your real disk, run OpenVault as Administrator.
        </p>
      ) : null}
      {hops.length > 0 ? (
        <ul className="mt-4 space-y-2.5">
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
                    className={cn(
                      "h-full rounded-full",
                      isSlowest ? TONE.warning.bar : "bg-muted-foreground/50",
                    )}
                    style={{ width: `${Math.max(2, (ms / max) * 100)}%` }}
                  />
                </div>
              </li>
            );
          })}
        </ul>
      ) : null}
    </div>
  );
}
