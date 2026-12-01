"use client";

import React, { useRef } from "react";
import { cn } from "@/lib/utils";

export interface TabDef<K extends string = string> {
  key: K;
  label: string;
  icon?: React.ComponentType<{ className?: string }>;
  /** When true the tab is not rendered (e.g. a tab that only applies to some devices). */
  hidden?: boolean;
}

interface TabsProps<K extends string> {
  tabs: TabDef<K>[];
  value: K;
  onChange: (key: K) => void;
  className?: string;
  /** Names the tab list for screen readers, e.g. "Ways to add a key". */
  ariaLabel?: string;
  /**
   * When set, each tab gets id `${idPrefix}-tab-${key}` and points at a panel
   * with id `${idPrefix}-panel-${key}`. The caller renders that panel id.
   */
  idPrefix?: string;
}

/**
 * Underline tab strip. Controlled: the caller owns the active `value`.
 *
 * Tabs wrap onto a second line on narrow screens instead of scrolling out of
 * sight, so every tab stays visible on a phone. Left/Right arrows, Home and End
 * move between tabs (and select them), as screen-reader users expect.
 */
export function Tabs<K extends string>({
  tabs,
  value,
  onChange,
  className = "",
  ariaLabel,
  idPrefix,
}: TabsProps<K>) {
  const listRef = useRef<HTMLDivElement>(null);
  const visible = tabs.filter((tab) => !tab.hidden);
  const activeIndex = visible.findIndex((tab) => tab.key === value);

  const select = (index: number) => {
    if (visible.length === 0) return;
    const next = visible[(index + visible.length) % visible.length];
    if (!next) return;
    onChange(next.key);
    listRef.current
      ?.querySelector<HTMLButtonElement>(`[data-tab-key="${CSS.escape(next.key)}"]`)
      ?.focus();
  };

  const onKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    const from = activeIndex < 0 ? 0 : activeIndex;
    if (event.key === "ArrowRight") {
      event.preventDefault();
      select(from + 1);
    } else if (event.key === "ArrowLeft") {
      event.preventDefault();
      select(from - 1);
    } else if (event.key === "Home") {
      event.preventDefault();
      select(0);
    } else if (event.key === "End") {
      event.preventDefault();
      select(visible.length - 1);
    }
  };

  return (
    <div
      ref={listRef}
      role="tablist"
      aria-label={ariaLabel}
      onKeyDown={onKeyDown}
      className={cn("flex flex-wrap items-center gap-x-1 border-b border-border", className)}
    >
      {visible.map(({ key, label, icon: Icon }, index) => {
        const active = key === value;
        // With no tab matching `value`, the first one still takes Tab focus.
        const focusable = active || (activeIndex < 0 && index === 0);
        return (
          <button
            key={key}
            type="button"
            role="tab"
            data-tab-key={key}
            id={idPrefix ? `${idPrefix}-tab-${key}` : undefined}
            aria-controls={idPrefix ? `${idPrefix}-panel-${key}` : undefined}
            aria-selected={active}
            tabIndex={focusable ? 0 : -1}
            onClick={() => onChange(key)}
            className={cn(
              "relative -mb-px inline-flex items-center gap-2 whitespace-nowrap rounded-t-lg px-3 py-2.5 text-sm font-medium transition-colors sm:px-4",
              "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40",
              active ? "text-foreground" : "text-muted-foreground hover:text-foreground",
            )}
          >
            {Icon && <Icon className="size-4 shrink-0" />}
            {label}
            {active && (
              <span
                aria-hidden="true"
                className="absolute inset-x-0 bottom-0 h-0.5 rounded-full bg-primary"
              />
            )}
          </button>
        );
      })}
    </div>
  );
}

export default Tabs;
