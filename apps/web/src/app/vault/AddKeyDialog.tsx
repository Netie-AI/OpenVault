"use client";

/**
 * Add a key by pasting it. That is the whole interaction.
 *
 * Copy rules (CLIPDROP_CONTRACT section 4): name the provider, not the action;
 * never claim a state we have not observed; register-return is a statement,
 * not a question.
 */

import { useEffect, useMemo, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Modal } from "@/components/ui/Modal";
import {
  ACCEPTED_PROVIDERS,
  createKey,
  KEY_ROLE_INFO,
  KEY_ROLES,
  vaultErrorText,
  type KeyRole,
  type KeyRow,
  type ProviderSpec,
} from "@/lib/api/keys";
import {
  inferProvider,
  looksLikeSitePasswordKey,
  suggestLabel,
  withArticle,
} from "@/lib/vault/inferProvider";
import {
  clearRegisterIntent,
  formatRegisterAgo,
  type RegisterIntent,
} from "@/lib/vault/registerIntent";

interface Props {
  isOpen: boolean;
  onClose: () => void;
  providers: ProviderSpec[];
  initialSecret?: string | null;
  pendingRegister?: RegisterIntent | null;
  /**
   * Called once the key is saved, after the dialog has closed. The page runs
   * the first test and refreshes the list; a failure there must not reopen
   * the dialog, or a second click would save a duplicate key.
   */
  onStored: (created: KeyRow) => void | Promise<void>;
}

const SELECT_CLASS =
  "h-9 w-full rounded-md border border-input bg-background px-3 text-sm text-foreground";

export function AddKeyDialog({
  isOpen,
  onClose,
  providers,
  initialSecret = null,
  pendingRegister = null,
  onStored,
}: Props) {
  const [secret, setSecret] = useState("");
  const [manualProvider, setManualProvider] = useState<string | null>(null);
  const [manualRole, setManualRole] = useState<KeyRole | null>(null);
  const [manualLabel, setManualLabel] = useState<string | null>(null);
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  // The catalog lists a few providers the store cannot hold yet; offering
  // them only ends in a refusal.
  const savable = useMemo(
    () => providers.filter((p) => ACCEPTED_PROVIDERS.has(p.id)),
    [providers],
  );
  const knownIds = useMemo(() => new Set(savable.map((p) => p.id)), [savable]);
  const guess = useMemo(() => inferProvider(secret, knownIds), [secret, knownIds]);

  const registerId =
    pendingRegister && knownIds.has(pendingRegister.providerId)
      ? pendingRegister.providerId
      : null;

  const providerId =
    manualProvider ??
    guess.providerId ??
    (registerId && (!guess.providerId || guess.confidence === "weak") ? registerId : null);

  const spec = useMemo(
    () => savable.find((p) => p.id === providerId) ?? null,
    [savable, providerId],
  );
  const guessSpec = useMemo(
    () => savable.find((p) => p.id === guess.providerId) ?? null,
    [savable, guess.providerId],
  );

  const role: KeyRole = manualRole ?? spec?.default_role ?? "backup";
  const label = manualLabel ?? (spec ? suggestLabel(spec.name, secret) : "");

  const fromRegister =
    Boolean(registerId) &&
    providerId === registerId &&
    (!guess.providerId || guess.providerId === registerId);

  useEffect(() => {
    if (!isOpen) {
      setSecret("");
      setManualProvider(null);
      setManualRole(null);
      setManualLabel(null);
      setShowAdvanced(false);
      setError("");
      return;
    }
    if (initialSecret) setSecret(initialSecret);
  }, [isOpen, initialSecret]);

  useEffect(() => {
    if (secret.trim() && !guess.providerId && !manualProvider && !registerId) {
      setShowAdvanced(true);
    }
  }, [secret, guess.providerId, manualProvider, registerId]);

  const canSubmit = Boolean(secret.trim() && providerId && label.trim()) && !busy;

  const title =
    manualProvider && spec
      ? `Add ${withArticle(spec.name)} key`
      : spec && guess.providerId === spec.id
        ? `${spec.name} key found`
        : spec
          ? `Add your ${spec.name} key`
          : initialSecret
            ? "API key found"
            : "Add a key";

  const subtitle =
    fromRegister && pendingRegister && spec
      ? `You signed up for ${spec.name} ${formatRegisterAgo(pendingRegister.clickedAt)}. Paste the key you got.`
      : "Paste your key. We work out the provider, save it encrypted on this computer, and test it.";

  let hint: { tone: "ok" | "warn"; text: string } | null = null;
  if (secret.trim()) {
    if (spec && guess.providerId === spec.id) {
      hint =
        guess.confidence === "weak"
          ? { tone: "warn", text: `${guess.reason}.` }
          : { tone: "ok", text: `Recognised as ${withArticle(spec.name)} key.` };
    } else if (spec && guessSpec && guessSpec.id !== spec.id) {
      hint = {
        tone: "warn",
        text: `This key looks like ${withArticle(guessSpec.name)} key, not ${spec.name}. Check the provider.`,
      };
    } else if (!spec) {
      hint = { tone: "warn", text: guess.reason || "Pick the provider below." };
    }
  }

  async function store() {
    if (!canSubmit || !providerId) return;
    if (looksLikeSitePasswordKey(label.trim(), providerId, spec?.base_url || "")) {
      setError("This looks like a website password. Save it under Passwords on this page instead.");
      return;
    }
    setBusy(true);
    setError("");
    let created: KeyRow;
    try {
      created = await createKey({
        label: label.trim(),
        provider: providerId,
        secret: secret.trim(),
        role,
        base_url: spec?.base_url || undefined,
      });
    } catch (err) {
      setError(vaultErrorText(err, "Could not save the key."));
      setBusy(false);
      return;
    }
    // Saved. From here on nothing may leave the dialog open with the secret in it.
    if (fromRegister) clearRegisterIntent();
    setBusy(false);
    setSecret("");
    onClose();
    try {
      await onStored(created);
    } catch {
      /* the page reports its own refresh and test failures */
    }
  }

  return (
    <Modal isOpen={isOpen} onClose={onClose} maxWidth="34rem" minWidth="min(30rem, 92vw)">
      <form
        className="space-y-4 p-1"
        onSubmit={(e) => {
          e.preventDefault();
          void store();
        }}
      >
        <div className="pr-8">
          <h2 className="text-base font-semibold text-foreground">{title}</h2>
          <p className="mt-1 text-sm text-muted-foreground">{subtitle}</p>
        </div>

        <div className="space-y-1.5">
          <Label htmlFor="vault-secret">API key</Label>
          <Input
            id="vault-secret"
            type="password"
            autoFocus
            autoComplete="off"
            spellCheck={false}
            placeholder="Paste the key here"
            value={secret}
            onChange={(e) => setSecret(e.target.value)}
          />
          {hint ? (
            <p className={`text-xs ${hint.tone === "ok" ? "text-success" : "text-warning"}`}>
              {hint.text}
            </p>
          ) : null}
        </div>

        {spec && !showAdvanced ? (
          <div className="rounded-xl border border-border bg-card/50 p-3 text-xs">
            <dl className="space-y-1">
              <div className="flex justify-between gap-4">
                <dt className="text-muted-foreground">Name</dt>
                <dd className="truncate text-foreground">{label}</dd>
              </div>
              <div className="flex justify-between gap-4">
                <dt className="text-muted-foreground">Role</dt>
                <dd className="text-right text-foreground">
                  {KEY_ROLE_INFO[role].name}
                  <span className="text-muted-foreground"> ({KEY_ROLE_INFO[role].blurb.toLowerCase()})</span>
                </dd>
              </div>
            </dl>
            {spec.base_url ? (
              <details className="mt-2 text-muted-foreground">
                <summary className="cursor-pointer select-none">Technical details</summary>
                <p className="mt-1 break-all">Address: {spec.base_url}</p>
              </details>
            ) : null}
          </div>
        ) : null}

        {showAdvanced ? (
          <div className="space-y-3 rounded-xl border border-border p-3">
            <div className="space-y-1.5">
              <Label htmlFor="vault-provider">Provider</Label>
              <select
                id="vault-provider"
                className={SELECT_CLASS}
                value={providerId ?? ""}
                onChange={(e) => setManualProvider(e.target.value || null)}
              >
                <option value="">Pick a provider</option>
                {savable.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </select>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="vault-label">Name</Label>
              <Input
                id="vault-label"
                value={label}
                placeholder="For example: Work OpenAI key"
                onChange={(e) => setManualLabel(e.target.value)}
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="vault-role">Role</Label>
              <select
                id="vault-role"
                className={SELECT_CLASS}
                value={role}
                onChange={(e) => setManualRole(e.target.value as KeyRole)}
              >
                {KEY_ROLES.map((r) => (
                  <option key={r} value={r}>
                    {KEY_ROLE_INFO[r].name}: {KEY_ROLE_INFO[r].blurb.toLowerCase()}
                  </option>
                ))}
              </select>
            </div>
          </div>
        ) : null}

        {error ? (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        ) : null}

        <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={() => setShowAdvanced((v) => !v)}
          >
            {showAdvanced ? "Hide these options" : "Change name or provider"}
          </Button>
          <div className="ml-auto flex gap-2">
            <Button type="button" variant="ghost" onClick={onClose} disabled={busy}>
              Cancel
            </Button>
            <Button type="submit" disabled={!canSubmit}>
              {busy ? "Saving…" : "Save key"}
            </Button>
          </div>
        </div>
      </form>
    </Modal>
  );
}
