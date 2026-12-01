"use client";

/**
 * Vault lock row for the top of a page: one line with the lock state, an
 * optional page summary, and at most two buttons. Passphrase and passkey setup
 * open under the row from its Security button.
 *
 * Passkeys here are Windows Hello, Touch ID, or an iPhone, used only to unlock
 * the vault. They are not autofill.
 */

import { useCallback, useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import Link from "next/link";
import { AdminRequiredNotice } from "@/components/shared/AdminRequiredNotice";
import { TechnicalDetails } from "@/components/shared/TechnicalDetails";
import { Button } from "@/components/ui/button";
import DropdownMenu, { type MenuAction } from "@/components/ui/DropdownMenu";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { StatusBadge, type StatusTone } from "@/components/ui/StatusBadge";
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
import { VAULT_DOWN } from "@/keys/copy";
import { isSignInRefusal, vaultActionError } from "@/keys/errors";

type Tone = "info" | "success" | "error";
type Notice = { tone: Tone; text: string } | null;
type LoadError = "unauthorized" | "unreachable" | null;

const NOTICE_TONE: Record<Tone, string> = {
  info: "text-muted-foreground",
  success: "text-success",
  error: "text-destructive",
};

// A 401 on the status check: the vault answered, but this browser is not signed in.
const CANT_REACH_TITLE = "This browser is not signed in";
const CANT_REACH_TEXT = "Sign in on Providers, or open this page on the computer running OpenVault.";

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

/** The one status row: "Vault", a badge, the page summary, an optional line, and its buttons. */
function StatusRow({
  tone,
  badge,
  summary,
  line,
  actions,
  className,
}: {
  tone: StatusTone;
  badge: string;
  summary?: ReactNode;
  line?: ReactNode;
  actions?: ReactNode;
  className?: string;
}) {
  return (
    <div className={cn("flex flex-wrap items-center gap-x-3 gap-y-2 px-4 py-2.5", className)}>
      <div className="min-w-0 flex-[1_1_12rem]">
        <div
          className="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm font-medium text-foreground"
          data-testid="vault-seal-state"
        >
          Vault
          <StatusBadge tone={tone}>{badge}</StatusBadge>
          {summary}
        </div>
        {line ? <p className="mt-0.5 text-xs text-muted-foreground">{line}</p> : null}
      </div>
      {actions ? (
        <div className="flex shrink-0 flex-wrap items-center gap-2">{actions}</div>
      ) : null}
    </div>
  );
}

export function VaultSealBar({
  onStatus,
  onState,
  pageShowsSignIn = false,
  summary,
  onlyWhenLocked = false,
}: {
  onStatus?: (status: VaultStatus) => void;
  /** Called with "sealed" / "open" on every status, and "unknown" when the check fails. */
  onState?: (state: VaultState) => void;
  /** The page already shows a sign-in box, so this bar does not add a second one. */
  pageShowsSignIn?: boolean;
  /** Short page facts shown in the row after the lock badge, such as key counts. */
  summary?: ReactNode;
  /** Pages that only need the vault open show this card only while something needs doing. */
  onlyWhenLocked?: boolean;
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
  const [securityOpen, setSecurityOpen] = useState(false);
  // Two-step confirm for the actions that cannot be taken back in one click.
  const [confirmPasskeyOff, setConfirmPasskeyOff] = useState(false);
  const [confirmRetire, setConfirmRetire] = useState(false);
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
      if (!st.passphrase_configured) {
        note("The passphrase was not saved. Try again.", "error");
        return;
      }
      setNewPhrase("");
      setConfirmPhrase("");
      if (st.plaintext_backup_present) {
        note(
          "Passphrase saved. Lock the vault, unlock it with the new passphrase, then remove the unprotected copy.",
          "success",
        );
      } else {
        note("Passphrase saved. You will need it after OpenVault restarts.", "success");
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
        setConfirmPasskeyOff(false);
        note(
          `${hybrid ? "Your iPhone" : unlockName} can now unlock the vault. Your passphrase still works.`,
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
      setConfirmPasskeyOff(false);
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
    if (!confirmRetire) {
      setConfirmRetire(true);
      return;
    }
    setBusy("retire-bak");
    setNotice(null);
    try {
      const st = await retirePlaintextBackup(phrase);
      apply(st);
      setConfirmRetire(false);
      if (st.plaintext_backup_present) {
        note("The unprotected copy is still there. Try again.", "error");
      } else {
        setRetirePhrase("");
        note("Unprotected copy removed.", "success");
      }
    } catch (err) {
      setConfirmRetire(false);
      failed(err, "Could not remove the unprotected copy. Check the passphrase and try again.");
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
  const deviceName = status?.webauthn_hybrid ? "iPhone" : unlockName;
  const helloLabel = `Unlock with ${deviceName}`;
  const showGate = sealedGateOpen(status?.sealed, gateDismissed, unauthorized, sessionUnsealed());
  const phraseMismatch = confirmPhrase.length > 0 && newPhrase !== confirmPhrase;
  const protection = protectionText(status?.wrap_method);
  const retireNeedsPhrase = needsPhrase && !sessionPassphrase();
  // One unlock or one passkey setup at a time: the other buttons wait.
  const unlocking = busy === "unseal" || busy === "passkey-unseal";
  const registering = busy === "passkey-platform" || busy === "passkey-iphone";

  const sealedHint = needsPhrase
    ? passkeyUnlock
      ? `Use ${passkeyName} or your passphrase.`
      : "Enter your passphrase to unlock."
    : "Unlock to add or use keys.";

  /** Main unlock button: a passphrase vault opens the gate; a device-wrapped one unlocks now. */
  function startUnlock() {
    if (!needsPhrase) {
      void onUnseal("");
      return;
    }
    setUsePassphrase(true);
    setGateDismissed(false);
  }

  // Passkey vaults: the second way in and the status check share one menu.
  const sealedMenu: MenuAction[] = [
    {
      id: "unlock-other",
      label:
        busy === "unseal" ? "Unlocking…" : needsPhrase ? "Use passphrase" : "Unlock without passkey",
      disabled: unlocking,
      onClick: startUnlock,
    },
    {
      id: "check",
      label: busy === "status" ? "Checking…" : "Refresh",
      disabled: busy === "status",
      onClick: () => void onCheck(),
    },
  ];

  const noticeEl = notice ? (
    <p role="status" aria-live="polite" className={cn("text-sm", NOTICE_TONE[notice.tone])}>
      {notice.text}
    </p>
  ) : null;

  const checkButton = (label: string, variant: "outline" | "ghost") => (
    <Button variant={variant} size="sm" disabled={busy === "status"} onClick={() => void onCheck()}>
      {busy === "status" ? "Checking…" : label}
    </Button>
  );

  if (onlyWhenLocked && status && !sealed && !loadError && !notice && !busy && !needsSignIn) {
    return null;
  }

  return (
    <div className={cn("mb-4 space-y-3", sealed && "sticky top-topbar z-20")}>
      <div data-glass className="rounded-2xl border border-border bg-card">
        {!status && !loadError ? (
          <StatusRow tone="neutral" badge="Checking" summary={summary} />
        ) : null}

        {!status && loadError ? (
          <StatusRow
            tone={unauthorized ? "warning" : "danger"}
            badge={unauthorized ? "Not signed in" : "Not responding"}
            summary={summary}
            line={unauthorized ? CANT_REACH_TEXT : VAULT_DOWN}
            actions={
              <>
                {unauthorized ? (
                  <Button asChild variant="outline" size="sm">
                    <Link href="/providers">Open Providers</Link>
                  </Button>
                ) : null}
                {checkButton("Try again", unauthorized ? "ghost" : "outline")}
              </>
            }
          />
        ) : null}

        {status && sealed ? (
          <StatusRow
            tone="warning"
            badge="Locked"
            summary={summary}
            line={sealedHint}
            actions={
              passkeyUnlock ? (
                <>
                  <Button size="sm" disabled={unlocking} onClick={() => void onPasskeyUnseal()}>
                    {busy === "passkey-unseal" ? "Waiting for device…" : helloLabel}
                  </Button>
                  <DropdownMenu actions={sealedMenu} triggerAriaLabel="More unlock options" />
                </>
              ) : (
                <>
                  <Button size="sm" disabled={unlocking} onClick={startUnlock}>
                    {busy === "unseal" ? "Unlocking…" : "Unlock"}
                  </Button>
                  {checkButton("Refresh", "ghost")}
                </>
              )
            }
          />
        ) : null}

        {status && !sealed ? (
          <>
            <StatusRow
              tone="success"
              badge="Unlocked"
              summary={summary}
              actions={
                <>
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={busy === "lock"}
                    onClick={() => void onLock()}
                  >
                    {busy === "lock" ? "Locking…" : "Lock vault"}
                  </Button>
                  <Button
                    variant="ghost"
                    size="sm"
                    aria-expanded={securityOpen}
                    aria-controls="vault-security-options"
                    onClick={() => setSecurityOpen((v) => !v)}
                  >
                    Security
                  </Button>
                </>
              }
            />

            {securityOpen ? (
              <div id="vault-security-options" className="border-t border-border px-4 py-2 text-sm">
                <p className="pt-1 font-medium text-foreground">Security options</p>
                <div className="space-y-6 pb-2 pt-3">
                  {protection ? <p className="text-muted-foreground">{protection}</p> : null}

                  {!status.passphrase_configured ? (
                    <form className="space-y-3" onSubmit={(e) => void onSetPassphrase(e)}>
                      <div>
                        <p className="font-medium text-foreground">Add a passphrase</p>
                        <p className="mt-0.5 text-muted-foreground">
                          You will type it after each restart. Keep it somewhere safe.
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
                            aria-invalid={phraseMismatch || undefined}
                            aria-describedby={phraseMismatch ? "vault-passphrase-mismatch" : undefined}
                            onChange={(e) => setConfirmPhrase(e.target.value)}
                          />
                        </div>
                      </div>
                      {phraseMismatch ? (
                        <p id="vault-passphrase-mismatch" className="text-destructive">
                          The two passphrases do not match.
                        </p>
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
                        confirmPasskeyOff ? (
                          <div className="flex flex-wrap items-center gap-2">
                            <p className="text-foreground">Turn off {deviceName} unlock?</p>
                            <Button
                              variant="destructive"
                              size="sm"
                              disabled={busy === "passkey-clear"}
                              onClick={() => void onClearPasskey()}
                            >
                              {busy === "passkey-clear" ? "Turning off…" : "Turn off"}
                            </Button>
                            <Button
                              variant="ghost"
                              size="sm"
                              disabled={busy === "passkey-clear"}
                              onClick={() => setConfirmPasskeyOff(false)}
                            >
                              Cancel
                            </Button>
                          </div>
                        ) : (
                          <div className="flex flex-wrap items-center gap-2">
                            <StatusBadge tone="success">{deviceName} on</StatusBadge>
                            <Button
                              variant="ghost"
                              size="sm"
                              onClick={() => setConfirmPasskeyOff(true)}
                            >
                              Turn off
                            </Button>
                          </div>
                        )
                      ) : (
                        <>
                          <p className="text-muted-foreground">
                            Use your fingerprint, face or PIN to unlock.
                          </p>
                          <div className="flex flex-wrap gap-2">
                            {platformOk ? (
                              <Button
                                variant="outline"
                                size="sm"
                                disabled={registering}
                                onClick={() => void onRegisterPasskey(false)}
                              >
                                {busy === "passkey-platform" ? "Waiting for device…" : `Set up ${unlockName}`}
                              </Button>
                            ) : null}
                            <Button
                              variant="outline"
                              size="sm"
                              disabled={registering}
                              onClick={() => void onRegisterPasskey(true)}
                            >
                              {busy === "passkey-iphone" ? "Waiting for iPhone…" : "Set up iPhone"}
                            </Button>
                          </div>
                        </>
                      )}
                    </div>
                  ) : null}

                  <TechnicalDetails
                    rows={[
                      ["Protection", status.wrap_method ?? "none"],
                      ["Passphrase", status.passphrase_configured ? "set" : "not set"],
                      [
                        "Passkey",
                        status.webauthn_registered
                          ? status.webauthn_hybrid
                            ? "hybrid"
                            : "platform"
                          : "none",
                      ],
                      ["Passkey site", status.rp_id],
                    ]}
                  />
                </div>
              </div>
            ) : null}
          </>
        ) : null}
      </div>

      {bakPresent ? (
        <div
          data-glass
          className="space-y-3 rounded-2xl border border-warning-border bg-warning-bg px-4 py-3 text-sm text-foreground"
        >
          <p className="flex flex-wrap items-center gap-2 font-medium">
            <StatusBadge tone="warning">Needs attention</StatusBadge>
            An unprotected copy of your vault key is on this computer.
          </p>
          <form
            className="flex flex-col gap-2 sm:flex-row sm:items-end"
            onSubmit={(e) => void onRetireBackup(e)}
          >
            {retireNeedsPhrase ? (
              <div className="space-y-1.5 sm:w-64">
                <Label htmlFor="vault-retire-passphrase">Your passphrase</Label>
                <Input
                  id="vault-retire-passphrase"
                  type="password"
                  autoComplete="current-password"
                  value={retirePhrase}
                  onChange={(e) => {
                    setRetirePhrase(e.target.value);
                    setConfirmRetire(false);
                  }}
                />
              </div>
            ) : null}
            {confirmRetire ? (
              <div className="flex flex-wrap items-center gap-2">
                <span>Remove it? This cannot be undone.</span>
                <Button
                  type="submit"
                  variant="destructive"
                  size="sm"
                  disabled={sealed || busy === "retire-bak"}
                >
                  {busy === "retire-bak" ? "Removing…" : "Remove"}
                </Button>
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={busy === "retire-bak"}
                  onClick={() => setConfirmRetire(false)}
                >
                  Cancel
                </Button>
              </div>
            ) : (
              <Button
                type="submit"
                variant="outline"
                size="sm"
                disabled={sealed || (retireNeedsPhrase && !retirePhrase)}
              >
                Remove copy
              </Button>
            )}
          </form>
          {sealed ? <p className="text-xs text-muted-foreground">Unlock the vault first.</p> : null}
          <TechnicalDetails rows={[["File", "master.key.v0.bak in the OpenVault folder"]]} />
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
                  {CANT_REACH_TITLE}
                </h2>
                <p className="mt-2 text-sm text-muted-foreground">{CANT_REACH_TEXT}</p>
                <div className="mt-5 flex flex-wrap gap-2">
                  <Button asChild size="sm">
                    <Link href="/providers" onClick={() => setGateDismissed(true)}>
                      Open Providers
                    </Link>
                  </Button>
                  {checkButton("Try again", "outline")}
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
                        disabled={unlocking}
                      >
                        {busy === "passkey-unseal" ? "Waiting for device…" : helloLabel}
                      </Button>
                      {needsPhrase ? (
                        <Button variant="outline" size="sm" onClick={() => setUsePassphrase(true)}>
                          Use passphrase
                        </Button>
                      ) : (
                        <Button
                          variant="outline"
                          size="sm"
                          disabled={unlocking}
                          onClick={() => void onUnseal("")}
                        >
                          {busy === "unseal" ? "Unlocking…" : "Unlock without passkey"}
                        </Button>
                      )}
                    </>
                  ) : (
                    <Button
                      type="submit"
                      size="sm"
                      disabled={unlocking || (needsPhrase && !passphrase)}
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
          title="Sign in to change the vault"
          message="Locking the vault or changing how it unlocks needs this browser signed in. You sign in once."
          onSignedIn={() => {
            setNeedsSignIn(false);
            note("Signed in. Try again.");
          }}
        />
      ) : null}
    </div>
  );
}
