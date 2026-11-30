"use client";

/** Tiny status history from GET /api/keys/{id}/health samples. One tick per check. */

export type SparkSample = {
  t: number;
  status: string;
  latency_ms?: number | null;
};

function tone(status: string): string {
  if (status === "ok") return "bg-success";
  if (status === "rate_limit") return "bg-warning";
  if (status === "auth_fail" || status === "error" || status === "timeout") {
    return "bg-destructive";
  }
  return "bg-muted-foreground/40";
}

const STATUS_WORDS: Record<string, string> = {
  ok: "Working",
  auth_fail: "Rejected",
  rate_limit: "Over its limit",
  timeout: "No answer",
  error: "Could not reach",
  unknown: "Not tested",
};

function describeSample(s: SparkSample): string {
  const when = new Date(s.t * 1000).toLocaleString();
  const words = STATUS_WORDS[s.status] ?? "Unknown";
  const speed = s.latency_ms != null ? `, ${Math.round(s.latency_ms)} ms` : "";
  return `${when}: ${words}${speed}`;
}

function formatPct(value: number): string {
  const rounded = Math.round(value * 10) / 10;
  return `${Number.isInteger(rounded) ? rounded.toFixed(0) : rounded.toFixed(1)}%`;
}

export function KeyHealthSpark({
  samples,
  uptimePct,
  p95Ms,
}: {
  samples: SparkSample[];
  uptimePct: number | null;
  p95Ms: number | null;
}) {
  const dots = samples.slice(-24);
  const enough = dots.length >= 3 && uptimePct != null;
  const caption = enough
    ? `Up ${formatPct(uptimePct)} of the last day` +
      (p95Ms != null ? `. Usually answers within ${Math.round(p95Ms)} ms.` : ".")
    : "Not enough checks yet to show a history.";

  return (
    <div className="mt-2 flex flex-col gap-1">
      {dots.length > 0 ? (
        <div className="flex h-3 items-end justify-start gap-0.5" aria-hidden>
          {dots.map((s, i) => (
            <span
              key={`${s.t}-${i}`}
              className={`w-1.5 shrink-0 rounded-sm ${tone(s.status)}`}
              style={{
                height: `${Math.max(30, Math.min(100, ((s.latency_ms ?? 50) / 500) * 100))}%`,
              }}
              title={describeSample(s)}
            />
          ))}
        </div>
      ) : null}
      <p className="text-[11px] text-muted-foreground">{caption}</p>
    </div>
  );
}
