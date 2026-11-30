/**
 * Shared page building blocks. Every console page uses the same few shapes so
 * the app reads as one product:
 *
 *  - Panel:       a card. Title and description on the left, actions on the
 *                 right of the same row, body below, optional footer row.
 *  - PanelRow:    one setting or fact. Label on the left, control on the right.
 *                 Put several inside <Panel flush> and they get dividers.
 *  - StatusBar:   one-line state strip (icon, title, detail, actions).
 *  - StatusBadge: small pill for a state word.
 *  - EmptyState:  what to show when a list has nothing yet.
 *  - Notice:      a one-line result or error under an action.
 */

import type { ReactNode } from "react";
import { cn } from "@/lib/utils";

export type Tone = "neutral" | "ok" | "warn" | "error" | "info";

const BADGE_TONE: Record<Tone, string> = {
  neutral: "bg-muted text-muted-foreground",
  ok: "bg-success/15 text-success",
  warn: "bg-warning/15 text-warning",
  error: "bg-destructive/10 text-destructive",
  info: "bg-primary/10 text-primary",
};

const BAR_TONE: Record<Tone, string> = {
  neutral: "border-border bg-card",
  ok: "border-border bg-card",
  warn: "border-warning-border bg-warning-bg",
  error: "border-destructive/30 bg-destructive/5",
  info: "border-border bg-card",
};

const ICON_TONE: Record<Tone, string> = {
  neutral: "bg-muted text-muted-foreground",
  ok: "bg-success/15 text-success",
  warn: "bg-warning/15 text-warning",
  error: "bg-destructive/10 text-destructive",
  info: "bg-primary/10 text-primary",
};

const NOTICE_TONE: Record<Tone, string> = {
  neutral: "text-muted-foreground",
  ok: "text-success",
  warn: "text-warning",
  error: "text-destructive",
  info: "text-muted-foreground",
};

export function Panel({
  title,
  description,
  actions,
  footer,
  flush = false,
  className,
  bodyClassName,
  children,
  id,
  testId,
}: {
  title?: ReactNode;
  description?: ReactNode;
  /** Buttons for the header row. They sit on the right, on one line. */
  actions?: ReactNode;
  /** Footer row under a divider: hint on the left, button on the right. */
  footer?: ReactNode;
  /** No body padding; children are rows (PanelRow) or a table with dividers. */
  flush?: boolean;
  className?: string;
  bodyClassName?: string;
  children?: ReactNode;
  id?: string;
  testId?: string;
}) {
  const hasHead = Boolean(title || description || actions);
  return (
    <section
      id={id}
      data-testid={testId}
      className={cn("rounded-xl border border-border bg-card", className)}
    >
      {hasHead ? (
        <div
          className={cn(
            "flex flex-col gap-3 px-6 pt-5 sm:flex-row sm:items-start sm:justify-between",
            flush ? "border-b border-border pb-4" : "pb-0",
          )}
        >
          <div className="min-w-0">
            {title ? (
              <h2 className="text-base font-semibold tracking-tight text-foreground">{title}</h2>
            ) : null}
            {description ? (
              <p className="mt-1 text-sm text-muted-foreground">{description}</p>
            ) : null}
          </div>
          {actions ? (
            <div className="flex shrink-0 flex-wrap items-center gap-2">{actions}</div>
          ) : null}
        </div>
      ) : null}
      {children !== undefined && children !== null ? (
        <div
          className={cn(
            flush ? "divide-y divide-border" : hasHead ? "px-6 pb-6 pt-4" : "p-6",
            bodyClassName,
          )}
        >
          {children}
        </div>
      ) : hasHead && !flush ? (
        <div className="pb-5" />
      ) : null}
      {footer ? (
        <div className="flex flex-col gap-3 border-t border-border px-6 py-4 sm:flex-row sm:items-center sm:justify-between">
          {footer}
        </div>
      ) : null}
    </section>
  );
}

export function PanelRow({
  label,
  description,
  children,
  className,
}: {
  label: ReactNode;
  description?: ReactNode;
  /** The control or value. Sits on the right, on one line. */
  children?: ReactNode;
  className?: string;
}) {
  return (
    <div
      className={cn(
        "flex flex-col gap-3 px-6 py-4 sm:flex-row sm:items-center sm:justify-between",
        className,
      )}
    >
      <div className="min-w-0">
        <div className="text-sm font-medium text-foreground">{label}</div>
        {description ? (
          <div className="mt-0.5 text-xs text-muted-foreground">{description}</div>
        ) : null}
      </div>
      {children !== undefined && children !== null ? (
        <div className="flex shrink-0 flex-wrap items-center gap-2">{children}</div>
      ) : null}
    </div>
  );
}

export function StatusBar({
  tone = "neutral",
  icon,
  title,
  detail,
  actions,
  className,
  testId,
}: {
  tone?: Tone;
  icon?: ReactNode;
  title: ReactNode;
  detail?: ReactNode;
  actions?: ReactNode;
  className?: string;
  testId?: string;
}) {
  return (
    <div
      data-glass
      data-testid={testId}
      className={cn(
        "flex flex-col gap-3 rounded-xl border px-4 py-3 sm:flex-row sm:items-center sm:justify-between",
        BAR_TONE[tone],
        className,
      )}
    >
      <div className="flex min-w-0 items-center gap-3">
        {icon ? (
          <span
            className={cn(
              "flex size-8 shrink-0 items-center justify-center rounded-full [&_svg]:size-4",
              ICON_TONE[tone],
            )}
          >
            {icon}
          </span>
        ) : null}
        <div className="min-w-0">
          <div className="text-sm font-medium text-foreground">{title}</div>
          {detail ? <div className="text-xs text-muted-foreground">{detail}</div> : null}
        </div>
      </div>
      {actions ? <div className="flex shrink-0 flex-wrap items-center gap-2">{actions}</div> : null}
    </div>
  );
}

export function StatusBadge({
  tone = "neutral",
  children,
  className,
}: {
  tone?: Tone;
  children: ReactNode;
  className?: string;
}) {
  return (
    <span
      className={cn(
        "inline-flex items-center gap-1 whitespace-nowrap rounded-full px-2 py-0.5 text-[11px] font-medium",
        BADGE_TONE[tone],
        className,
      )}
    >
      {children}
    </span>
  );
}

export function EmptyState({
  icon,
  title,
  description,
  action,
  className,
}: {
  icon?: ReactNode;
  title: ReactNode;
  description?: ReactNode;
  action?: ReactNode;
  className?: string;
}) {
  return (
    <div
      className={cn(
        "flex flex-col items-center rounded-lg border border-dashed border-border px-4 py-8 text-center",
        className,
      )}
    >
      {icon ? (
        <span className="mb-3 flex size-10 items-center justify-center rounded-full bg-muted text-muted-foreground [&_svg]:size-5">
          {icon}
        </span>
      ) : null}
      <p className="text-sm font-medium text-foreground">{title}</p>
      {description ? (
        <p className="mt-1 max-w-sm text-xs text-muted-foreground">{description}</p>
      ) : null}
      {action ? <div className="mt-4">{action}</div> : null}
    </div>
  );
}

export function Notice({
  tone = "neutral",
  children,
  className,
}: {
  tone?: Tone;
  children: ReactNode;
  className?: string;
}) {
  return (
    <p role="status" className={cn("text-xs", NOTICE_TONE[tone], className)}>
      {children}
    </p>
  );
}
