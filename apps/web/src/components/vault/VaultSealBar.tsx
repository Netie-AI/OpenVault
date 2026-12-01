"use client";

/**
 * Vault lock status for the top of a page: one row that says whether the
 * vault is locked or unlocked, with one main button. Passphrase and passkey
 * setup sit in a collapsed "Security options" block.
 *
 * Passkeys here are Windows Hello, Touch ID, or an iPhone, used only to unlock
 * the vault. They are not autofill.
 */

import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import Link from "next/link";
import { AdminRequiredNotice } from "@/components/shared/AdminRequiredNotice";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { cn } from "@/lib/utils";
import { isApiError } from "@/lib/api/client";
import {
  fetchVaultStatus,
  lockVault,
  retirePlaintextBackup,
  setVaultPassphrase,
  unsealVault,
  type VaultStatus,
} from "@/lib/api/secrets";
import { clearAdminSession, readAdminSession, redactShown } from "@/lib/api/adminSession";
import {
  PasskeyError,
  clearVaultPasskey,
  platformPasskeyAvailable,
  platformUnlockName,
  registerVaultPasskey,
  unsealVaultWithPasskey,
  webauthnAvailable,
} from "@/lib/api/webauthn";
import { clearEnvPaste } from "@/lib/vault/envImport";
import {
  SEALED_GATE_BODY,
  SEALED_GATE_DEVICE_BODY,
  SEALED_GATE_HELLO_BODY,
  SEALED_GATE_TITLE,
  protectionText,
  sealedGateOpen,
  type VaultState,
} from "@/lib/vault/sealedGate";
import {
  clearSessionPassphrase,
  rememberSessionPassphrase,
  rememberSessionWebAuthn,
  reopenSealedVault,
  sessionPassphrase,
  sessionUnlockKind,
  sessionUnsealed,
} from "@/lib/vault/sessionUnseal";
import { VAULT_DOWN, VAULT_UNREACHABLE } from "@/keys/copy";
import { isSignInRefusal, vaultActionError } from "@/keys/errors";

type Tone = "info" | "success" | "error";
type Notice = { tone: Tone; text: string } | null;
type LoadError = "unauthorized" | "unreachable" | null;

const ROW =
  "flex flex-col gap-3 rounded-2xl border px-4 py-3 sm:flex-row sm:items-center sm:justify-between";
const DOT = "inline-block size-2 shrink-0 rounded-full";
const NOTICE_TONE: Record<Tone, string> = {
  info: "text-muted-foreground",
  success: "text-success",
  error: "text-destructive",
};

/** Message for a failed vault action. Passkey errors are already plain words. */
function actionError(err: unknown, fallback: string, unlocking = false): string {
  if (err instanceof PasskeyError) return err.message;
  return vaultActionError(err, fallback, { unlocking });
}

/**
 * Reopen a vault that this tab already unlocked. The passkey prompt only runs
 * when this tab unlocked with a passkey before, so a page load never pops a
 * Windows Hello prompt the user did not ask for.
 */
function reopenFromSession(st: VaultStatus): Promise<VaultStatus> {
  const passkey =
    webauthnAvailable() && sessionUnlockKind() === "webauthn" ? unsealVaultWithPasskey : undefined;
  return reopenSealedVault(st, (phrase) => unsealVault(phrase), passkey);
}

export function VaultSealBar({
  onStatus,
  onState,
  pageShowsSignIn = false,
}: {
  onStatus?: (status: VaultStatus) => void;
  /** Called with "sealed" / "open" on every status, and "unknown" when the check fails. */
  onState?: (state: VaultState) => void;
  /** The page already shows a sign-in box, so this bar does not add a second one. */
  pageShowsSignIn?: boolean;
}) {
  const [status, setStatus] = useState<VaultStatus | null>(null);
  const [loadError, setLoadError] = useState<LoadError>(null);
  const [passphrase, setPassphrase] = useState("");
  const [newPhrase, setNewPhrase] = useState("");
  const [confirmPhrase, setConfirmPhrase] = useState("");
  const [retirePhrase, setRetirePhrase] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState<Notice>(null);
  const [passkeyOk, setPasskeyOk] = useState(false);
  const [platformOk, setPlatformOk] = useState(false);
  const [unlockName, setUnlockName] = useState("Windows Hello");
  const [gateDismissed, setGateDismissed] = useState(() => sessionUnsealed());
  const [usePassphrase, setUsePassphrase] = useState(false);
  // A lock, passphrase, passkey or backup action was refused: this browser is not signed in.
  const [needsSignIn, setNeedsSignIn] = useState(false);
  const onStatusRef = useRef(onStatus);
  onStatusRef.current = onStatus;
  const onStateRef = useRef(onState);
  onStateRef.current = onState;

  const apply = useCallback((st: VaultStatus) => {
    setStatus(st);
    setLoadError(null);
    onStatusRef.current?.(st);
    onStateRef.current?.(st.sealed ? "sealed" : "open");
  }, []);

  useEffect(() => {
    setPasskeyOk(webauthnAvailable());
    setUnlockName(platformUnlockName());
    let live = true;
    void platformPasskeyAvailable().then((ok) => {
      if (live) setPlatformOk(ok);
    });
    return () => {
      live = false;
    };
  }, []);

  function note(text: string, tone: Tone = "info") {
    setNotice({
      tone,
      text: redactShown(text, [passphrase, newPhrase, sessionPassphrase(), readAdminSession()]),
    });
  }

  /** Show why an action other than unlocking failed, and offer sign-in when that is why. */
  function failed(err: unknown, fallback: string) {
    if (isSignInRefusal(err)) setNeedsSignIn(true);
    note(actionError(err, fallback), "error");
  }

  /** Read the lock state, reopen this tab's session if it can. Returns null on failure. */
  const refresh = useCallback(
    async (signal?: AbortSignal): Promise<VaultStatus | null> => {
      const cached = sessionPassphrase();
      let st: VaultStatus;
      try {
        st = await fetchVaultStatus(signal);
      } catch (err) {
        if (signal?.aborted) return null;
        setStatus(null);
        setLoadError(isApiError(err) && err.status === 401 ? "unauthorized" : "unreachable");
        onStateRef.current?.("unknown");
        return null;
      }
      if (signal?.aborted) return null;
      try {
        st = await reopenFromSession(st);
      } catch (err) {
        if (signal?.aborted) return null;
        setGateDismissed(false);
        apply(st);
        setNotice({
          tone: "error",
          text: redactShown(
            actionError(err, "Could not unlock the vault again. Unlock it to continue.", true),
            [cached, readAdminSession()],
          ),
        });
        return st;
      }
      if (signal?.aborted) return null;
      apply(st);
      setGateDismissed(!st.sealed);
      return st;
    },
    [apply],
  );

  useEffect(() => {
    const ac = new AbortController();
    void refresh(ac.signal);
    return () => ac.abort();
  }, [refresh]);

  async function onCheck() {
    setBusy("status");
    setNotice(null);
    try {
      // The status row itself shows the result, so no extra notice here.
      await refresh();
    } finally {
      setBusy(null);
    }
  }

  async function onUnseal(typed: string) {
    setBusy("unseal");
    setNotice(null);
    try {
      const st = await unsealVault(typed);
      apply(st);
      setPassphrase("");
      if (!st.sealed) {
        rememberSessionPassphrase(typed);
        setGateDismissed(true);
        setUsePassphrase(false);
        note("Vault unlocked.", "success");
      } else {
        note("Still locked. Check the passphrase and try again.", "error");
      }
    } catch (err) {
      note(actionError(err, "Could not unlock the vault.", true), "error");
    } finally {
      setBusy(null);
    }
  }

  async function onLock() {
    setBusy("lock");
    setNotice(null);
    try {
      const st = await lockVault();
      clearSessionPassphrase();
      clearAdminSession();
      clearEnvPaste();
      setGateDismissed(false);
      setUsePassphrase(false);
      apply(st);
      note(st.sealed ? "Vault locked." : "The vault did not lock. Try again.", st.sealed ? "success" : "error");
    } catch (err) {
      failed(err, "Could not lock the vault.");
    } finally {
      setBusy(null);
    }
  }

  async function onSetPassphrase(e?: FormEvent) {
    e?.preventDefault();
    if (!newPhrase || newPhrase !== confirmPhrase) return;
    setBusy("set-passphrase");
    setNotice(null);
    try {
      const st = await setVaultPassphrase(newPhrase);
      apply(st);
      setNewPhrase("");
      setConfirmPhrase("");
      if (!st.passphrase_configured) {
        note("The passphrase was not saved. Try again.", "error");
      } else if (st.plaintext_backup_present) {
        note(
          "Passphrase saved. To finish, lock the vault, unlock it with the new passphrase, then remove the unprotected copy.",
          "success",
        );
      } else {
        note("Passphrase saved. The vault will ask for it after OpenVault restarts.", "success");
      }
    } catch (err) {
      failed(err, "Could not save the passphrase.");
    } finally {
      setBusy(null);
    }
  }

  async function onPasskeyUnseal() {
    setBusy("passkey-unseal");
    setNotice(null);
    try {
      const st = await unsealVaultWithPasskey();
      apply(st);
      if (!st.sealed) {
        rememberSessionWebAuthn();
        setGateDismissed(true);
        setUsePassphrase(false);
        note("Vault unlocked.", "success");
      } else {
        note("Still locked. Try again, or use your passphrase.", "error");
      }
    } catch (err) {
      note(actionError(err, "Could not unlock with the passkey. Use your passphrase.", true), "error");
    } finally {
      setBusy(null);
    }
  }

  async function onRegisterPasskey(hybrid: boolean) {
    setBusy(hybrid ? "passkey-iphone" : "passkey-platform");
    setNotice(null);
    try {
      const st = await registerVaultPasskey(hybrid);
      apply(st);
      if (st.webauthn_registered) {
        note(
          hybrid
            ? "Your iPhone can now unlock this vault. Your passphrase still works too."
            : `${unlockName} can now unlock this vault. Your passphrase still works too.`,
          "success",
        );
      } else {
        note("The passkey was not saved. Try again.", "error");
      }
    } catch (err) {
      failed(err, "Could not set up the passkey.");
    } finally {
      setBusy(null);
    }
  }

  async function onClearPasskey() {
    setBusy("passkey-clear");
    setNotice(null);
    try {
      const st = await clearVaultPasskey();
      if (!st.webauthn_registered && sessionUnlockKind() === "webauthn") {
        clearSessionPassphrase();
      }
      apply(st);
      note(
        st.webauthn_registered
          ? "The passkey is still set up. Try again."
          : "Passkey unlock is off. Use your passphrase to unlock.",
        st.webauthn_registered ? "error" : "success",
      );
    } catch (err) {
      failed(err, "Could not turn off passkey unlock.");
    } finally {
      setBusy(null);
    }
  }

  async function onRetireBackup(e?: FormEvent) {
    e?.preventDefault();
    const phrase = retirePhrase || sessionPassphrase();
    if (status?.passphrase_configured && !phrase) {
      note("Enter your passphrase to remove the unprotected copy.", "error");
      return;
    }
    setBusy("retire-bak");
    setNotice(null);
    try {
      const st = await retirePlaintextBackup(phrase);
      apply(st);
      setRetirePhrase("");
      note(
        st.plaintext_backup_present
          ? "The unprotected copy is still there. Try again."
          : "Unprotected copy removed.",
        st.plaintext_backup_present ? "error" : "success",
      );
    } catch (err) {
      failed(err, "Could not remove the unprotected copy. Check the passphrase.");
    } finally {
      setBusy(null);
    }
  }

  const sealed = status?.sealed === true;
  const unauthorized = loadError === "unauthorized";
  const needsPhrase = status?.passphrase_configured === true;
  const bakPresent = status?.plaintext_backup_present === true;
  const passkeyUnlock = passkeyOk && status?.webauthn_registered === true;
  const passkeyName = status?.webauthn_hybrid ? "your iPhone" : unlockName;
  const helloLabel = status?.webauthn_hybrid ? "Unlock with my iPhone" : `Unlock with ${unlockName}`;
  const showGate = sealedGateOpen(status?.sealed, gateDismissed, unauthorized, sessionUnsealed());
  const phraseMismatch = confirmPhrase.length > 0 && newPhrase !== confirmPhrase;
  const protection = protectionText(status?.wrap_method);

  const sealedHint = needsPhrase
    ? passkeyUnlock
      ? `Unlock with ${passkeyName} or your passphrase.`
      : "Enter your passphrase to unlock it."
    : "Unlock it to add or use keys.";

  /** Main unlock button: a passphrase vault opens the gate; a device-wrapped one unlocks now. */
  function startUnlock() {
    if (!needsPhrase) {
      void onUnseal("");
      return;
    }
    setUsePassphrase(true);
    setGateDismissed(false);
  }

  const noticeEl = notice ? (
    <p role="status" aria-live="polite" className={cn("text-sm", NOTICE_TONE[notice.tone])}>
      {notice.text}
    </p>
  ) : null;

  return (
    <div className={cn("mb-6 space-y-3", sealed && "sticky top-topbar z-20")}>
      {!status && !loadError ? (
        <div className={cn(ROW, "border-border bg-card")}>
          <p
            className="flex items-center gap-2 text-sm text-muted-foreground"
            data-testid="vault-seal-state"
          >
            <span aria-hidden className={cn(DOT, "animate-pulse bg-muted-foreground/40")} />
            Checking the vault…
          </p>
        </div>
      ) : null}

      {!status && loadError ? (
        <div
          data-glass
          className={cn(
            ROW,
            unauthorized ? "border-warning-border bg-warning-bg" : "border-danger-border bg-danger-bg",
          )}
        >
          <div className="min-w-0">
            <p
              className="flex items-center gap-2 text-sm font-medium text-foreground"
              data-testid="vault-seal-state"
            >
              <span
                aria-hidden
                className={cn(DOT, unauthorized ? "bg-warning-solid" : "bg-danger-solid")}
              />
              {unauthorized ? "Could not check the vault from here" : "Could not check the vault"}
            </p>
            <p className="mt-0.5 text-sm text-muted-foreground">
              {unauthorized ? VAULT_UNREACHABLE : VAULT_DOWN}
            </p>
          </div>
          <div className="flex shrink-0 flex-wrap gap-2">
            {unauthorized ? (
              <Button asChild variant="outline" size="sm">
                <Link href="/providers">Go to Providers</Link>
              </Button>
            ) : null}
            <Button
              variant={unauthorized ? "ghost" : "outline"}
              size="sm"
              disabled={busy === "status"}
              onClick={() => void onCheck()}
            >
              {busy === "status" ? "Checking…" : "Try again"}
            </Button>
          </div>
        </div>
      ) : null}

      {status && sealed ? (
        <div data-glass className={cn(ROW, "border-warning-border bg-warning-bg")}>
          <div className="min-w-0">
            <p
              className="flex items-center gap-2 text-sm font-medium text-foreground"
              data-testid="vault-seal-state"
            >
              <span aria-hidden className={cn(DOT, "bg-warning-solid")} />
              {SEALED_GATE_TITLE}
            </p>
            <p className="mt-0.5 text-sm text-muted-foreground">{sealedHint}</p>
          </div>
          <div className="flex shrink-0 flex-wrap gap-2">
            {passkeyUnlock ? (
              <Button
                size="sm"
                disabled={busy === "passkey-unseal"}
                onClick={() => void onPasskeyUnseal()}
              >
                {busy === "passkey-unseal" ? "Waiting for your device…" : helloLabel}
              </Button>
            ) : null}
            <Button
              variant={passkeyUnlock ? "outline" : "default"}
              size="sm"
              disabled={busy === "unseal"}
              onClick={startUnlock}
            >
              {busy === "unseal"
                ? "Unlocking…"
                : passkeyUnlock && needsPhrase
                  ? "Use passphrase"
                  : "Unlock"}
            </Button>
            <Button
              variant="ghost"
              size="sm"
              disabled={busy === "status"}
              onClick={() => void onCheck()}
            >
              {busy === "status" ? "Checking…" : "Refresh"}
            </Button>
          </div>
        </div>
      ) : null}

      {status && !sealed ? (
        <div data-glass className="rounded-2xl border border-border bg-card">
          <div className={cn(ROW, "border-0")}>
            <div className="min-w-0">
              <p
                className="flex items-center gap-2 text-sm font-medium text-foreground"
                data-testid="vault-seal-state"
              >
                <span aria-hidden className={cn(DOT, "bg-success-solid")} />
                Vault unlocked
              </p>
              <p className="mt-0.5 text-sm text-muted-foreground">
                Your keys can be saved and used. Lock the vault to hide them until you unlock it
                again.
              </p>
            </div>
            <Button
              variant="outline"
              size="sm"
              className="shrink-0 self-start sm:self-auto"
              disabled={busy === "lock"}
              onClick={() => void onLock()}
            >
              {busy === "lock" ? "Locking…" : "Lock vault"}
            </Button>
          </div>

          <details className="group border-t border-border px-4 py-2 text-sm">
            <summary className="cursor-pointer select-none py-1 text-muted-foreground hover:text-foreground">
              Security options
            </summary>
            <div className="space-y-5 pb-2 pt-3">
              {protection ? <p className="text-muted-foreground">{protection}</p> : null}

              {!status.passphrase_configured ? (
                <form className="space-y-3" onSubmit={(e) => void onSetPassphrase(e)}>
                  <div>
                    <p className="font-medium text-foreground">Add a passphrase</p>
                    <p className="mt-0.5 text-muted-foreground">
                      With a passphrase, the vault stays locked after OpenVault restarts until you
                      type it. Write it down somewhere safe.
                    </p>
                  </div>
                  <div className="grid gap-3 sm:grid-cols-2">
                    <div className="space-y-1.5">
                      <Label htmlFor="vault-set-passphrase">New passphrase</Label>
                      <Input
                        id="vault-set-passphrase"
                        type="password"
                        autoComplete="new-password"
                        value={newPhrase}
                        onChange={(e) => setNewPhrase(e.target.value)}
                      />
                    </div>
                    <div className="space-y-1.5">
                      <Label htmlFor="vault-confirm-passphrase">Type it again</Label>
                      <Input
                        id="vault-confirm-passphrase"
                        type="password"
                        autoComplete="new-password"
                        value={confirmPhrase}
                        onChange={(e) => setConfirmPhrase(e.target.value)}
                      />
                    </div>
                  </div>
                  {phraseMismatch ? (
                    <p className="text-destructive">The two passphrases do not match.</p>
                  ) : null}
                  <Button
                    type="submit"
                    size="sm"
                    disabled={
                      busy === "set-passphrase" || !newPhrase || newPhrase !== confirmPhrase
                    }
                  >
                    {busy === "set-passphrase" ? "Saving…" : "Save passphrase"}
                  </Button>
                </form>
              ) : null}

              {passkeyOk ? (
                <div className="space-y-2">
                  <p className="font-medium text-foreground">Unlock without typing</p>
                  {status.webauthn_registered ? (
                    <div className="flex flex-wrap items-center gap-2">
                      <p className="text-muted-foreground">
                        {status.webauthn_hybrid ? "Your iPhone" : unlockName} can unlock this vault.
                      </p>
                      <Button
                        variant="ghost"
                        size="sm"
                        disabled={busy === "passkey-clear"}
                        onClick={() => void onClearPasskey()}
                      >
                        {busy === "passkey-clear"
                          ? "Turning off…"
                          : status.webauthn_hybrid
                            ? "Stop using my iPhone"
                            : `Turn off ${unlockName} unlock`}
                      </Button>
                    </div>
                  ) : (
                    <>
                      <p className="text-muted-foreground">
                        {status.passphrase_configured
                          ? "Use your fingerprint, face or PIN instead of typing the passphrase."
                          : "Use your fingerprint, face or PIN to unlock the vault."}
                      </p>
                      <div className="flex flex-wrap gap-2">
                        {platformOk ? (
                          <Button
                            variant="outline"
                            size="sm"
                            disabled={busy === "passkey-platform"}
                            onClick={() => void onRegisterPasskey(false)}
                          >
                            {busy === "passkey-platform"
                              ? "Waiting for your device…"
                              : `Set up ${unlockName} unlock`}
                          </Button>
                        ) : null}
                        <Button
                          variant="outline"
                          size="sm"
                          disabled={busy === "passkey-iphone"}
                          onClick={() => void onRegisterPasskey(true)}
                        >
                          {busy === "passkey-iphone" ? "Waiting for your iPhone…" : "Set up iPhone unlock"}
                        </Button>
                      </div>
                    </>
                  )}
                </div>
              ) : null}

              <details className="text-xs text-muted-foreground">
                <summary className="cursor-pointer select-none hover:text-foreground">
                  Technical details
                </summary>
                <p className="mt-2 rounded-lg bg-muted/50 p-3 font-mono break-all">
                  wrap_method={status.wrap_method ?? "none"} · passphrase=
                  {status.passphrase_configured ? "set" : "not set"} · passkey=
                  {status.webauthn_registered ? (status.webauthn_hybrid ? "hybrid" : "platform") : "none"}
                  {status.rp_id ? ` · rp_id=${status.rp_id}` : ""}
                </p>
              </details>
            </div>
          </details>
        </div>
      ) : null}

      {bakPresent ? (
        <div
          data-glass
          className="rounded-2xl border border-warning-border bg-warning-bg px-4 py-3 text-sm text-foreground"
        >
          <p className="flex items-center gap-2 font-medium">
            <span aria-hidden className={cn(DOT, "bg-warning-solid")} />
            An unprotected copy of your vault key is still on this computer.
          </p>
          <p className="mt-1 text-muted-foreground">
            Anyone who copies the vault folder could open your keys without the passphrase. Remove
            it once your passphrase unlocks the vault.
          </p>
          <form
            className="mt-3 flex flex-col gap-2 sm:flex-row sm:items-end"
            onSubmit={(e) => void onRetireBackup(e)}
          >
            {needsPhrase && !sessionPassphrase() ? (
              <div className="space-y-1.5 sm:w-64">
                <Label htmlFor="vault-retire-passphrase">Your passphrase</Label>
                <Input
                  id="vault-retire-passphrase"
                  type="password"
                  autoComplete="current-password"
                  value={retirePhrase}
                  onChange={(e) => setRetirePhrase(e.target.value)}
                />
              </div>
            ) : null}
            <Button type="submit" size="sm" disabled={sealed || busy === "retire-bak"}>
              {busy === "retire-bak" ? "Removing…" : "Remove unprotected copy"}
            </Button>
          </form>
          {sealed ? (
            <p className="mt-2 text-xs text-muted-foreground">Unlock the vault first.</p>
          ) : null}
          <details className="mt-2 text-xs text-muted-foreground">
            <summary className="cursor-pointer select-none hover:text-foreground">
              Technical details
            </summary>
            <p className="mt-1 font-mono">master.key.v0.bak in the OpenVault folder</p>
          </details>
        </div>
      ) : null}

      {showGate ? (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-background/80 p-4 backdrop-blur-sm"
          role="dialog"
          aria-modal="true"
          aria-labelledby="sealed-gate-title"
          data-testid="sealed-gate"
          onKeyDown={(e) => {
            if (e.key === "Escape") setGateDismissed(true);
          }}
        >
          <div className="w-full max-w-md rounded-2xl border border-border bg-card p-6 text-foreground shadow-lg">
            {unauthorized ? (
              <>
                <h2 id="sealed-gate-title" className="text-lg font-semibold">
                  Could not check the vault from here
                </h2>
                <p className="mt-2 text-sm text-muted-foreground">{VAULT_UNREACHABLE}</p>
                <div className="mt-5 flex flex-wrap gap-2">
                  <Button asChild size="sm">
                    <Link href="/providers" onClick={() => setGateDismissed(true)}>
                      Go to Providers
                    </Link>
                  </Button>
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={busy === "status"}
                    onClick={() => void onCheck()}
                  >
                    {busy === "status" ? "Checking…" : "Try again"}
                  </Button>
                  <Button variant="ghost" size="sm" onClick={() => setGateDismissed(true)}>
                    Not now
                  </Button>
                </div>
              </>
            ) : (
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  if (passkeyUnlock && !usePassphrase) void onPasskeyUnseal();
                  else void onUnseal(needsPhrase ? passphrase : "");
                }}
              >
                <h2 id="sealed-gate-title" className="text-lg font-semibold">
                  {SEALED_GATE_TITLE}
                </h2>
                <p className="mt-2 text-sm text-muted-foreground">
                  {passkeyUnlock && !usePassphrase
                    ? SEALED_GATE_HELLO_BODY.replace("Windows Hello", passkeyName)
                    : needsPhrase
                      ? SEALED_GATE_BODY
                      : SEALED_GATE_DEVICE_BODY}
                </p>
                {needsPhrase && (!passkeyUnlock || usePassphrase) ? (
                  <div className="mt-4 space-y-1.5">
                    <Label htmlFor="vault-passphrase">Passphrase</Label>
                    <Input
                      id="vault-passphrase"
                      type="password"
                      autoComplete="current-password"
                      autoFocus
                      value={passphrase}
                      onChange={(e) => setPassphrase(e.target.value)}
                    />
                  </div>
                ) : null}
                <div className="mt-5 flex flex-wrap gap-2">
                  {passkeyUnlock && !usePassphrase ? (
                    <>
                      <Button
                        type="submit"
                        size="sm"
                        data-testid="vault-hello-unlock"
                        autoFocus
                        disabled={busy === "passkey-unseal"}
                      >
                        {busy === "passkey-unseal" ? "Waiting for your device…" : helloLabel}
                      </Button>
                      {needsPhrase ? (
                        <Button variant="outline" size="sm" onClick={() => setUsePassphrase(true)}>
                          Use passphrase
                        </Button>
                      ) : (
                        <Button
                          variant="outline"
                          size="sm"
                          disabled={busy === "unseal"}
                          onClick={() => void onUnseal("")}
                        >
                          {busy === "unseal" ? "Unlocking…" : "Unlock without it"}
                        </Button>
                      )}
                    </>
                  ) : (
                    <Button
                      type="submit"
                      size="sm"
                      disabled={busy === "unseal" || (needsPhrase && !passphrase)}
                    >
                      {busy === "unseal" ? "Unlocking…" : "Unlock"}
                    </Button>
                  )}
                  <Button variant="ghost" size="sm" onClick={() => setGateDismissed(true)}>
                    Not now
                  </Button>
                </div>
                {notice ? <div className="mt-3">{noticeEl}</div> : null}
              </form>
            )}
          </div>
        </div>
      ) : null}

      {!showGate ? noticeEl : null}

      {needsSignIn && !pageShowsSignIn ? (
        <AdminRequiredNotice
          title="Sign in this browser to change the vault"
          message="Locking the vault and changing its passphrase or passkey need this browser signed in. You sign in once."
          onSignedIn={() => {
            setNeedsSignIn(false);
            note("Signed in. Press the button again.");
          }}
        />
      ) : null}
    </div>
  );
}
