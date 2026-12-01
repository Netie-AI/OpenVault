import type { ReactNode } from "react";
import { cn } from "@/lib/utils";

/** `muted` is the same as `neutral`; both names are in use across pages. */
export type StatusTone = "success" | "warning" | "danger" | "info" | "neutral" | "muted";

const TONE: Record<StatusTone, { box: string; dot: string }> = {
  success: { box: "border-success-border bg-success-bg text-success", dot: "bg-success" },
  warning: { box: "border-warning-border bg-warning-bg text-warning", dot: "bg-warning" },
  danger: { box: "border-danger-border bg-danger-bg text-danger", dot: "bg-danger" },
  info: { box: "border-info-border bg-info-bg text-info", dot: "bg-info" },
  neutral: {
    box: "border-border bg-muted/40 text-muted-foreground",
    dot: "bg-muted-foreground/60",
  },
  muted: {
    box: "border-border bg-muted/40 text-muted-foreground",
    dot: "bg-muted-foreground/60",
  },
};

export interface StatusBadgeProps {
  tone: StatusTone;
  /** A few plain words: "Ready", "Not ready", "Failed", "Practice run". */
  children: ReactNode;
  /** Hide the dot, e.g. when an icon sits next to the badge already. */
  dot?: boolean;
  className?: string;
}

/**
 * The one status look for every page: a small pill with a coloured dot and
 * words. Colour is never the only signal, so the words must say the state.
 */
export function StatusBadge({ tone, children, dot = true, className }: StatusBadgeProps) {
  const style = TONE[tone] ?? TONE.neutral;
  return (
    <span
      className={cn(
        "inline-flex max-w-full shrink-0 items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-xs font-medium",
        style.box,
        className,
      )}
    >
      {dot && <span aria-hidden="true" className={cn("size-1.5 shrink-0 rounded-full", style.dot)} />}
      <span className="min-w-0 truncate">{children}</span>
    </span>
  );
}

export default StatusBadge;
