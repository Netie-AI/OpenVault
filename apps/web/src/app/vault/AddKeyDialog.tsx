"use client";

/**
 * Add a key by pasting it. That is the whole interaction.
 *
 * Copy rules (CLIPDROP_CONTRACT §4): name the provider, not the action;
 * never claim a state we have not observed; register-return is a statement,
 * not a question.
 *
 * Layout: title and subtitle, the key field, a short summary of what will be
 * stored (with Change), then one footer row of actions with the primary last.
 */

import { useEffect, useMemo, useState } from "react";
import { Check } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Modal } from "@/components/ui/Modal";
import { Notice } from "@/components/ui/Panel";
import { DialogAdminAccess } from "@/components/vault/DialogAdminAccess";
import { deniedAdmin, explainVaultError } from "@/components/vault/vaultMessages";
import {
  createKey,
  precheckKey,
  KEY_ROLES,
  type KeyRole,
  type KeyRow,
  type ProviderSpec,
} from "@/lib/api/keys";
import { inferProvider, suggestLabel } from "@/lib/vault/inferProvider";
import {
  clearRegisterIntent,
  formatRegisterAgo,
  type RegisterIntent,
} from "@/lib/vault/registerIntent";

const ROLE_LABEL: Record<KeyRole, string> = {
  primary: "Primary — tried first",
  backup: "Backup — used when primary fails",
  cheap: "Cheap — preferred for bulk work",
  free: "Free — free tiers, tried last",
};

const SELECT =
  "h-10 w-full rounded-xl border border-input bg-background px-3 text-sm text-foreground focus-visible:border-ring focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40";

interface Props {
  isOpen: boolean;
  onClose: () => void;
  providers: ProviderSpec[];
  initialSecret?: string | null;
  pendingRegister?: RegisterIntent | null;
  onStored: (created: KeyRow) => void | Promise<void>;
  wireToProxy?: boolean;
  onWireToProxy?: (created: KeyRow) => void;
  /** The vault is sealed: storing is refused, so say so before the user tries. */
  sealed?: boolean;
  /** Called after admin access is added from inside this dialog. */
  onAdminSaved?: () => void;
  /** Called when the background provider check for a stored key finishes. */
  onTested?: (created: KeyRow) => void;
}

export function AddKeyDialog({
  isOpen,
  onClose,
  providers,
  initialSecret = null,
  pendingRegister = null,
  onStored,
  wireToProxy = true,
  onWireToProxy,
  sealed = false,
  onAdminSaved,
  onTested,
}: Props) {
  const [secret, setSecret] = useState("");
  const [manualProvider, setManualProvider] = useState<string | null>(null);
  const [manualRole, setManualRole] = useState<KeyRole | null>(null);
  const [manualLabel, setManualLabel] = useState<string | null>(null);
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [needsAdmin, setNeedsAdmin] = useState(false);
  const [lastWire, setLastWire] = useState(false);

  const knownIds = useMemo(() => new Set(providers.map((p) => p.id)), [providers]);
  const guess = useMemo(() => inferProvider(secret, knownIds), [secret, knownIds]);

  const providerId =
    manualProvider ??
    guess.providerId ??
    (pendingRegister && (!guess.providerId || guess.confidence === "weak")
      ? pendingRegister.providerId
      : null);

  const spec = useMemo(
    () => providers.find((p) => p.id === providerId) ?? null,
    [providers, providerId],
  );

  const role: KeyRole = manualRole ?? spec?.default_role ?? "backup";
  const label = manualLabel ?? (spec ? suggestLabel(spec.name, secret) : "");

  const fromRegister =
    Boolean(pendingRegister) &&
    providerId === pendingRegister?.providerId &&
    (!guess.providerId || guess.providerId === pendingRegister.providerId);

  useEffect(() => {
    if (!isOpen) {
      setSecret("");
      setManualProvider(null);
      setManualRole(null);
      setManualLabel(null);
      setShowAdvanced(false);
      setError("");
      setNeedsAdmin(false);
      return;
    }
    if (initialSecret) setSecret(initialSecret);
  }, [isOpen, initialSecret]);

  useEffect(() => {
    if (secret.trim() && !guess.providerId && !manualProvider && !pendingRegister) {
      setShowAdvanced(true);
    }
  }, [secret, guess.providerId, manualProvider, pendingRegister]);

  const canSubmit = Boolean(secret.trim() && providerId && label.trim()) && !busy && !sealed;

  const title = spec
    ? `${spec.name} key detected`
    : initialSecret
      ? "API key detected"
      : "Add a key";

  const subtitle = fromRegister && pendingRegister
    ? `You registered ${formatRegisterAgo(pendingRegister.clickedAt)}.`
    : "Paste it. We work out the provider, store it encrypted, and test it.";

  async function store(andWire: boolean) {
    if (!canSubmit || !providerId) return;
    setBusy(true);
    setError("");
    setLastWire(andWire);
    try {
      const created = await createKey({
        label: label.trim(),
        provider: providerId,
        secret: secret.trim(),
        role,
        base_url: spec?.base_url,
      });
      // Fire-and-forget probe — no green tick until it returns (page refresh).
      void precheckKey(created.id)
        .then(() => onTested?.(created))
        .catch(() => undefined);
      if (fromRegister) clearRegisterIntent();
      await onStored(created);
      onClose();
      if (andWire && wireToProxy) onWireToProxy?.(created);
    } catch (err) {
      if (deniedAdmin(err)) {
        setNeedsAdmin(true);
      } else {
        setError(explainVaultError(err, "Could not store the key. Try again."));
      }
    } finally {
      setBusy(false);
    }
  }

  function onAdminAdded() {
    setNeedsAdmin(false);
    onAdminSaved?.();
    void store(lastWire);
  }

  return (
    <Modal isOpen={isOpen} onClose={onClose} maxWidth="34rem" minWidth="min(30rem, 100%)">
      <div className="flex flex-col">
        <div className="px-6 pb-1 pr-14 pt-6">
          <h2 className="text-base font-semibold tracking-tight text-foreground">{title}</h2>
          <p className="mt-1 text-sm text-muted-foreground">{subtitle}</p>
        </div>

        <div className="space-y-4 px-6 py-4">
          {sealed ? (
            <Notice tone="warn">
              The vault is sealed. Close this, unseal it at the top of the page, then add the key.
            </Notice>
          ) : null}

          {needsAdmin ? (
            <DialogAdminAccess onSaved={onAdminAdded} onDismiss={() => setNeedsAdmin(false)} />
          ) : null}

          <div className="space-y-1.5">
            <Label htmlFor="vault-secret">API key</Label>
            <Input
              id="vault-secret"
              type="password"
              autoFocus
              autoComplete="off"
              spellCheck={false}
              placeholder="sk-…"
              className="h-10 font-mono"
              value={secret}
              onChange={(e) => setSecret(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && canSubmit) void store(wireToProxy);
              }}
            />
            {secret.trim() && spec ? (
              <p className="flex flex-wrap items-center gap-x-1.5 text-xs">
                <Check className="size-3.5 text-success" />
                <span className="font-medium text-foreground">{spec.name}</span>
                {guess.reason ? <span className="text-muted-foreground">· {guess.reason}</span> : null}
              </p>
            ) : secret.trim() ? (
              <p className="text-xs text-warning">
                {guess.reason || "We could not tell the provider. Pick it below."}
              </p>
            ) : null}
          </div>

          {spec && !showAdvanced ? (
            <div className="rounded-lg border border-border text-xs">
              <div className="flex items-center justify-between gap-3 border-b border-border py-1 pl-3 pr-1">
                <span className="font-medium text-foreground">Will be saved as</span>
                <Button variant="ghost" size="sm" onClick={() => setShowAdvanced(true)}>
                  Change
                </Button>
              </div>
              <dl className="divide-y divide-border">
                <div className="flex items-center justify-between gap-4 px-3 py-2">
                  <dt className="text-muted-foreground">Name</dt>
                  <dd className="truncate font-medium text-foreground">{label}</dd>
                </div>
                <div className="flex items-center justify-between gap-4 px-3 py-2">
                  <dt className="text-muted-foreground">Role</dt>
                  <dd className="capitalize text-foreground">{role}</dd>
                </div>
                <div className="flex items-center justify-between gap-4 px-3 py-2">
                  <dt className="text-muted-foreground">Endpoint</dt>
                  <dd className="truncate font-mono text-[11px] text-muted-foreground">
                    {spec.base_url}
                  </dd>
                </div>
              </dl>
            </div>
          ) : null}

          {!spec && !showAdvanced ? (
            <Button
              variant="ghost"
              size="sm"
              className="-ml-3"
              onClick={() => setShowAdvanced(true)}
            >
              Pick the provider yourself
            </Button>
          ) : null}

          {showAdvanced ? (
            <div className="space-y-3 rounded-lg border border-border p-3">
              <div className="flex items-center justify-between gap-3">
                <span className="text-xs font-medium text-foreground">Details</span>
                {spec ? (
                  <Button variant="ghost" size="sm" onClick={() => setShowAdvanced(false)}>
                    Hide
                  </Button>
                ) : null}
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="vault-provider">Provider</Label>
                <select
                  id="vault-provider"
                  className={SELECT}
                  value={providerId ?? ""}
                  onChange={(e) => setManualProvider(e.target.value || null)}
                >
                  <option value="">Select a provider…</option>
                  {providers.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name}
                    </option>
                  ))}
                </select>
                {providers.length === 0 ? (
                  <p className="text-xs text-warning">
                    The provider list did not load. Close this and reload the page.
                  </p>
                ) : null}
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="vault-label">Name</Label>
                <Input
                  id="vault-label"
                  className="h-10"
                  value={label}
                  onChange={(e) => setManualLabel(e.target.value)}
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="vault-role">Role</Label>
                <select
                  id="vault-role"
                  className={SELECT}
                  value={role}
                  onChange={(e) => setManualRole(e.target.value as KeyRole)}
                >
                  {KEY_ROLES.map((r) => (
                    <option key={r} value={r}>
                      {ROLE_LABEL[r]}
                    </option>
                  ))}
                </select>
              </div>
            </div>
          ) : null}

          {error ? <Notice tone="error">{error}</Notice> : null}
        </div>

        <div className="flex flex-col-reverse gap-2 border-t border-border px-6 py-4 sm:flex-row sm:items-center sm:justify-end">
          <Button variant="ghost" onClick={onClose} disabled={busy}>
            Not now
          </Button>
          {wireToProxy ? (
            <>
              <Button variant="outline" onClick={() => void store(false)} disabled={!canSubmit}>
                Add only
              </Button>
              <Button onClick={() => void store(true)} disabled={!canSubmit}>
                {busy ? "Storing…" : "Add & open FreeRoute"}
              </Button>
            </>
          ) : (
            <Button onClick={() => void store(false)} disabled={!canSubmit}>
              {busy ? "Storing…" : "Add key"}
            </Button>
          )}
        </div>
      </div>
    </Modal>
  );
}
