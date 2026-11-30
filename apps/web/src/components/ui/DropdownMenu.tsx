"use client";

import React, { useEffect, useId, useRef, useState } from "react";
import { MoreHorizontal } from "lucide-react";
import { cn } from "@/lib/utils";
import { DismissiblePopover } from "./Popover";

export interface MenuAction {
  id: string;
  /** Omit `label` (and `onClick`) to render a pure horizontal divider row. */
  label?: string;
  icon?: React.ReactNode;
  onClick?: () => void;
  variant?: "default" | "danger" | "success" | "warning";
  disabled?: boolean;
  /** Render a horizontal rule after this item (or as this item when `label` is omitted). */
  divider?: boolean;
}

interface DropdownMenuProps {
  actions: MenuAction[];
  trigger?: React.ReactNode;
  align?: "left" | "right";
  className?: string;
  triggerClassName?: string;
  disabled?: boolean;
  /**
   * Accessible name for the trigger (and the menu). The default icon button
   * uses "More actions" when this is left out; a custom trigger keeps the name
   * of its own content unless this is set.
   */
  triggerAriaLabel?: string;
}

/**
 * Colours come from the token layer, so every skin (light, dark, glass, ink,
 * dim) gets its own text and hover fill. Do not hard-code rgba here: a fixed
 * tint that reads on white disappears on the dark skins.
 */
const VARIANT_CLASS: Record<NonNullable<MenuAction["variant"]>, string> = {
  default: "text-foreground hover:bg-foreground/[0.06] focus-visible:bg-foreground/[0.06]",
  danger: "text-danger hover:bg-danger-bg focus-visible:bg-danger-bg",
  success: "text-success hover:bg-success-bg focus-visible:bg-success-bg",
  warning: "text-warning hover:bg-warning-bg focus-visible:bg-warning-bg",
};

const ITEM_SELECTOR = '[role="menuitem"]:not([disabled])';

const DropdownMenu: React.FC<DropdownMenuProps> = ({
  actions,
  trigger,
  align = "right",
  className = "",
  triggerClassName = "",
  disabled = false,
  triggerAriaLabel,
}) => {
  const [isOpen, setIsOpen] = useState(false);
  const menuId = useId();
  const panelRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLElement | null>(null);
  // Set when the menu is opened from the keyboard; focus moves in once it renders.
  const pendingFocus = useRef<"first" | "last" | null>(null);

  const items = () =>
    Array.from(panelRef.current?.querySelectorAll<HTMLButtonElement>(ITEM_SELECTOR) ?? []);

  const focusAt = (index: number) => {
    const list = items();
    if (list.length === 0) return;
    list[(index + list.length) % list.length]?.focus();
  };

  useEffect(() => {
    if (!isOpen || !pendingFocus.current) return;
    focusAt(pendingFocus.current === "first" ? 0 : -1);
    pendingFocus.current = null;
  });

  const toggle = () => {
    if (!disabled) setIsOpen((open) => !open);
  };

  const openFromKeyboard = (which: "first" | "last") => {
    if (disabled) return;
    pendingFocus.current = which;
    setIsOpen(true);
  };

  const handleActionClick = (action: MenuAction) => {
    if (!action.disabled && action.onClick) {
      action.onClick();
      setIsOpen(false);
    }
  };

  const onTriggerKeyDown = (event: React.KeyboardEvent<HTMLElement>, isButton: boolean) => {
    if (disabled) return;
    if (event.key === "ArrowDown") {
      event.preventDefault();
      openFromKeyboard("first");
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      openFromKeyboard("last");
    } else if (!isButton && (event.key === "Enter" || event.key === " ")) {
      // A real <button> already turns Enter and Space into a click.
      event.preventDefault();
      if (isOpen) setIsOpen(false);
      else openFromKeyboard("first");
    }
  };

  const onPanelKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    const list = items();
    const current = list.indexOf(document.activeElement as HTMLButtonElement);
    if (event.key === "ArrowDown") {
      event.preventDefault();
      focusAt(current + 1);
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      focusAt(current - 1);
    } else if (event.key === "Home") {
      event.preventDefault();
      focusAt(0);
    } else if (event.key === "End") {
      event.preventDefault();
      focusAt(-1);
    } else if (event.key === "Escape") {
      event.preventDefault();
      setIsOpen(false);
      triggerRef.current?.focus();
    }
  };

  const setTriggerRef = (node: HTMLElement | null) => {
    triggerRef.current = node;
  };

  const triggerA11y = {
    "aria-haspopup": "menu" as const,
    "aria-expanded": isOpen,
    "aria-controls": isOpen ? menuId : undefined,
  };

  return (
    <DismissiblePopover
      open={isOpen}
      onOpenChange={setIsOpen}
      className={`relative ${className}`}
    >
      {trigger ? (
        <div
          ref={setTriggerRef}
          role="button"
          tabIndex={disabled ? -1 : 0}
          aria-disabled={disabled || undefined}
          aria-label={triggerAriaLabel}
          {...triggerA11y}
          className={triggerClassName || "inline-flex"}
          onClick={toggle}
          onKeyDown={(e) => onTriggerKeyDown(e, false)}
        >
          {trigger}
        </div>
      ) : (
        <button
          ref={setTriggerRef}
          onClick={(e) => {
            // detail === 0 means Enter or Space, so move focus into the menu.
            if (!isOpen && e.detail === 0) openFromKeyboard("first");
            else toggle();
          }}
          onKeyDown={(e) => onTriggerKeyDown(e, true)}
          disabled={disabled}
          aria-label={triggerAriaLabel ?? "More actions"}
          title={triggerAriaLabel ?? "More actions"}
          {...triggerA11y}
          className={`${
            triggerClassName ||
            `p-2 rounded-lg transition-all duration-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 ${
              disabled ? "opacity-50 cursor-not-allowed" : "hover:bg-muted active:bg-muted/80"
            }`
          }`}
          type="button"
          style={{
            backgroundColor: isOpen && !triggerClassName ? "var(--muted)" : undefined,
          }}
        >
          <MoreHorizontal className="w-4 h-4 text-muted-foreground" aria-hidden="true" />
        </button>
      )}

      {isOpen && (
        <div
          ref={panelRef}
          id={menuId}
          role="menu"
          aria-label={triggerAriaLabel}
          onKeyDown={onPanelKeyDown}
          className={`absolute z-50 mt-2 max-w-[calc(100vw-2rem)] rounded-2xl border border-border/60 bg-popover/70 backdrop-blur-xl shadow-xl shadow-black/[0.08] overflow-hidden animate-in fade-in slide-in-from-top-2 duration-200 ${
            align === "right" ? "end-0" : "start-0"
          }`}
          style={{
            // Frosted-glass surface: `bg-popover/70` (Tailwind v4 color-mix)
            // tints it translucent and `backdrop-blur-xl` blurs what's behind.
            minWidth: "220px",
          }}
        >
          <div className="py-2 px-2 flex flex-col">
            {actions.map((action, index) => {
              // Pure divider row - no button, just a line.
              if (!action.label && action.divider) {
                return (
                  <div
                    key={action.id}
                    role="separator"
                    className="my-2 mx-3 border-t border-border/50"
                  />
                );
              }

              return (
                <React.Fragment key={action.id}>
                  <button
                    role="menuitem"
                    tabIndex={-1}
                    onClick={() => handleActionClick(action)}
                    disabled={action.disabled}
                    className={cn(
                      "w-full px-3 py-2.5 text-start flex items-center gap-3 transition-all duration-200 rounded-xl focus-visible:outline-none",
                      action.disabled
                        ? "cursor-not-allowed text-muted-foreground opacity-50"
                        : cn(
                            "cursor-pointer active:bg-foreground/[0.1]",
                            VARIANT_CLASS[action.variant ?? "default"],
                          ),
                    )}
                    type="button"
                  >
                    {action.icon && (
                      <div className="icon-wrapper w-5 h-5 flex items-center justify-center flex-shrink-0 transition-transform duration-200">
                        {action.icon}
                      </div>
                    )}
                    <span className="text-[14px] font-medium truncate">{action.label}</span>
                  </button>
                  {action.divider && index < actions.length - 1 && (
                    <div role="separator" className="my-2 mx-3 border-t border-border/50" />
                  )}
                </React.Fragment>
              );
            })}
          </div>
        </div>
      )}
    </DismissiblePopover>
  );
};

export default DropdownMenu;
