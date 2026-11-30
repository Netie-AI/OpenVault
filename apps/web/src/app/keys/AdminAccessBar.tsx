"use client";

/**
 * Inline admin access for admin-gated writes.
 *
 * The loopback console attaches the admin header only for unseal, reading the
 * key list and a few console key writes (see server/authz/loopbackVaultAdmin.ts).
 * Other admin routes still need X-OpenVault-Admin, so they return 401 until
 * this tab has an admin session. This bar appears after such a 401 and stores
 * the token exactly the way the Providers and Settings pages do:
 * sessionStorage for this tab only, sent only as that header
 * (see lib/api/adminSession.ts).
 */

import { useState, type FormEvent, type ReactNode } from "react";
import { ShieldAlert } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { writeAdminSession } from "@/lib/api/adminSession";

const DEFAULT_DESCRIPTION =
  "This action needs the admin token (the admin_token file in your OpenVault home). Paste it once. It stays in this tab only.";

export function AdminAccessBar({
  onSaved,
  onDismiss,
  description = DEFAULT_DESCRIPTION,
}: {
  onSaved: () => void;
  onDismiss: () => void;
  /** What the token unlocks here. Defaults to a generic sentence. */
  description?: ReactNode;
}) {
  const [value, setValue] = useState("");

  function save(ev: FormEvent) {
    ev.preventDefault();
    const token = value.trim();
    if (!token) return;
    writeAdminSession(token);
    setValue("");
    onSaved();
  }

  return (
    <div
      data-glass
      data-testid="keys-admin-access"
      className="mb-6 flex flex-col gap-3 rounded-xl border border-warning-border bg-warning-bg px-4 py-3 lg:flex-row lg:items-center lg:justify-between"
    >
      <div className="flex min-w-0 items-center gap-3">
        <span className="flex size-8 shrink-0 items-center justify-center rounded-full bg-warning/15 text-warning">
          <ShieldAlert className="size-4" />
        </span>
        <div className="min-w-0">
          <p className="text-sm font-medium text-foreground">Admin access needed</p>
          <p className="text-xs text-muted-foreground">{description}</p>
        </div>
      </div>
      <form onSubmit={save} className="flex w-full items-center gap-2 lg:w-auto lg:shrink-0">
        <Label htmlFor="keys-admin-token" className="sr-only">
          Admin token
        </Label>
        <Input
          id="keys-admin-token"
          type="password"
          autoComplete="off"
          spellCheck={false}
          placeholder="Admin token"
          className="h-8 min-w-0 flex-1 rounded-lg text-xs lg:w-48 lg:flex-none"
          value={value}
          onChange={(e) => setValue(e.target.value)}
        />
        <Button type="submit" size="sm" disabled={!value.trim()}>
          Continue
        </Button>
        <Button variant="ghost" size="sm" onClick={onDismiss}>
          Not now
        </Button>
      </form>
    </div>
  );
}
