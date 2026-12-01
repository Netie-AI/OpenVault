import type { ReactNode } from "react";
import { cn } from "@/lib/utils";

export type TechnicalRow = readonly [label: string, value: string | number | boolean | null | undefined];

export interface TechnicalDetailsProps {
  /** Label and value pairs. Rows with an empty value are left out. */
  rows?: readonly TechnicalRow[];
  /** Raw data (a string, or anything JSON can print), shown in a scrolling box. */
  value?: unknown;
  /** Anything else to tuck away. Shown after rows and value. */
  children?: ReactNode;
  /** Summary text. Defaults to "Technical details". */
  summary?: string;
  /** Open by default. Leave off: the point is to keep wire details out of the way. */
  defaultOpen?: boolean;
  className?: string;
}

function hasValue(value: unknown): boolean {
  if (value === null || value === undefined) return false;
  if (typeof value === "string") return value.trim().length > 0;
  return true;
}

function printable(value: unknown): string {
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value, null, 2) ?? String(value);
  } catch {
    return String(value);
  }
}

/**
 * A collapsed "Technical details" block. Pages move wire strings here (ids,
 * env var names, raw JSON, wrap methods) so the main copy stays plain. Renders
 * nothing when there is nothing to show.
 */
export function TechnicalDetails({
  rows,
  value,
  children,
  summary = "Technical details",
  defaultOpen = false,
  className,
}: TechnicalDetailsProps) {
  const shown = (rows ?? []).filter((row) => hasValue(row[1]));
  const showValue = hasValue(value);
  if (shown.length === 0 && !showValue && !children) return null;

  return (
    <details className={cn("text-xs text-muted-foreground", className)} open={defaultOpen}>
      <summary className="w-fit cursor-pointer select-none rounded font-medium text-foreground/80 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40">
        {summary}
      </summary>
      <div className="mt-2 space-y-2">
        {shown.length > 0 && (
          <dl className="space-y-1.5">
            {shown.map(([label, rowValue]) => (
              <div key={label} className="min-w-0">
                <dt className="inline text-muted-foreground">{label}: </dt>
                <dd className="inline break-all font-mono text-foreground">{String(rowValue)}</dd>
              </div>
            ))}
          </dl>
        )}
        {showValue && (
          <pre className="max-h-64 overflow-auto whitespace-pre-wrap break-all rounded-lg border border-border bg-background p-3 font-mono text-[11px] text-foreground">
            {printable(value)}
          </pre>
        )}
        {children}
      </div>
    </details>
  );
}

export default TechnicalDetails;
