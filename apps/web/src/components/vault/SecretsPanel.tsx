"use client";

/**
 * Passwords, sign-in codes (TOTP) and payment cards over `/api/secrets*`.
 *
 * Masks in the list; reveal only on click (cleared after a short window).
 * A TOTP row never calls `/reveal` (the backend refuses the seed): it asks
 * `/current-code` for the six digits instead.
 * No CVV field: the backend refuses CVV with 400 and that refusal must stay visible.
 * Sealed vault: parent shows VaultSealBar; this panel only disables mutate.
 * Every `/api/secrets*` route needs the admin token (the loopback attach does
 * not cover it), so a 401 replaces the lists with one notice instead of
 * showing false empty states.
 */

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { KeyRound } from "lucide-react";
import { Button } from "@/components/ui/button";
import DropdownMenu, { type MenuAction } from "@/components/ui/DropdownMenu";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Modal } from "@/components/ui/Modal";
import { needsAdminToken, vaultErrorText, wasAborted } from "@/lib/api/keys";
import {
  createCard,
  createPassword,
  createTotp,
  deleteSecret,
  fetchCurrentTotpCode,
  listSecrets,
  revealSecretValue,
  revokeSecret,
  rotateSecret,
  type SecretLifecycle,
  type SecretRow,
} from "@/lib/api/secrets";

const REVEAL_TTL_MS = 15_000;

type CreateMode = "password" | "totp" | "card" | null;
type Tone = "ok" | "error" | "info";
type Notice = { tone: Tone; text: string };
type ConfirmTarget = { kind: "delete" | "retire"; row: SecretRow } | null;

const LIFECYCLE_WORDS: Record<Exclude<SecretLifecycle, "active">, string> = {
  revoked: "Retired",
  rotated: "Replaced",
  compromised: "Exposed",
};

const TONE_CLASS: Record<Tone, string> = {
  ok: "text-success",
  error: "text-destructive",
  info: "text-muted-foreground",
};

/**
 * One notice for "this needs the admin token", shared with the vault page so
 * the wording and the fix are the same everywhere.
 */
export function AdminTokenNotice({
  title,
  body,
}: {
  title: string;
  body: string;
}) {
  return (
    <div
      data-glass
      role="status"
      className="flex flex-wrap items-start gap-3 rounded-2xl border border-info-border bg-info-bg p-4"
    >
      <KeyRound aria-hidden className="mt-0.5 size-4 shrink-0 text-info" />
      <div className="min-w-0 flex-1">
        <p className="text-sm font-medium text-foreground">{title}</p>
        <p className="mt-1 text-sm text-muted-foreground">{body}</p>
        <p className="mt-1 text-xs text-muted-foreground">
          The token is in the file named admin_token in your OpenVault data folder.
        </p>
      </div>
      <Button asChild variant="outline" size="sm">
        <Link href="/providers">Open Providers</Link>
      </Button>
    </div>
  );
}

function digitsOnly(value: string): string {
  return value.replace(/[\s-]/g, "");
}

function cardNumberError(value: string): string {
  if (!value.trim()) return "";
  const digits = digitsOnly(value);
  if (!/^\d+$/.test(digits)) return "Use numbers only.";
  if (digits.length < 12 || digits.length > 19) return "A card number has 12 to 19 digits.";
  return "";
}

function monthError(value: string): string {
  if (!value.trim()) return "";
  const n = Number(value);
  if (!/^\d{1,2}$/.test(value.trim()) || n < 1 || n > 12) return "Use a month from 1 to 12.";
  return "";
}

function yearError(value: string): string {
  if (!value.trim()) return "";
  if (!/^\d{4}$/.test(value.trim())) return "Use four digits, like 2029.";
  if (Number(value) < new Date().getFullYear()) return "That year has already passed.";
  return "";
}

export function SecretsPanel({
  sealed: sealState,
  adminNoticeAbove = false,
}: {
  sealed: boolean | null;
  /** The page already shows the admin token notice; point to it, not a second card. */
  adminNoticeAbove?: boolean;
}) {
  // null means the seal state is not known yet: keep actions off, but do not
  // tell the user to unlock a vault that may already be open.
  const sealed = sealState !== false;
  const [secrets, setSecrets] = useState<SecretRow[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [adminNeeded, setAdminNeeded] = useState(false);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [rowNotice, setRowNotice] = useState<Record<string, Notice>>({});
  const [busy, setBusy] = useState<string | null>(null);
  const [revealed, setRevealed] = useState<Record<string, string>>({});
  const [createMode, setCreateMode] = useState<CreateMode>(null);
  const [rotateTarget, setRotateTarget] = useState<SecretRow | null>(null);
  const [confirm, setConfirm] = useState<ConfirmTarget>(null);
  const [formError, setFormError] = useState("");
  const [reloadTick, setReloadTick] = useState(0);
  const timers = useRef<Map<string, number>>(new Map());

  // Password form
  const [pwLabel, setPwLabel] = useState("");
  const [pwUser, setPwUser] = useState("");
  const [pwUrl, setPwUrl] = useState("");
  const [pwSecret, setPwSecret] = useState("");

  // Sign-in code form: the seed is never listed after save
  const [totpLabel, setTotpLabel] = useState("");
  const [totpUser, setTotpUser] = useState("");
  const [totpUrl, setTotpUrl] = useState("");
  const [totpSeed, setTotpSeed] = useState("");
  const [filter, setFilter] = useState("");

  // Card form: no CVV
  const [cardLabel, setCardLabel] = useState("");
  const [cardPan, setCardPan] = useState("");
  const [cardHolder, setCardHolder] = useState("");
  const [cardMonth, setCardMonth] = useState("");
  const [cardYear, setCardYear] = useState("");

  // Replace form
  const [rotateValue, setRotateValue] = useState("");
  const [rotateMonth, setRotateMonth] = useState("");
  const [rotateYear, setRotateYear] = useState("");

  const refresh = useCallback(async (signal?: AbortSignal) => {
    const rows = await listSecrets({ signal });
    setSecrets(rows);
    setLoadError(null);
    setAdminNeeded(false);
  }, []);

  useEffect(() => {
    const ac = new AbortController();
    void (async () => {
      try {
        await refresh(ac.signal);
      } catch (err) {
        if (ac.signal.aborted || wasAborted(err)) return;
        if (needsAdminToken(err)) {
          setAdminNeeded(true);
          setLoadError(null);
          return;
        }
        setLoadError(vaultErrorText(err, "Could not load your passwords and cards."));
      }
    })();
    return () => ac.abort();
  }, [refresh, sealed, reloadTick]);

  const hide = useCallback((id: string) => {
    const t = timers.current.get(id);
    if (t !== undefined) window.clearTimeout(t);
    timers.current.delete(id);
    setRevealed((r) => {
      if (!(id in r)) return r;
      const next = { ...r };
      delete next[id];
      return next;
    });
  }, []);

  const hideAll = useCallback(() => {
    for (const t of timers.current.values()) window.clearTimeout(t);
    timers.current.clear();
    setRevealed({});
  }, []);

  // One timer per revealed item, so showing a second item does not restart
  // the first one's countdown.
  const showValue = useCallback(
    (id: string, value: string) => {
      const old = timers.current.get(id);
      if (old !== undefined) window.clearTimeout(old);
      timers.current.set(
        id,
        window.setTimeout(() => hide(id), REVEAL_TTL_MS),
      );
      setRevealed((r) => ({ ...r, [id]: value }));
    },
    [hide],
  );

  useEffect(() => {
    if (sealed) hideAll();
  }, [sealed, hideAll]);

  useEffect(() => () => hideAll(), [hideAll]);

  function noteFor(id: string, value: Notice | null) {
    setRowNotice((m) => {
      const next = { ...m };
      if (value) next[id] = value;
      else delete next[id];
      return next;
    });
  }

  function failed(err: unknown, fallback: string): string {
    if (needsAdminToken(err)) setAdminNeeded(true);
    return vaultErrorText(err, fallback);
  }

  async function runRow(row: SecretRow, action: () => Promise<unknown>, done: string, fallback: string) {
    setBusy(row.id);
    noteFor(row.id, null);
    hide(row.id);
    try {
      await action();
      await refresh();
      setNotice({ tone: "ok", text: done });
    } catch (err) {
      noteFor(row.id, { tone: "error", text: failed(err, fallback) });
    } finally {
      setBusy(null);
    }
  }

  async function toggleReveal(row: SecretRow) {
    if (revealed[row.id]) {
      hide(row.id);
      return;
    }
    setBusy(`reveal-${row.id}`);
    noteFor(row.id, null);
    try {
      if (row.kind === "totp") {
        const { code } = await fetchCurrentTotpCode(row.id);
        showValue(row.id, code);
      } else {
        const { secret } = await revealSecretValue(row.id);
        showValue(row.id, secret);
      }
    } catch (err) {
      noteFor(row.id, { tone: "error", text: failed(err, "Could not show this item.") });
    } finally {
      setBusy(null);
    }
  }

  async function copyValue(row: SecretRow) {
    const value = revealed[row.id];
    if (!value) return;
    try {
      await navigator.clipboard.writeText(value);
      noteFor(row.id, { tone: "ok", text: "Copied." });
    } catch {
      noteFor(row.id, {
        tone: "error",
        text: "The browser blocked copying. Select the text and copy it yourself.",
      });
    }
  }

  function resetCreateForms() {
    setPwLabel("");
    setPwUser("");
    setPwUrl("");
    setPwSecret("");
    setTotpLabel("");
    setTotpUser("");
    setTotpUrl("");
    setTotpSeed("");
    setCardLabel("");
    setCardPan("");
    setCardHolder("");
    setCardMonth("");
    setCardYear("");
    setFormError("");
  }

  function closeCreate() {
    setCreateMode(null);
    resetCreateForms();
  }

  async function submitPassword() {
    setBusy("create-pw");
    setFormError("");
    try {
      await createPassword({
        label: pwLabel.trim(),
        password: pwSecret,
        username: pwUser.trim() || undefined,
        url: pwUrl.trim() || undefined,
      });
      closeCreate();
      setNotice({ tone: "ok", text: "Password saved." });
      await refresh().catch(() => setReloadTick((n) => n + 1));
    } catch (err) {
      setFormError(failed(err, "Could not save the password."));
    } finally {
      setBusy(null);
    }
  }

  async function submitTotp() {
    setBusy("create-totp");
    setFormError("");
    try {
      await createTotp({
        label: totpLabel.trim(),
        seed: totpSeed.trim(),
        username: totpUser.trim() || undefined,
        url: totpUrl.trim() || undefined,
      });
      closeCreate();
      setNotice({ tone: "ok", text: "Sign-in code saved." });
      await refresh().catch(() => setReloadTick((n) => n + 1));
    } catch (err) {
      setFormError(failed(err, "Could not save the sign-in code."));
    } finally {
      setBusy(null);
    }
  }

  async function submitCard() {
    setBusy("create-card");
    setFormError("");
    try {
      await createCard({
        label: cardLabel.trim(),
        pan: digitsOnly(cardPan),
        exp_month: Number(cardMonth),
        exp_year: Number(cardYear),
        cardholder: cardHolder.trim() || undefined,
      });
      closeCreate();
      setNotice({ tone: "ok", text: "Card saved." });
      await refresh().catch(() => setReloadTick((n) => n + 1));
    } catch (err) {
      setFormError(failed(err, "Could not save the card."));
    } finally {
      setBusy(null);
    }
  }

  function openRotate(row: SecretRow) {
    setRotateValue("");
    setRotateMonth(row.kind === "payment_card" && row.exp_month != null ? String(row.exp_month) : "");
    setRotateYear(row.kind === "payment_card" && row.exp_year != null ? String(row.exp_year) : "");
    setFormError("");
    setRotateTarget(row);
  }

  async function submitRotate() {
    if (!rotateTarget) return;
    const row = rotateTarget;
    setBusy(`rotate-${row.id}`);
    setFormError("");
    hide(row.id);
    try {
      if (row.kind === "password") {
        await rotateSecret(row.id, { new_password: rotateValue });
      } else if (row.kind === "payment_card") {
        await rotateSecret(row.id, {
          new_pan: digitsOnly(rotateValue),
          exp_month: rotateMonth ? Number(rotateMonth) : undefined,
          exp_year: rotateYear ? Number(rotateYear) : undefined,
        });
      } else {
        throw new Error("A sign-in code is replaced by saving a new one.");
      }
      setRotateTarget(null);
      setRotateValue("");
      setRotateMonth("");
      setRotateYear("");
      setNotice({ tone: "ok", text: `Replaced ${row.label}. The old value is kept as history.` });
      await refresh().catch(() => setReloadTick((n) => n + 1));
    } catch (err) {
      setFormError(failed(err, "Could not replace it."));
    } finally {
      setBusy(null);
    }
  }

  async function confirmAction() {
    if (!confirm) return;
    const { kind, row } = confirm;
    setConfirm(null);
    if (kind === "delete") {
      await runRow(row, () => deleteSecret(row.id), `Deleted ${row.label}.`, "Could not delete it.");
    } else {
      await runRow(row, () => revokeSecret(row.id), `Retired ${row.label}.`, "Could not retire it.");
    }
  }

  const q = filter.trim().toLowerCase();
  const matches = (s: SecretRow) =>
    !q || [s.label, s.username, s.url].some((v) => (v || "").toLowerCase().includes(q));
  const passwords = (secrets ?? []).filter((s) => s.kind === "password" && matches(s));
  const totps = (secrets ?? []).filter((s) => s.kind === "totp" && matches(s));
  const cards = (secrets ?? []).filter((s) => s.kind === "payment_card" && matches(s));
  const addDisabled = sealed || adminNeeded || secrets === null;

  const pwValid = Boolean(pwLabel.trim() && pwSecret);
  const totpValid = Boolean(totpLabel.trim() && totpSeed.trim());
  const cardErrors = {
    pan: cardNumberError(cardPan),
    month: monthError(cardMonth),
    year: yearError(cardYear),
  };
  const cardValid =
    Boolean(cardLabel.trim() && cardPan.trim() && cardMonth.trim() && cardYear.trim()) &&
    !cardErrors.pan &&
    !cardErrors.month &&
    !cardErrors.year;
  const rotateErrors =
    rotateTarget?.kind === "payment_card"
      ? { pan: cardNumberError(rotateValue), month: monthError(rotateMonth), year: yearError(rotateYear) }
      : { pan: "", month: "", year: "" };
  const rotateValid =
    Boolean(rotateValue.trim()) && !rotateErrors.pan && !rotateErrors.month && !rotateErrors.year;

  const groupProps = {
    revealed,
    busy,
    sealed,
    rowNotice,
    onReveal: (row: SecretRow) => void toggleReveal(row),
    onCopy: (row: SecretRow) => void copyValue(row),
    onRotate: openRotate,
    onRetire: (row: SecretRow) => setConfirm({ kind: "retire", row }),
    onDelete: (row: SecretRow) => setConfirm({ kind: "delete", row }),
  };

  return (
    <section className="mt-10 space-y-4" aria-labelledby="vault-secrets-title">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div className="min-w-0">
          <h2 id="vault-secrets-title" className="text-base font-semibold text-foreground">
            Passwords and cards
          </h2>
          <p className="mt-0.5 text-sm text-muted-foreground">
            Website passwords, sign-in codes and payment cards, kept in the same encrypted vault.
            Values stay hidden until you click Show.
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          <Button
            variant="outline"
            size="sm"
            disabled={addDisabled}
            onClick={() => {
              resetCreateForms();
              setCreateMode("password");
            }}
          >
            Add password
          </Button>
          <Button
            variant="outline"
            size="sm"
            disabled={addDisabled}
            onClick={() => {
              resetCreateForms();
              setCreateMode("totp");
            }}
          >
            Add sign-in code
          </Button>
          <Button
            variant="outline"
            size="sm"
            disabled={addDisabled}
            onClick={() => {
              resetCreateForms();
              setCreateMode("card");
            }}
          >
            Add card
          </Button>
        </div>
      </div>

      {sealState === true ? (
        <p className="text-xs text-muted-foreground">
          Unlock the vault above to add or show passwords and cards.
        </p>
      ) : null}

      {(secrets?.length ?? 0) > 8 ? (
        <Input
          aria-label="Filter passwords, sign-in codes and cards"
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
          placeholder="Filter by name, username or website"
          autoComplete="off"
        />
      ) : null}

      {notice ? (
        <p role="status" className={`text-sm ${TONE_CLASS[notice.tone]}`}>
          {notice.text}
        </p>
      ) : null}

      {adminNeeded && adminNoticeAbove ? (
        <p role="status" className="text-sm text-muted-foreground">
          Passwords and cards need your admin token too. The note at the top of this page says
          how to add it.
        </p>
      ) : adminNeeded ? (
        <AdminTokenNotice
          title="Passwords and cards need your admin token"
          body="Paste the token once at the top of the Providers page in this browser tab, then come back and reload this page."
        />
      ) : loadError ? (
        <div
          data-glass
          className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-destructive/40 bg-destructive/10 p-4"
        >
          <p className="min-w-0 flex-1 text-sm text-destructive">{loadError}</p>
          <Button variant="outline" size="sm" onClick={() => setReloadTick((n) => n + 1)}>
            Try again
          </Button>
        </div>
      ) : secrets === null ? (
        <div
          data-glass
          aria-busy
          className="space-y-3 rounded-2xl border border-border bg-card p-4"
        >
          <p className="text-sm text-muted-foreground">Loading passwords and cards…</p>
          <div className="h-3 w-2/3 animate-pulse rounded bg-muted" />
          <div className="h-3 w-1/2 animate-pulse rounded bg-muted" />
        </div>
      ) : (
        <>
          <SecretGroup
            title="Passwords"
            empty="No passwords yet. Click Add password to save one."
            rows={passwords}
            {...groupProps}
          />
          {totps.length > 0 ? (
            <SecretGroup title="Sign-in codes" empty="" rows={totps} {...groupProps} />
          ) : null}
          <SecretGroup
            title="Payment cards"
            empty="No cards yet. Click Add card to save one."
            rows={cards}
            {...groupProps}
          />
        </>
      )}

      <Modal isOpen={createMode === "password"} onClose={closeCreate} maxWidth="28rem" minWidth="min(20rem, 92vw)">
        <form
          className="space-y-4 p-1"
          onSubmit={(e) => {
            e.preventDefault();
            if (pwValid && busy !== "create-pw") void submitPassword();
          }}
        >
          <div>
            <h3 className="text-base font-semibold text-foreground">Add a password</h3>
            <p className="mt-1 text-xs text-muted-foreground">Fields marked * are required.</p>
          </div>
          <Field id="pw-label" label="Name" value={pwLabel} onChange={setPwLabel} required placeholder="For example: Bank login" />
          <Field id="pw-user" label="Username or email" value={pwUser} onChange={setPwUser} />
          <Field id="pw-url" label="Website" value={pwUrl} onChange={setPwUrl} inputMode="url" placeholder="https://example.com" />
          <Field id="pw-secret" label="Password" value={pwSecret} onChange={setPwSecret} type="password" required />
          {formError ? <p role="alert" className="text-sm text-destructive">{formError}</p> : null}
          <div className="flex justify-end gap-2">
            <Button type="button" variant="ghost" onClick={closeCreate}>
              Cancel
            </Button>
            <Button type="submit" disabled={busy === "create-pw" || !pwValid}>
              {busy === "create-pw" ? "Saving…" : "Save password"}
            </Button>
          </div>
        </form>
      </Modal>

      <Modal isOpen={createMode === "totp"} onClose={closeCreate} maxWidth="28rem" minWidth="min(20rem, 92vw)">
        <form
          className="space-y-4 p-1"
          onSubmit={(e) => {
            e.preventDefault();
            if (totpValid && busy !== "create-totp") void submitTotp();
          }}
        >
          <div>
            <h3 className="text-base font-semibold text-foreground">Add a sign-in code</h3>
            <p className="mt-1 text-xs text-muted-foreground">
              Paste the setup key from the site&apos;s two-step sign-in page, or its otpauth:// link.
              OpenVault shows the current six digits when you click Show and never shows the setup
              key again. Fields marked * are required.
            </p>
          </div>
          <Field id="totp-label" label="Name" value={totpLabel} onChange={setTotpLabel} required placeholder="For example: GitHub" />
          <Field id="totp-user" label="Username or email" value={totpUser} onChange={setTotpUser} />
          <Field id="totp-url" label="Website" value={totpUrl} onChange={setTotpUrl} inputMode="url" placeholder="https://example.com" />
          <Field id="totp-seed" label="Setup key" value={totpSeed} onChange={setTotpSeed} type="password" required />
          {formError ? <p role="alert" className="text-sm text-destructive">{formError}</p> : null}
          <div className="flex justify-end gap-2">
            <Button type="button" variant="ghost" onClick={closeCreate}>
              Cancel
            </Button>
            <Button type="submit" disabled={busy === "create-totp" || !totpValid}>
              {busy === "create-totp" ? "Saving…" : "Save sign-in code"}
            </Button>
          </div>
        </form>
      </Modal>

      <Modal isOpen={createMode === "card"} onClose={closeCreate} maxWidth="28rem" minWidth="min(20rem, 92vw)">
        <form
          className="space-y-4 p-1"
          onSubmit={(e) => {
            e.preventDefault();
            if (cardValid && busy !== "create-card") void submitCard();
          }}
        >
          <div>
            <h3 className="text-base font-semibold text-foreground">Add a payment card</h3>
            <p className="mt-1 text-xs text-muted-foreground">
              Do not enter the security code (CVV). OpenVault never stores it. Fields marked * are
              required.
            </p>
          </div>
          <Field id="card-label" label="Name" value={cardLabel} onChange={setCardLabel} required placeholder="For example: Personal Visa" />
          <Field
            id="card-pan"
            label="Card number"
            value={cardPan}
            onChange={setCardPan}
            required
            inputMode="numeric"
            maxLength={23}
            error={cardErrors.pan}
          />
          <Field id="card-holder" label="Name on card" value={cardHolder} onChange={setCardHolder} />
          <div className="grid grid-cols-2 gap-3">
            <Field
              id="card-month"
              label="Expiry month"
              value={cardMonth}
              onChange={setCardMonth}
              placeholder="MM"
              inputMode="numeric"
              maxLength={2}
              required
              error={cardErrors.month}
            />
            <Field
              id="card-year"
              label="Expiry year"
              value={cardYear}
              onChange={setCardYear}
              placeholder="YYYY"
              inputMode="numeric"
              maxLength={4}
              required
              error={cardErrors.year}
            />
          </div>
          {formError ? <p role="alert" className="text-sm text-destructive">{formError}</p> : null}
          <div className="flex justify-end gap-2">
            <Button type="button" variant="ghost" onClick={closeCreate}>
              Cancel
            </Button>
            <Button type="submit" disabled={busy === "create-card" || !cardValid}>
              {busy === "create-card" ? "Saving…" : "Save card"}
            </Button>
          </div>
        </form>
      </Modal>

      <Modal
        isOpen={rotateTarget != null}
        onClose={() => setRotateTarget(null)}
        maxWidth="28rem"
        minWidth="min(20rem, 92vw)"
      >
        {rotateTarget ? (
          <form
            className="space-y-4 p-1"
            onSubmit={(e) => {
              e.preventDefault();
              if (rotateValid && busy !== `rotate-${rotateTarget.id}`) void submitRotate();
            }}
          >
            <div>
              <h3 className="text-base font-semibold text-foreground">Replace {rotateTarget.label}</h3>
              <p className="mt-1 text-xs text-muted-foreground">
                Saves the new value and keeps the old one in the list as replaced.
              </p>
            </div>
            {rotateTarget.kind === "password" ? (
              <Field
                id="rotate-password"
                label="New password"
                value={rotateValue}
                onChange={setRotateValue}
                type="password"
                required
              />
            ) : (
              <>
                <Field
                  id="rotate-pan"
                  label="New card number"
                  value={rotateValue}
                  onChange={setRotateValue}
                  inputMode="numeric"
                  maxLength={23}
                  required
                  error={rotateErrors.pan}
                />
                <div className="grid grid-cols-2 gap-3">
                  <Field
                    id="rotate-month"
                    label="Expiry month"
                    value={rotateMonth}
                    onChange={setRotateMonth}
                    placeholder="MM"
                    inputMode="numeric"
                    maxLength={2}
                    error={rotateErrors.month}
                  />
                  <Field
                    id="rotate-year"
                    label="Expiry year"
                    value={rotateYear}
                    onChange={setRotateYear}
                    placeholder="YYYY"
                    inputMode="numeric"
                    maxLength={4}
                    error={rotateErrors.year}
                  />
                </div>
              </>
            )}
            {formError ? <p role="alert" className="text-sm text-destructive">{formError}</p> : null}
            <div className="flex justify-end gap-2">
              <Button type="button" variant="ghost" onClick={() => setRotateTarget(null)}>
                Cancel
              </Button>
              <Button type="submit" disabled={busy === `rotate-${rotateTarget.id}` || !rotateValid}>
                {busy === `rotate-${rotateTarget.id}` ? "Replacing…" : "Replace"}
              </Button>
            </div>
          </form>
        ) : null}
      </Modal>

      <Modal isOpen={confirm != null} onClose={() => setConfirm(null)} maxWidth="26rem" minWidth="min(20rem, 92vw)">
        {confirm ? (
          <div className="space-y-4 p-1">
            <h3 className="text-base font-semibold text-foreground">
              {confirm.kind === "delete" ? `Delete ${confirm.row.label}?` : `Retire ${confirm.row.label}?`}
            </h3>
            <p className="text-sm text-muted-foreground">
              {confirm.kind === "delete"
                ? "This removes it from the vault for good. You cannot undo this."
                : "It stays in the list as a record, marked as no longer in use. You cannot undo this."}
            </p>
            <div className="flex justify-end gap-2">
              <Button variant="ghost" onClick={() => setConfirm(null)}>
                Cancel
              </Button>
              <Button
                variant={confirm.kind === "delete" ? "destructive" : "default"}
                onClick={() => void confirmAction()}
              >
                {confirm.kind === "delete" ? "Delete" : "Retire"}
              </Button>
            </div>
          </div>
        ) : null}
      </Modal>
    </section>
  );
}

function Field({
  id,
  label,
  value,
  onChange,
  type = "text",
  placeholder,
  required,
  inputMode,
  maxLength,
  error,
}: {
  id: string;
  label: string;
  value: string;
  onChange: (v: string) => void;
  type?: string;
  placeholder?: string;
  required?: boolean;
  inputMode?: "text" | "numeric" | "url" | "email";
  maxLength?: number;
  error?: string;
}) {
  const fieldId = `secret-${id}`;
  return (
    <div className="space-y-1.5">
      <Label htmlFor={fieldId}>
        {label}
        {required ? <span aria-hidden className="text-muted-foreground"> *</span> : null}
      </Label>
      <Input
        id={fieldId}
        type={type}
        value={value}
        placeholder={placeholder}
        inputMode={inputMode}
        maxLength={maxLength}
        required={required}
        aria-invalid={error ? true : undefined}
        aria-describedby={error ? `${fieldId}-error` : undefined}
        onChange={(e) => onChange(e.target.value)}
        autoComplete="off"
      />
      {error ? (
        <p id={`${fieldId}-error`} className="text-xs text-destructive">
          {error}
        </p>
      ) : null}
    </div>
  );
}

function SecretGroup({
  title,
  empty,
  rows,
  revealed,
  busy,
  sealed,
  rowNotice,
  onReveal,
  onCopy,
  onRotate,
  onRetire,
  onDelete,
}: {
  title: string;
  empty: string;
  rows: SecretRow[];
  revealed: Record<string, string>;
  busy: string | null;
  sealed: boolean;
  rowNotice: Record<string, Notice>;
  onReveal: (row: SecretRow) => void;
  onCopy: (row: SecretRow) => void;
  onRotate: (row: SecretRow) => void;
  onRetire: (row: SecretRow) => void;
  onDelete: (row: SecretRow) => void;
}) {
  return (
    <div data-glass className="rounded-2xl border border-border bg-card">
      <div className="flex items-center gap-2 px-4 py-3">
        <span className="text-sm font-semibold text-foreground">{title}</span>
        <span className="ml-auto rounded-full border border-border px-2 py-0.5 text-xs text-muted-foreground">
          {rows.length}
        </span>
      </div>
      {rows.length === 0 ? (
        <p className="border-t border-border px-4 py-5 text-sm text-muted-foreground">{empty}</p>
      ) : (
        <ul>
          {rows.map((row) => {
            const active = row.lifecycle === "active";
            const shown = revealed[row.id];
            const note = rowNotice[row.id];
            const isTotp = row.kind === "totp";
            const menu: MenuAction[] = [
              // A sign-in code has no Replace: save a new one instead.
              ...(isTotp
                ? []
                : [
                    {
                      id: "replace",
                      label: "Replace…",
                      disabled: sealed || !active || busy === row.id,
                      onClick: () => onRotate(row),
                    },
                  ]),
              {
                id: "retire",
                label: "Retire…",
                disabled: sealed || !active || busy === row.id,
                onClick: () => onRetire(row),
              },
              {
                id: "delete",
                label: "Delete…",
                variant: "danger",
                disabled: sealed || busy === row.id,
                onClick: () => onDelete(row),
              },
            ];
            return (
              <li
                key={row.id}
                className="flex flex-wrap items-start gap-x-3 gap-y-2 border-t border-border px-4 py-3"
              >
                <div className="min-w-0 flex-1">
                  <p className="flex flex-wrap items-center gap-2 text-sm font-medium text-foreground">
                    <span className="break-words">{row.label}</span>
                    {!active ? (
                      <span className="rounded-full border border-border px-2 py-0.5 text-[11px] font-normal text-muted-foreground">
                        {LIFECYCLE_WORDS[row.lifecycle as Exclude<SecretLifecycle, "active">] ?? "Not in use"}
                      </span>
                    ) : null}
                  </p>
                  <p className="mt-0.5 break-words text-xs text-muted-foreground">
                    {row.kind !== "payment_card" ? (
                      <>
                        {row.username || "No username"}
                        {row.url ? ` · ${row.url}` : ""}
                      </>
                    ) : (
                      <>
                        {row.brand && row.brand !== "unknown"
                          ? row.brand.charAt(0).toUpperCase() + row.brand.slice(1)
                          : "Card"}
                        {row.last4 ? ` ending ${row.last4}` : ""}
                        {row.exp_month != null && row.exp_year != null
                          ? ` · Expires ${String(row.exp_month).padStart(2, "0")}/${row.exp_year}`
                          : ""}
                        {row.cardholder ? ` · ${row.cardholder}` : ""}
                      </>
                    )}
                  </p>
                  {shown ? (
                    <div className="mt-2 rounded-lg border border-border bg-background px-2.5 py-1.5">
                      <p className="break-all font-mono text-xs text-foreground">{shown}</p>
                      <div className="mt-1 flex flex-wrap items-center gap-2 text-[11px] text-muted-foreground">
                        <button
                          type="button"
                          className="font-medium text-foreground underline-offset-2 hover:underline"
                          onClick={() => onCopy(row)}
                        >
                          Copy
                        </button>
                        <span>{isTotp ? "Current code. " : ""}Hidden again in 15 seconds.</span>
                      </div>
                    </div>
                  ) : (
                    <p className="mt-0.5 font-mono text-xs text-muted-foreground">{row.masked || "••••••••"}</p>
                  )}
                  {note ? (
                    <p role="status" className={`mt-1.5 text-xs ${TONE_CLASS[note.tone]}`}>
                      {note.text}
                    </p>
                  ) : null}
                </div>
                <div className="flex items-center gap-1">
                  <Button
                    variant="ghost"
                    size="sm"
                    disabled={sealed || busy === `reveal-${row.id}`}
                    onClick={() => onReveal(row)}
                  >
                    {busy === `reveal-${row.id}` ? "Showing…" : shown ? "Hide" : "Show"}
                  </Button>
                  <DropdownMenu
                    actions={menu}
                    trigger={
                      <span className="inline-flex h-8 items-center rounded-lg px-3 text-xs font-medium text-foreground/60 hover:bg-accent hover:text-accent-foreground">
                        More
                        <span className="sr-only"> actions for {row.label}</span>
                      </span>
                    }
                  />
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
