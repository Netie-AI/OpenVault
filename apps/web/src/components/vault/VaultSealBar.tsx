"use client";

/**
 * Lock / unseal / passkey controls for the local vault.
 *
 * One status row: state on the left, every action on the right in one line.
 * Passkeys are Windows Hello, Touch ID, or optional iPhone -- not autofill.
 */

import { useEffect, useRef, useState } from "react";
import { ChevronDown, KeyRound, Lock, LockOpen, Smartphone, TriangleAlert } from "lucide-react";
import { Button, buttonVariants } from "@/components/ui/button";
import DropdownMenu, { type MenuAction } from "@/components/ui/DropdownMenu";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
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
  clearVaultPasskey,
  registerVaultPasskey,
  unsealVaultWithPasskey,
  webauthnAvailable,
} from "@/lib/api/webauthn";
import { clearEnvPaste } from "@/lib/vault/envImport";
import {
  SEALED_GATE_BODY,
  SEALED_GATE_HELLO_BODY,
  SEALED_GATE_TITLE,
  sealedGateOpen,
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

const BAR =
  "flex flex-col gap-3 rounded-xl border px-4 py-3 sm:flex-row sm:items-center sm:justify-between";
const BAR_OK = `${BAR} border-border bg-card`;
const BAR_WARN = `${BAR} border-warning-border bg-warning-bg`;
const ICON = "flex size-8 shrink-0 items-center justify-center rounded-full";
const ACTIONS = "flex shrink-0 flex-wrap items-center gap-2";

const WRAP_LABELS: Record<string, string> = {
  "passphrase-scrypt": "Passphrase (scrypt)",
  dpapi: "Windows DPAPI",
  "dpapi-user": "Windows DPAPI (this user)",
};

function wrapLabel(method: string | null | undefined): string {
  if (!method) return "";
  return WRAP_LABELS[method] ?? method.replace(/[-_]/g, " ");
}

function deniedAdmin(err: unknown): boolean {
  return isApiError(err) && err.status === 401;
}

export function VaultSealBar({
  onStatus,
  onNeedsAdmin,
}: {
  onStatus?: (status: VaultStatus) => void;
  /** Called when a vault action is refused for missing admin access (HTTP 401). */
  onNeedsAdmin?: () => void;
}) {
  const [status, setStatus] = useState<VaultStatus | null>(null);
  const [passphrase, setPassphrase] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState("");
  const [passkeyOk, setPasskeyOk] = useState(false);
  const [gateDismissed, setGateDismissed] = useState(() => sessionUnsealed());
  const [usePassphrase, setUsePassphrase] = useState(false);
  const [unauthorized, setUnauthorized] = useState(false);
  const onStatusRef = useRef(onStatus);
  onStatusRef.current = onStatus;
  const onNeedsAdminRef = useRef(onNeedsAdmin);
  onNeedsAdminRef.current = onNeedsAdmin;

  function apply(st: VaultStatus) {
    setStatus(st);
    onStatusRef.current?.(st);
  }

  useEffect(() => {
    setPasskeyOk(webauthnAvailable());
  }, []);

  function note(text: string) {
    setNotice(redactShown(text, [passphrase, sessionPassphrase(), readAdminSession()]));
  }

  /** A 401 on a vault action: say what is missing and let the page offer the fix. */
  function noteDenied(action: string) {
    const fix = onNeedsAdminRef.current ? "Add it below." : "Add it in Settings.";
    note(`${action} needs admin access in this tab. ${fix}`);
    onNeedsAdminRef.current?.();
  }

  useEffect(() => {
    const ac = new AbortController();
    void (async () => {
      try {
        let st = await fetchVaultStatus(ac.signal);
        if (ac.signal.aborted) return;
        const cached = sessionPassphrase();
        try {
          st = await reopenSealedVault(
            st,
            (phrase) => unsealVault(phrase),
            webauthnAvailable() ? unsealVaultWithPasskey : undefined,
          );
        } catch (err) {
          if (ac.signal.aborted) return;
          setUnauthorized(false);
          setGateDismissed(false);
          apply(st);
          setNotice(
            redactShown(isApiError(err) ? err.message : "Unseal failed", [
              cached,
              readAdminSession(),
            ]),
          );
          return;
        }
        if (ac.signal.aborted) return;
        setUnauthorized(false);
        apply(st);
        setGateDismissed(!st.sealed);
      } catch (err) {
        if (ac.signal.aborted) return;
        if (isApiError(err) && err.status === 401) {
          setUnauthorized(true);
          setNotice("Could not read vault lock state.");
          return;
        }
        setNotice(isApiError(err) ? err.message : "Could not read vault lock state");
      }
    })();
    return () => ac.abort();
  }, []);

  async function onCheck() {
    setBusy("status");
    setNotice("");
    const cached = sessionPassphrase();
    try {
      let st = await fetchVaultStatus();
      st = await reopenSealedVault(
        st,
        (phrase) => unsealVault(phrase),
        webauthnAvailable() ? unsealVaultWithPasskey : undefined,
      );
      setUnauthorized(false);
      apply(st);
      setGateDismissed(!st.sealed);
      note(st.sealed ? "Vault is sealed" : "Vault open");
    } catch (err) {
      setGateDismissed(false);
      const raw = isApiError(err)
        ? err.status === 401
          ? "Could not read vault lock state."
          : err.message
        : "Could not read vault lock state";
      if (isApiError(err) && err.status === 401) setUnauthorized(true);
      note(redactShown(raw, [cached]));
    } finally {
      setBusy(null);
    }
  }

  async function onUnseal() {
    setBusy("unseal");
    setNotice("");
    try {
      const typed = passphrase;
      const st = await unsealVault(typed);
      apply(st);
      if (!st.sealed) {
        rememberSessionPassphrase(typed);
        setGateDismissed(true);
      }
      setPassphrase("");
      note(st.sealed ? "Still sealed" : "Vault unsealed");
    } catch (err) {
      note(isApiError(err) ? err.message : "Unseal failed");
    } finally {
      setBusy(null);
    }
  }

  async function onLock() {
    setBusy("lock");
    setNotice("");
    try {
      const st = await lockVault();
      clearSessionPassphrase();
      clearAdminSession();
      clearEnvPaste();
      setGateDismissed(false);
      setUsePassphrase(false);
      apply(st);
      note(st.sealed ? "Vault locked" : "Lock did not seal");
    } catch (err) {
      if (deniedAdmin(err)) noteDenied("Lock");
      else note(isApiError(err) ? err.message : "Lock failed");
    } finally {
      setBusy(null);
    }
  }

  async function onSetPassphrase() {
    setBusy("set-passphrase");
    setNotice("");
    try {
      const st = await setVaultPassphrase(passphrase);
      apply(st);
      setPassphrase("");
      note(
        st.passphrase_configured
          ? "Passphrase configured. Lock, then Unseal, then retire the bak."
          : "Passphrase was not stored",
      );
    } catch (err) {
      if (deniedAdmin(err)) noteDenied("Setting a passphrase");
      else note(isApiError(err) ? err.message : "Set passphrase failed");
    } finally {
      setBusy(null);
    }
  }

  async function onPasskeyUnseal() {
    setBusy("passkey-unseal");
    setNotice("");
    try {
      const st = await unsealVaultWithPasskey();
      apply(st);
      if (!st.sealed) {
        rememberSessionWebAuthn();
        setGateDismissed(true);
        setUsePassphrase(false);
      }
      note(st.sealed ? "Still sealed" : "Vault unsealed with passkey");
    } catch (err) {
      note(
        isApiError(err) ? err.message : err instanceof Error ? err.message : "Passkey unseal failed",
      );
    } finally {
      setBusy(null);
    }
  }

  async function onRegisterPasskey(hybrid: boolean) {
    setBusy(hybrid ? "passkey-iphone" : "passkey-platform");
    setNotice("");
    try {
      const st = await registerVaultPasskey(hybrid);
      apply(st);
      note(
        st.webauthn_registered
          ? hybrid
            ? "iPhone passkey registered. Passphrase still unlocks this vault."
            : "Passkey registered. Windows Hello / Face ID / fingerprint will unseal this vault."
          : "Passkey was not stored",
      );
    } catch (err) {
      if (deniedAdmin(err)) noteDenied("Adding a passkey");
      else
        note(
          isApiError(err)
            ? err.message
            : err instanceof Error
              ? err.message
              : "Passkey register failed",
        );
    } finally {
      setBusy(null);
    }
  }

  async function onClearPasskey() {
    setBusy("passkey-clear");
    setNotice("");
    try {
      const st = await clearVaultPasskey();
      if (!st.webauthn_registered && sessionUnlockKind() === "webauthn") {
        clearSessionPassphrase();
      }
      apply(st);
      note(st.webauthn_registered ? "Passkey still registered" : "Passkey removed");
    } catch (err) {
      if (deniedAdmin(err)) noteDenied("Removing the passkey");
      else note(isApiError(err) ? err.message : "Could not remove passkey");
    } finally {
      setBusy(null);
    }
  }

  async function onRetireBackup() {
    setBusy("retire-bak");
    setNotice("");
    try {
      const st = await retirePlaintextBackup(passphrase);
      apply(st);
      note(
        st.plaintext_backup_present
          ? "Plaintext backup still present"
          : "Plaintext master-key backup retired",
      );
    } catch (err) {
      if (deniedAdmin(err)) noteDenied("Retiring the backup");
      else note(isApiError(err) ? err.message : "Retire failed");
    } finally {
      setBusy(null);
    }
  }

  const sealed = status?.sealed === true;
  const bakPresent = status?.plaintext_backup_present === true;
  const passkeyUnlock = passkeyOk && status?.webauthn_registered === true;
  const helloLabel = status?.webauthn_hybrid
    ? "Unlock with iPhone passkey"
    : "Unlock with Windows Hello";
  const showGate = sealedGateOpen(
    status?.sealed,
    gateDismissed,
    unauthorized,
    sessionUnsealed(),
  );

  const sealedHint = status?.passphrase_configured
    ? passkeyUnlock
      ? status.webauthn_hybrid
        ? "Use your iPhone passkey or the passphrase."
        : "Use Windows Hello or the passphrase."
      : "Enter the passphrase to add or change keys."
    : "Unlock before adding or changing keys.";

  const openMeta = [
    wrapLabel(status?.wrap_method),
    status?.webauthn_registered
      ? status.webauthn_hybrid
        ? "Passkey on iPhone"
        : "Passkey on this PC"
      : "",
    sessionUnsealed() ? "Unlocked for this session" : "",
  ].filter(Boolean);

  const passkeyBusy =
    busy === "passkey-platform" || busy === "passkey-iphone" || busy === "passkey-clear";
  const passkeyActions: MenuAction[] = status?.webauthn_registered
    ? [
        {
          id: "passkey-remove",
          label: "Remove passkey",
          variant: "danger",
          onClick: () => void onClearPasskey(),
        },
      ]
    : [
        {
          id: "passkey-platform",
          label: "This PC (Windows Hello)",
          icon: <KeyRound className="size-4" />,
          onClick: () => void onRegisterPasskey(false),
        },
        {
          id: "passkey-iphone",
          label: "iPhone or nearby phone",
          icon: <Smartphone className="size-4" />,
          onClick: () => void onRegisterPasskey(true),
        },
      ];
  const passkeyTrigger = passkeyBusy
    ? busy === "passkey-iphone"
      ? "Waiting for iPhone..."
      : "Waiting for device..."
    : status?.webauthn_registered
      ? "Passkey"
      : "Add passkey";

  return (
    <div className="mb-6 space-y-2">
      {!status && unauthorized ? (
        <div data-glass className={BAR_WARN}>
          <div className="flex min-w-0 items-center gap-3">
            <span className={`${ICON} bg-warning/15 text-warning`}>
              <Lock className="size-4" />
            </span>
            <p className="text-sm font-medium text-foreground" data-testid="vault-seal-state">
              {SEALED_GATE_TITLE}
            </p>
          </div>
          <div className={ACTIONS}>
            <Button size="sm" onClick={() => setGateDismissed(false)}>
              Enter passphrase
            </Button>
          </div>
        </div>
      ) : null}

      {status && sealed ? (
        <div data-glass className={BAR_WARN}>
          <div className="flex min-w-0 items-center gap-3">
            <span className={`${ICON} bg-warning/15 text-warning`}>
              <Lock className="size-4" />
            </span>
            <div className="min-w-0">
              <p className="text-sm font-medium text-foreground" data-testid="vault-seal-state">
                {SEALED_GATE_TITLE}
              </p>
              <p className="text-xs text-muted-foreground">{sealedHint}</p>
            </div>
          </div>
          <div className={ACTIONS}>
            {passkeyUnlock ? (
              <Button
                size="sm"
                disabled={busy === "passkey-unseal"}
                onClick={() => void onPasskeyUnseal()}
              >
                {busy === "passkey-unseal" ? "Waiting for device..." : helloLabel}
              </Button>
            ) : null}
            <Button
              variant={passkeyUnlock ? "outline" : "default"}
              size="sm"
              onClick={() => {
                if (passkeyUnlock) setUsePassphrase(true);
                setGateDismissed(false);
              }}
            >
              {passkeyUnlock ? "Use passphrase" : "Enter passphrase"}
            </Button>
          </div>
        </div>
      ) : null}

      {status && !sealed ? (
        <div data-glass className={BAR_OK}>
          <div className="flex min-w-0 items-center gap-3">
            <span className={`${ICON} bg-success/15 text-success`}>
              <LockOpen className="size-4" />
            </span>
            <div className="min-w-0">
              <p className="text-sm font-medium text-foreground" data-testid="vault-seal-state">
                Vault open
              </p>
              {openMeta.length ? (
                <p className="truncate text-xs text-muted-foreground">{openMeta.join(" · ")}</p>
              ) : null}
            </div>
          </div>
          <div className={ACTIONS}>
            {!status.passphrase_configured ? (
              <>
                <Label htmlFor="vault-set-passphrase" className="sr-only">
                  New passphrase
                </Label>
                <Input
                  id="vault-set-passphrase"
                  type="password"
                  autoComplete="new-password"
                  placeholder="New passphrase"
                  className="h-8 w-44 rounded-lg text-xs"
                  value={passphrase}
                  onChange={(e) => setPassphrase(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") void onSetPassphrase();
                  }}
                />
                <Button
                  size="sm"
                  disabled={busy === "set-passphrase" || !passphrase}
                  onClick={() => void onSetPassphrase()}
                >
                  {busy === "set-passphrase" ? "Saving..." : "Set passphrase"}
                </Button>
              </>
            ) : null}
            {passkeyOk ? (
              <DropdownMenu
                actions={passkeyActions}
                align="right"
                disabled={passkeyBusy}
                trigger={
                  <span className={buttonVariants({ variant: "outline", size: "sm" })}>
                    <KeyRound />
                    {passkeyTrigger}
                    <ChevronDown className="opacity-60" />
                  </span>
                }
              />
            ) : null}
            <Button
              variant="outline"
              size="sm"
              disabled={busy === "lock"}
              onClick={() => void onLock()}
            >
              <Lock />
              {busy === "lock" ? "Locking..." : "Lock"}
            </Button>
          </div>
        </div>
      ) : null}

      {bakPresent ? (
        <div data-glass className={BAR_WARN}>
          <div className="flex min-w-0 items-center gap-3">
            <span className={`${ICON} bg-warning/15 text-warning`}>
              <TriangleAlert className="size-4" />
            </span>
            <div className="min-w-0">
              <p className="text-sm font-medium text-foreground">
                Plaintext master-key backup is on disk (master.key.v0.bak).
              </p>
              <p className="text-xs text-muted-foreground">
                Copying this vault folder can open sealed rows without the passphrase. Retire it
                after the live wrapped key verifies.
              </p>
            </div>
          </div>
          <div className={ACTIONS}>
            <Button
              size="sm"
              disabled={sealed || busy === "retire-bak"}
              onClick={() => void onRetireBackup()}
            >
              {busy === "retire-bak" ? "Retiring..." : "Retire plaintext backup"}
            </Button>
          </div>
        </div>
      ) : null}

      {notice ? (
        <p role="status" className="px-1 text-xs text-muted-foreground">
          {notice}
        </p>
      ) : null}

      {showGate ? (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
          role="dialog"
          aria-modal="true"
          aria-labelledby="sealed-gate-title"
          data-testid="sealed-gate"
        >
          <div className="w-full max-w-md rounded-2xl border border-border bg-card p-6 text-foreground shadow-xl">
            <div className="flex items-center gap-3">
              <span className={`${ICON} bg-warning/15 text-warning`}>
                <Lock className="size-4" />
              </span>
              <h2 id="sealed-gate-title" className="text-lg font-semibold">
                {SEALED_GATE_TITLE}
              </h2>
            </div>
            <p className="mt-3 text-sm text-muted-foreground">
              {passkeyUnlock && !usePassphrase ? SEALED_GATE_HELLO_BODY : SEALED_GATE_BODY}
            </p>
            {!passkeyUnlock || usePassphrase ? (
              <div className="mt-4 space-y-1.5">
                <Label htmlFor="vault-passphrase">Passphrase</Label>
                <Input
                  id="vault-passphrase"
                  type="password"
                  autoComplete="current-password"
                  autoFocus
                  value={passphrase}
                  onChange={(e) => setPassphrase(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") void onUnseal();
                  }}
                />
              </div>
            ) : null}
            <div className="mt-6 flex flex-wrap items-center justify-end gap-2">
              <Button variant="ghost" size="sm" onClick={() => setGateDismissed(true)}>
                Not now
              </Button>
              <Button
                variant="outline"
                size="sm"
                disabled={busy === "status"}
                onClick={() => void onCheck()}
              >
                {busy === "status" ? "Checking..." : "Check again"}
              </Button>
              {passkeyUnlock && !usePassphrase ? (
                <Button variant="outline" size="sm" onClick={() => setUsePassphrase(true)}>
                  Use passphrase
                </Button>
              ) : null}
              {passkeyUnlock ? (
                <Button
                  size="sm"
                  variant={usePassphrase ? "outline" : "default"}
                  data-testid="vault-hello-unlock"
                  disabled={busy === "passkey-unseal"}
                  onClick={() => void onPasskeyUnseal()}
                >
                  {busy === "passkey-unseal" ? "Waiting for device..." : helloLabel}
                </Button>
              ) : null}
              {!passkeyUnlock || usePassphrase ? (
                <Button size="sm" disabled={busy === "unseal"} onClick={() => void onUnseal()}>
                  {busy === "unseal" ? "Unsealing..." : "Unseal"}
                </Button>
              ) : null}
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}
