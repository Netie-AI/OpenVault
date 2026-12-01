import type { ReactNode } from "react";
import type { LucideIcon } from "lucide-react";
import { cn } from "@/lib/utils";

interface StatCardProps {
  /** The headline figure, already formatted ("18", "4.2 TB", "97%"). */
  number: string;
  label: string;
  icon?: LucideIcon;
  /** Semantic tone for the figure — use for health/threshold readouts. */
  tone?: "default" | "success" | "warning" | "danger";
  /** One short line under the label, e.g. what to do when the number is off. */
  hint?: ReactNode;
  /** "center" (default) for hero grids, "start" for dense dashboards. */
  align?: "center" | "start";
  className?: string;
}

const TONE_TEXT: Record<NonNullable<StatCardProps["tone"]>, string> = {
  default: "text-foreground",
  success: "text-success",
  warning: "text-warning",
  danger: "text-danger",
};

/**
 * Single-figure tile for overview grids. Same padding as Card (p-5 / sm:p-6)
 * so a row of stats lines up with the cards around it.
 *
 * Retokened from the vendor original, which was `bg-white/5` + `text-white` —
 * invisible on a light theme.
 */
export default function StatCard({
  number,
  label,
  icon: Icon,
  tone = "default",
  hint,
  align = "center",
  className,
}: StatCardProps) {
  const centered = align === "center";
  return (
    <div
      className={cn(
        "rounded-2xl border border-border bg-card p-5 sm:p-6",
        centered ? "text-center" : "text-start",
        className,
      )}
    >
      {Icon && (
        <Icon
          className={cn("mb-3 size-5 text-muted-foreground", centered && "mx-auto")}
          aria-hidden="true"
        />
      )}
      <div className={cn("mb-1 text-3xl font-semibold tabular-nums", TONE_TEXT[tone])}>
        {number}
      </div>
      <div className="text-sm text-muted-foreground">{label}</div>
      {hint && <div className="mt-2 text-xs leading-snug text-muted-foreground">{hint}</div>}
    </div>
  );
}
