"use client";

/** Tiny status sparkline from GET /api/keys/{id}/health samples. */

import { cn } from "@/lib/utils";

export type SparkSample = {
  t: number;
  status: string;
  latency_ms?: number | null;
};

const STATUS_WORD: Record<string, string> = {
  ok: "Working",
  rate_limit: "Rate limited",
  quota_exhausted: "Quota used up",
  auth_fail: "Rejected",
  error: "Unreachable",
  timeout: "Timed out",
  unknown: "Not tested",
};

function tone(status: string): string {
  if (status === "ok") return "bg-success";
  if (status === "rate_limit" || status === "quota_exhausted") return "bg-warning";
  if (status === "auth_fail" || status === "error" || status === "timeout") {
    return "bg-destructive";
  }
  return "bg-muted-foreground/40";
}

function formatUptime(pct: number): string {
  return Number.isInteger(pct) ? `${pct}%` : `${pct.toFixed(1)}%`;
}

export function KeyHealthSpark({
  samples,
  uptimePct,
  p95Ms,
  className,
}: {
  samples: SparkSample[];
  uptimePct: number | null;
  p95Ms: number | null;
  className?: string;
}) {
  const dots = samples.slice(-24);
  const caption =
    dots.length >= 3 && uptimePct != null
      ? `${formatUptime(uptimePct)} up (24h)${p95Ms != null ? ` · p95 ${Math.round(p95Ms)} ms` : ""}`
      : "Not enough checks yet";

  return (
    <div className={cn("flex items-center gap-2", className)}>
      <div className="flex h-3 w-16 shrink-0 items-end gap-px" role="img" aria-label={caption}>
        {dots.length === 0 ? (
          <span className="h-1 w-full rounded-sm bg-muted" />
        ) : (
          dots.map((s, i) => (
            <span
              key={`${s.t}-${i}`}
              className={cn("min-w-[2px] flex-1 rounded-sm", tone(s.status))}
              style={{
                height: `${Math.max(25, Math.min(100, ((s.latency_ms ?? 50) / 500) * 100))}%`,
              }}
              title={`${STATUS_WORD[s.status] ?? s.status}${
                s.latency_ms != null ? `, ${Math.round(s.latency_ms)} ms` : ""
              }`}
            />
          ))
        )}
      </div>
      <span className="truncate text-[11px] text-muted-foreground">{caption}</span>
    </div>
  );
}
