"use client";

/**
 * Detect: what this computer has for running models, and where data slows down
 * between disk and GPU. The live/demo label follows profile_source only: it is
 * LIVE when the profile was read from this machine, never when placeholder
 * hardware was substituted.
 */

import { useCallback, useEffect, useRef, useState } from "react";
import { Activity, Cpu, Gauge, HardDrive, MemoryStick, RefreshCw, Timer } from "lucide-react";
import { apiGet, apiPost, isApiError } from "@/lib/api/client";
import { Button } from "@/components/ui/button";
import { PageContainer } from "@/components/ui/PageContainer";
import { PageHeader } from "@/components/ui/PageHeader";
import {
  EmptyState,
  Notice,
  Panel,
  PanelRow,
  StatusBadge,
  StatusBar,
  type Tone,
} from "@/components/ui/Panel";
import { cn } from "@/lib/utils";

/** Detection shells out to GPU and disk tools; give it longer than a vault read. */
const READ_TIMEOUT_MS = 45_000;
const TRACE_TIMEOUT_MS = 90_000;

type Device = {
  kind: string;
  name: string;
  /** Absent when the source could not read health (the sentinel fallback). */
  health_pct?: number | null;
  status: string;
  metric_label: string;
  metric_value: string;
  secondary_label: string;
  secondary_value: string;
  telemetry?: string;
};

type ProfileSource = "live" | "fallback_flag" | "fallback_substituted" | string;

type Hop = {
  hop_id?: string;
  label: string;
  duration_ms: number;
  bytes_moved?: number;
  is_bottleneck?: boolean;
  is_synthetic?: boolean;
  severity?: string;
  reach?: string;
  source?: string;
  notes?: string;
};

type PathPayload = {
  device_path?: string;
  bottleneck_hop?: string;
  bottleneck_label?: string;
  hop_timeline?: Hop[];
  gpu_idle_pct_waiting_on_io?: number | null;
  source?: string;
  degraded?: boolean;
  degraded_reason?: string | null;
  trace_ok?: boolean;
  timings_written?: boolean;
  record_count?: number;
  needs_admin?: boolean;
  adapter?: string;
};

type Routing = {
  model_id?: string;
  quant_level?: string;
  gpu_layers?: number;
  cpu_ram_layers?: number;
  nvme_layers?: number;
  estimated_tok_s?: number;
  estimated_vram_gb?: number;
  offload_strategy?: string;
};

type Payload = {
  generated_at?: string;
  demo_mode?: boolean;
  profile_source?: ProfileSource;
  profile_degraded_reason?: string | null;
  source?: string;
  degraded_reason?: string | null;
  profile?: {
    gpu_name?: string;
    gpu_vram_gb?: number;
    system_ram_gb?: number;
    cpu_cores?: number;
    nvme_model?: string;
    nvme_seq_read_gbps?: number;
  };
  devices?: Device[];
  routing?: Routing;
  path_trace?: PathPayload;
};

type SentinelDevices = {
  source?: string;
  degraded_reason?: string | null;
  ok?: boolean;
  devices?: Array<{
    device_path?: string;
    model?: string;
    serial?: string;
    size_bytes?: number;
    bus_type?: string;
    media_type?: string;
    [key: string]: unknown;
  }>;
};

type Message = { tone: Tone; text: string };

function asHealthDevices(sentinel: SentinelDevices): Payload {
  const devices: Device[] = (sentinel.devices || []).map((d) => ({
    kind: String(d.bus_type || d.media_type || "nvme").toLowerCase(),
    name: String(d.model || d.device_path || "disk"),
    health_pct: null,
    status: sentinel.degraded_reason ? "degraded" : "ok",
    metric_label: "Path",
    metric_value: String(d.device_path || "—"),
    secondary_label: "Serial",
    secondary_value: String(d.serial || "—"),
  }));
  const mock = sentinel.source === "mock";
  return {
    demo_mode: mock,
    profile_source: mock ? "fallback_flag" : "live",
    profile_degraded_reason: sentinel.degraded_reason,
    source: sentinel.source,
    degraded_reason: sentinel.degraded_reason,
    profile: {
      nvme_model: devices[0]?.name,
    },
    devices,
  };
}

type SourceView = { label: string; tone: Tone; title: string; detail: string };

function sourceView(source: ProfileSource | undefined, demoMode: boolean | undefined): SourceView {
  const src = source || (demoMode ? "fallback_flag" : "live");
  if (src === "live") {
    return {
      label: "LIVE",
      tone: "ok",
      title: "Live readings from this computer",
      detail: "Numbers below were read from this machine's hardware.",
    };
  }
  if (src === "fallback_substituted") {
    return {
      label: "PLACEHOLDER HARDWARE",
      tone: "warn",
      title: "Placeholder hardware",
      detail:
        "OpenVault could not read this computer's hardware and filled in typical values. These numbers are not yours.",
    };
  }
  return {
    label: "DEMO",
    tone: "neutral",
    title: "Demo data",
    detail: "OpenVault is running in demo mode, so these are sample readings, not this computer.",
  };
}

/** `what` finishes "could not ...", `retry` finishes "then ...". */
function describeError(err: unknown, what: string, retry: string): string {
  if (isApiError(err)) {
    if (err.kind === "network") return `OpenVault is not answering. Start it, then ${retry}.`;
    if (err.kind === "timeout") return `OpenVault took too long to ${what}. Wait a moment, then ${retry}.`;
    // None of the Detect routes are admin routes, so a 401 here is the HTTP
    // guard refusing a non-local caller; an admin token in Settings would not help.
    if (err.status === 401 || err.status === 403)
      return `OpenVault only answers this on the computer it runs on. Open the console from that computer, then ${retry}.`;
    if (err.status === 404) return `This OpenVault version cannot ${what}. Update OpenVault, then ${retry}.`;
    return `Could not ${what}: ${err.message.replace(/\.$/, "")}. Wait a moment, then ${retry}.`;
  }
  return `Could not ${what}. Wait a moment, then ${retry}.`;
}

function statusTone(status: string): Tone {
  const s = status.toLowerCase();
  if (["good", "ok", "healthy", "live"].includes(s)) return "ok";
  if (["caution", "warn", "warning", "degraded", "slow"].includes(s)) return "warn";
  if (["bad", "critical", "fail", "failed", "error", "hot"].includes(s)) return "error";
  return "neutral";
}

function healthBar(pct: number): string {
  if (pct >= 85) return "bg-success";
  if (pct >= 60) return "bg-warning";
  return "bg-destructive";
}

function hopBar(hop: Hop): string {
  if (hop.is_bottleneck || hop.severity === "hot") return "bg-destructive";
  if (hop.severity === "warn") return "bg-warning";
  return "bg-primary/60";
}

const KIND_ICON: Record<string, typeof Cpu> = {
  gpu: Gauge,
  cpu: Cpu,
  ram: MemoryStick,
  memory: MemoryStick,
};

function kindLabel(kind: string): string {
  const k = kind.toLowerCase();
  if (k === "nvme" || k === "gpu" || k === "cpu" || k === "usb" || k === "ssd") return k.toUpperCase();
  return k.charAt(0).toUpperCase() + k.slice(1);
}

const ACRONYMS = new Set(["cpu", "gpu", "nvme", "ram", "vram", "io", "ssd", "pcie"]);

function humanize(value: string): string {
  const words = value
    .replace(/[_-]+/g, " ")
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .map((w) => (ACRONYMS.has(w.toLowerCase()) ? w.toUpperCase() : w));
  if (words.length === 0) return value;
  const spaced = words.join(" ");
  return spaced.charAt(0).toUpperCase() + spaced.slice(1);
}

function formatMs(ms: number): string {
  if (!Number.isFinite(ms)) return "—";
  return ms >= 100 ? `${Math.round(ms)} ms` : `${ms.toFixed(1)} ms`;
}

function SkeletonCard() {
  return (
    <div className="rounded-xl border border-border bg-card p-5">
      <div className="h-3 w-16 animate-pulse rounded bg-muted" />
      <div className="mt-3 h-4 w-40 animate-pulse rounded bg-muted" />
      <div className="mt-4 h-1.5 w-full animate-pulse rounded-full bg-muted" />
      <div className="mt-4 h-3 w-32 animate-pulse rounded bg-muted" />
    </div>
  );
}

function DeviceCard({ device }: { device: Device }) {
  const Icon = KIND_ICON[device.kind.toLowerCase()] ?? HardDrive;
  const pct =
    typeof device.health_pct === "number" && Number.isFinite(device.health_pct)
      ? Math.max(0, Math.min(100, device.health_pct))
      : null;
  return (
    <div data-glass className="rounded-xl border border-border bg-card p-5">
      <div className="flex items-start justify-between gap-3">
        <div className="flex min-w-0 items-center gap-3">
          <span className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-primary/10 text-primary">
            <Icon className="size-4" />
          </span>
          <div className="min-w-0">
            <p className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
              {kindLabel(device.kind)}
            </p>
            <p className="truncate text-sm font-medium text-foreground" title={device.name}>
              {device.name}
            </p>
          </div>
        </div>
        <StatusBadge tone={statusTone(device.status)}>{humanize(device.status)}</StatusBadge>
      </div>

      <div className="mt-4">
        <div className="flex items-center justify-between text-xs">
          <span className="text-muted-foreground">Health</span>
          <span className="font-medium tabular-nums text-foreground">
            {pct === null ? "Not read" : `${pct}%`}
          </span>
        </div>
        <div className="mt-1.5 h-1.5 w-full overflow-hidden rounded-full bg-muted">
          {pct !== null ? (
            <div className={cn("h-full rounded-full", healthBar(pct))} style={{ width: `${pct}%` }} />
          ) : null}
        </div>
      </div>

      <dl className="mt-4 space-y-1.5 text-xs">
        <div className="flex items-center justify-between gap-3">
          <dt className="text-muted-foreground">{device.metric_label}</dt>
          <dd className="truncate font-medium text-foreground" title={device.metric_value}>
            {device.metric_value}
          </dd>
        </div>
        <div className="flex items-center justify-between gap-3">
          <dt className="text-muted-foreground">{device.secondary_label}</dt>
          <dd className="truncate font-medium text-foreground" title={device.secondary_value}>
            {device.secondary_value}
          </dd>
        </div>
      </dl>
      {device.telemetry ? (
        <p className="mt-3 border-t border-border pt-3 font-mono text-[11px] text-muted-foreground">
          via {device.telemetry}
        </p>
      ) : null}
    </div>
  );
}

export default function DetectPage() {
  const [data, setData] = useState<Payload | null>(null);
  const [path, setPath] = useState<PathPayload | null>(null);
  const [err, setErr] = useState("");
  const [pathErr, setPathErr] = useState("");
  const [loading, setLoading] = useState(true);
  const [via, setVia] = useState<"health" | "sentinel" | "">("");
  const [tracing, setTracing] = useState(false);
  const [traceMsg, setTraceMsg] = useState<Message | null>(null);
  const acRef = useRef<AbortController | null>(null);

  const load = useCallback(async () => {
    acRef.current?.abort();
    const ac = new AbortController();
    acRef.current = ac;
    setErr("");
    setPathErr("");
    setLoading(true);
    const opts = { signal: ac.signal, timeoutMs: READ_TIMEOUT_MS };
    try {
      const [health, observed] = await Promise.allSettled([
        apiGet<Payload>("/api/health/devices", opts),
        apiGet<PathPayload>("/api/observe/path", opts),
      ]);
      if (ac.signal.aborted) return;

      let payload: Payload | null = null;
      let viaPath: "health" | "sentinel" = "health";
      if (health.status === "fulfilled") {
        payload = health.value;
      } else {
        try {
          const sentinel = await apiGet<SentinelDevices>("/api/sentinel/devices", {
            ...opts,
            query: { mock: "true" },
          });
          payload = asHealthDevices(sentinel);
          viaPath = "sentinel";
        } catch {
          if (ac.signal.aborted) return;
          setErr(describeError(health.reason, "read this computer's hardware", "press Refresh"));
        }
      }
      if (ac.signal.aborted) return;

      if (payload) {
        setData(payload);
        setVia(viaPath);
      }
      if (observed.status === "fulfilled") {
        setPath(observed.value);
      } else if (payload?.path_trace) {
        setPath(payload.path_trace);
      } else {
        setPath(null);
        setPathErr(describeError(observed.reason, "read the data path", "press Refresh"));
      }
    } finally {
      if (acRef.current === ac) setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
    return () => acRef.current?.abort();
  }, [load]);

  async function runTrace() {
    setTracing(true);
    setTraceMsg(null);
    try {
      const res = await apiPost<PathPayload>("/api/observe/trace", {}, { timeoutMs: TRACE_TIMEOUT_MS });
      setPath(res);
      setPathErr("");
      if (res.needs_admin) {
        setTraceMsg({
          tone: "warn",
          text: "A live trace needs OpenVault running as Administrator. Restart it that way, then run the trace again.",
        });
      } else if (res.trace_ok === false) {
        setTraceMsg({ tone: "warn", text: "The trace did not finish. Open Details below for the reason." });
      } else if ((res.adapter ?? "").toLowerCase().includes("mock")) {
        setTraceMsg({
          tone: "ok",
          text: `Ran a demo trace (${res.record_count ?? 0} commands). Turn off demo mode to time this computer.`,
        });
      } else if (res.source !== "live") {
        setTraceMsg({
          tone: "warn",
          text: "The trace ran, but the live timings could not be read back. Open Details below for the reason.",
        });
      } else {
        setTraceMsg({ tone: "ok", text: `Timed ${res.record_count ?? 0} NVMe commands on this computer.` });
      }
    } catch (e) {
      setTraceMsg({ tone: "error", text: describeError(e, "run a trace", "run the trace again") });
    } finally {
      setTracing(false);
    }
  }

  const p = data?.profile || {};
  const view = sourceView(data?.profile_source, data?.demo_mode);
  const degraded = data?.profile_degraded_reason || data?.degraded_reason || null;
  const devices = data?.devices || [];
  const hops = path?.hop_timeline || [];
  const maxMs = hops.reduce((m, h) => Math.max(m, Number(h.duration_ms) || 0), 0);
  const pathSource = path?.source || data?.source || (data?.demo_mode ? "mock" : "live");
  const pathLive = pathSource === "live";
  const routing = data?.routing;
  const hostLine =
    via === "sentinel"
      ? p.nvme_model || "Storage devices"
      : [p.gpu_name || "CPU host", p.nvme_model || "storage"].join(" · ");
  const firstLoad = loading && !data;

  return (
    <PageContainer>
      <PageHeader
        title="Detect"
        description="What this computer has for running AI models, and where data slows down on its way to the GPU."
        actions={
          <Button type="button" variant="outline" size="sm" onClick={() => void load()} disabled={loading}>
            <RefreshCw className={cn(loading && "animate-spin")} />
            {loading ? "Reading..." : "Refresh"}
          </Button>
        }
      />

      <div className="space-y-6">
        {firstLoad ? (
          <StatusBar
            icon={<Activity />}
            title="Reading this computer's hardware..."
            detail="This can take a few seconds the first time."
          />
        ) : data ? (
          <StatusBar
            tone={view.tone}
            icon={<Activity />}
            title={
              <span className="flex flex-wrap items-center gap-2">
                {hostLine}
                <StatusBadge tone={view.tone}>{view.label}</StatusBadge>
              </span>
            }
            detail={
              via === "sentinel"
                ? "The hardware summary did not load, so this shows a sample drive, not this computer. Press Refresh to try again."
                : `${view.title}. ${view.detail}`
            }
          />
        ) : null}

        {err ? <Notice tone="error">{err}</Notice> : null}

        <section aria-labelledby="detect-devices">
          <h2 id="detect-devices" className="mb-3 text-sm font-semibold text-foreground">
            Devices
          </h2>
          {firstLoad ? (
            <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
              <SkeletonCard />
              <SkeletonCard />
              <SkeletonCard />
            </div>
          ) : devices.length > 0 ? (
            <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
              {devices.map((d) => (
                <DeviceCard key={d.name + d.kind} device={d} />
              ))}
            </div>
          ) : (
            <EmptyState
              icon={<HardDrive />}
              title={data ? "No devices reported" : "No hardware readout yet"}
              description={
                data
                  ? "OpenVault did not list any hardware. Press Refresh to read again."
                  : "Press Refresh once OpenVault is running."
              }
            />
          )}
        </section>

        <div className="grid gap-6 xl:grid-cols-5">
          <Panel
            className="xl:col-span-3"
            title="Data path"
            description="Time spent at each step moving model data from disk to the GPU."
            actions={
              <>
                {path ? (
                  <StatusBadge tone={pathLive ? "ok" : "neutral"}>
                    {pathLive ? "Live capture" : "Sample timings"}
                  </StatusBadge>
                ) : null}
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={tracing}
                  onClick={() => void runTrace()}
                >
                  <Timer />
                  {tracing ? "Tracing..." : "Run trace"}
                </Button>
              </>
            }
          >
            {firstLoad ? (
              <div className="space-y-3">
                {[0, 1, 2, 3].map((i) => (
                  <div key={i} className="h-8 animate-pulse rounded-lg bg-muted" />
                ))}
              </div>
            ) : hops.length > 0 ? (
              <>
                <div className="mb-4 flex flex-col gap-1 rounded-lg bg-muted/40 px-3 py-2.5 text-sm sm:flex-row sm:items-center sm:justify-between">
                  <span className="text-foreground">
                    Slowest step:{" "}
                    <strong className="font-semibold">{path?.bottleneck_label || "none found"}</strong>
                  </span>
                  {typeof path?.gpu_idle_pct_waiting_on_io === "number" ? (
                    <span className="text-xs text-muted-foreground">
                      GPU waits on data {path.gpu_idle_pct_waiting_on_io.toFixed(1)}% of the time
                    </span>
                  ) : null}
                </div>
                <ol className="space-y-3">
                  {hops.map((hop, i) => {
                    const ms = Number(hop.duration_ms) || 0;
                    const width = maxMs > 0 ? Math.max(2, (ms / maxMs) * 100) : 0;
                    return (
                      <li key={hop.hop_id || `${hop.label}-${i}`}>
                        <div className="flex items-center justify-between gap-3 text-xs">
                          <span className="flex min-w-0 items-center gap-2">
                            <span
                              className={cn(
                                "truncate font-medium",
                                hop.is_bottleneck ? "text-destructive" : "text-foreground",
                              )}
                            >
                              {hop.label}
                            </span>
                            {hop.reach ? (
                              <span className="hidden truncate text-muted-foreground sm:inline">
                                {hop.reach}
                              </span>
                            ) : null}
                            {hop.is_synthetic ? <StatusBadge>estimated</StatusBadge> : null}
                          </span>
                          <span className="shrink-0 tabular-nums text-muted-foreground">
                            {formatMs(ms)}
                          </span>
                        </div>
                        <div className="mt-1.5 h-1.5 w-full overflow-hidden rounded-full bg-muted">
                          <div
                            className={cn("h-full rounded-full", hopBar(hop))}
                            style={{ width: `${width}%` }}
                          />
                        </div>
                      </li>
                    );
                  })}
                </ol>
                {!pathLive ? (
                  <p className="mt-4 text-xs text-muted-foreground">
                    These are sample timings. Run a trace to time real NVMe commands. On Windows that
                    needs OpenVault running as Administrator.
                  </p>
                ) : null}
              </>
            ) : (
              <EmptyState
                icon={<Timer />}
                title="No path timings yet"
                description="Run a trace to time each step from disk to GPU."
              />
            )}
            {pathErr ? <Notice tone="error" className="mt-3">{pathErr}</Notice> : null}
            {traceMsg ? (
              <Notice tone={traceMsg.tone} className="mt-3">
                {traceMsg.text}
              </Notice>
            ) : null}
          </Panel>

          <Panel
            flush
            className="xl:col-span-2"
            title="Model fit"
            description={
              routing?.model_id
                ? `Estimated split for ${routing.model_id} on this hardware.`
                : "How a model would be split across GPU, RAM and disk."
            }
          >
            {firstLoad ? (
              <div className="space-y-3 px-6 py-4">
                {[0, 1, 2].map((i) => (
                  <div key={i} className="h-6 animate-pulse rounded bg-muted" />
                ))}
              </div>
            ) : routing ? (
              <>
                {routing.quant_level ? (
                  <PanelRow label="Quantization">
                    <span className="font-mono text-xs text-foreground">{routing.quant_level}</span>
                  </PanelRow>
                ) : null}
                <PanelRow label="Layers">
                  <span className="text-xs text-foreground">
                    {routing.gpu_layers ?? 0} on GPU · {routing.cpu_ram_layers ?? 0} in RAM ·{" "}
                    {routing.nvme_layers ?? 0} on disk
                  </span>
                </PanelRow>
                {typeof routing.estimated_tok_s === "number" ? (
                  <PanelRow label="Estimated speed">
                    <span className="text-xs tabular-nums text-foreground">
                      about {routing.estimated_tok_s.toFixed(0)} tokens/s
                    </span>
                  </PanelRow>
                ) : null}
                {typeof routing.estimated_vram_gb === "number" ? (
                  <PanelRow label="Estimated VRAM">
                    <span className="text-xs tabular-nums text-foreground">
                      {routing.estimated_vram_gb.toFixed(1)} GB
                      {typeof p.gpu_vram_gb === "number" ? ` of ${p.gpu_vram_gb} GB` : ""}
                    </span>
                  </PanelRow>
                ) : null}
                {routing.offload_strategy ? (
                  <PanelRow label="Strategy">
                    <span className="text-xs text-foreground">{humanize(routing.offload_strategy)}</span>
                  </PanelRow>
                ) : null}
              </>
            ) : (
              <div className="p-6">
                <EmptyState
                  icon={<Cpu />}
                  title="No model estimate"
                  description="OpenVault did not send a model estimate for this hardware."
                />
              </div>
            )}
          </Panel>
        </div>

        {data || path ? (
          <details className="rounded-xl border border-border bg-card px-6 py-4 text-xs text-muted-foreground">
            <summary className="cursor-pointer select-none text-sm font-medium text-foreground">
              Details
            </summary>
            <dl className="mt-3 grid gap-x-6 gap-y-1.5 font-mono sm:grid-cols-[max-content_minmax(0,1fr)]">
              <dt>profile_source</dt>
              <dd className="break-all text-foreground">{data?.profile_source || "—"}</dd>
              <dt>demo_mode</dt>
              <dd className="text-foreground">
                {data?.demo_mode
                  ? via === "sentinel"
                    ? "true (fixture device)"
                    : "true (OpenVault started with --mock-health)"
                  : "false"}
              </dd>
              <dt>path_trace source</dt>
              <dd className="text-foreground">{pathSource.toUpperCase()}</dd>
              <dt>read via</dt>
              <dd className="text-foreground">
                {via === "sentinel" ? "/api/sentinel/devices (fixture)" : "/api/health/devices"}
              </dd>
              {data?.generated_at ? (
                <>
                  <dt>generated_at</dt>
                  <dd className="break-all text-foreground">{data.generated_at}</dd>
                </>
              ) : null}
              {path?.device_path ? (
                <>
                  <dt>trace device</dt>
                  <dd className="break-all text-foreground">{path.device_path}</dd>
                </>
              ) : null}
              {path?.adapter ? (
                <>
                  <dt>trace adapter</dt>
                  <dd className="break-all text-foreground">{path.adapter}</dd>
                </>
              ) : null}
              {degraded ? (
                <>
                  <dt>profile note</dt>
                  <dd className="break-all text-warning">{degraded}</dd>
                </>
              ) : null}
              {path?.degraded_reason ? (
                <>
                  <dt>path note</dt>
                  <dd className="break-all text-warning">{path.degraded_reason}</dd>
                </>
              ) : null}
            </dl>
          </details>
        ) : null}
      </div>
    </PageContainer>
  );
}
