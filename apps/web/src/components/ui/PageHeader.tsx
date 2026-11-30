import type { ReactNode } from "react";
import { cn } from "@/lib/utils";

export interface PageHeaderProps {
  title: ReactNode;
  /** One or two plain sentences: what the page is for, then what to do. */
  description?: ReactNode;
  /** Small label above the title, e.g. the section a sub-page belongs to. */
  eyebrow?: ReactNode;
  /** Buttons on the right (a Refresh, the page's one main action). Wraps below on phones. */
  actions?: ReactNode;
  className?: string;
}

/**
 * Shared page header: one rhythm for every page. Title, an optional short
 * description (kept to a readable line length) and an optional actions slot.
 *
 * Spacing: the header owns the gap under itself (mb-8). Pages that still wrap
 * PageHeader in their own `flex … mb-*` row next to a button get that row's
 * margin only: the header drops its own margin when its parent's class list
 * contains "flex" (flex, inline-flex, sm:flex, lg:flex, or a flex-1 cell of
 * such a row). That keeps old call sites from doubling the gap; new call sites
 * should pass the button through `actions` instead of wrapping. Outside such a
 * row, className="mb-0" (or another mb-*) sets the gap by hand.
 */
export function PageHeader({ title, description, eyebrow, actions, className }: PageHeaderProps) {
  return (
    <div
      className={cn(
        "mb-8 flex min-w-0 flex-wrap items-start justify-between gap-x-6 gap-y-4",
        "[[class*=flex]>&]:mb-0",
        className,
      )}
    >
      <div className="min-w-0 flex-[1_1_18rem]">
        {eyebrow && (
          <p className="mb-1.5 text-xs font-medium uppercase tracking-wide text-muted-foreground">
            {eyebrow}
          </p>
        )}
        <h1 className="text-xl font-semibold tracking-tight text-foreground sm:text-2xl">
          {title}
        </h1>
        {description && (
          <p className="mt-2 max-w-2xl text-sm leading-relaxed text-muted-foreground">
            {description}
          </p>
        )}
      </div>
      {actions && <div className="flex shrink-0 flex-wrap items-center gap-2">{actions}</div>}
    </div>
  );
}

export default PageHeader;
