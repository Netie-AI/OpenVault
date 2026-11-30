"use client";

/**
 * The shared admin access bar, adjusted for where the vault shows it.
 *
 * - "dialog": stacked, the explanation on top and the token field full width
 *   under it. The bar's own row layout keys off the viewport, which is too
 *   wide a guess inside a 30rem modal.
 * - "page": the bar as-is from `sm` up; on a phone the token field shrinks to
 *   fit instead of pushing the page into a horizontal scroll.
 */

import { AdminAccessBar } from "@/app/keys/AdminAccessBar";

const LAYOUT = {
  dialog:
    "[&>div]:mb-0 [&>div]:flex-col [&>div]:items-stretch [&_form]:w-full [&_input]:min-w-0 [&_input]:flex-1",
  page: "[&_form]:w-full sm:[&_form]:w-auto [&_input]:min-w-0 [&_input]:flex-1 sm:[&_input]:flex-none",
} as const;

export function DialogAdminAccess({
  onSaved,
  onDismiss,
  variant = "dialog",
}: {
  onSaved: () => void;
  onDismiss: () => void;
  variant?: keyof typeof LAYOUT;
}) {
  return (
    <div className={LAYOUT[variant]}>
      <AdminAccessBar onSaved={onSaved} onDismiss={onDismiss} />
    </div>
  );
}
