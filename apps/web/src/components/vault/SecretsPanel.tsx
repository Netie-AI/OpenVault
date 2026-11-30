"use client";

/**
 * Passwords and payment cards over `/api/secrets*`.
 *
 * Masks in the list; reveal only on click (cleared after a short window).
 * No CVV field — backend refuses CVV with 400 and that refusal must stay visible.
 * Sealed vault: parent shows VaultSealBar; this panel only disables mutate.
 *
 * Layout: one card. Title on the left, Add card and Add password on the right.
 * Each row puts the name on the left and the masked value plus a "..." menu on
 * the right.
 */

import { useCallback, useEffect, useRef, useState, type HTMLAttributes, type ReactNode } from "react";
import {
  Ban,
  CircleAlert,
  Copy,
  CreditCard,
  Eye,
  EyeOff,
  FileText,
  Globe,
  KeyRound,
  Loader2,
  MoreHorizontal,
  Plus,
  RotateCw,
  ShieldAlert,
  Trash2,
} from "lucide-react";
import { Button, buttonVariants } from "@/components/ui/button";
import DropdownMenu, { type MenuAction } from "@/components/ui/DropdownMenu";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Modal } from "@/components/ui/Modal";
import { EmptyState, Notice, Panel, StatusBadge, type Tone } from "@/components/ui/Panel";
import { isApiError } from "@/lib/api/client";
import {
  createCard,
  createPassword,
  deleteSecret,
  listSecrets,
  revealSecretValue,
  revokeSecret,
  rotateSecret,
  type SecretRow,
} from "@/lib/api/secrets";
import { cn } from "@/lib/utils";
import { DialogAdminAccess } from "./DialogAdminAccess";
import {
  ADMIN_RETRY,
  REVEAL_TTL_MS,
  deniedAdmin,
  explainVaultError,
  wasAborted,
} from "./vaultMessages";

type CreateMode = "password" | "card" | null;
type LoadState = "loading" | "ready" | "denied" | "error";
type Note = { tone: Tone; text: string } | null;

const ADMIN_ELSEWHERE =
  "Needs admin access. Add the admin token on the Vault page, then try again.";

const LIFECYCLE_LABEL: Record<string, string> = {
  revoked: "Revoked",
  rotated: "Replaced",
  compromised: "Compromised",
};

const KIND_LABEL: Record<string, string> = {
  recovery_codes: "Recovery codes",
  identity: "Identity document",
};

function hostOf(url: string): string {
  if (!url) return "";
  try {
    return new URL(url).host || url;
  } catch {
    return url;
  }
}

function brandLabel(brand: string): string {
  if (!brand) return "Card";
  if (brand.toLowerCase() === "amex") return "American Express";
  return brand.charAt(0).toUpperCase() + brand.slice(1);
}

function metaLine(row: SecretRow): string {
  if (row.kind === "password") {
    return [row.username || "No username", hostOf(row.url)].filter(Boolean).join(" · ");
  }
  if (row.kind === "payment_card") {
    const expiry =
      row.exp_month != null && row.exp_year != null
        ? `Expires ${String(row.exp_month).padStart(2, "0")}/${row.exp_year}`
        : "";
    return [brandLabel(row.brand), expiry, row.cardholder].filter(Boolean).join(" · ");
  }
  return KIND_LABEL[row.kind] ?? row.kind;
}

export function SecretsPanel({
  sealed,
  onNeedsAdmin,
  reloadKey = 0,
  onAdminSaved,
}: {
  sealed: boolean;
  /** Called on a 401 with the action to re-run once admin access is set. */
  onNeedsAdmin?: (retry?: () => void) => void;
  /** Bump to reload the list (admin access added, or an import stored passwords). */
  reloadKey?: number;
  /** Called after admin access is added from inside one of this panel's dialogs. */
  onAdminSaved?: () => void;
}) {
  const [secrets, setSecrets] = useState<SecretRow[]>([]);
  const [loadState, setLoadState] = useState<LoadState>("loading");
  const [loadError, setLoadError] = useState("");
  const [notice, setNotice] = useState<Note>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [revealed, setRevealed] = useState<Record<string, string>>({});
  const [createMode, setCreateMode] = useState<CreateMode>(null);
  const [rotateTarget, setRotateTarget] = useState<SecretRow | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<SecretRow | null>(null);
  const [formError, setFormError] = useState("");
  const [dialogNeedsAdmin, setDialogNeedsAdmin] = useState(false);

  // Password form
  const [pwLabel, setPwLabel] = useState("");
  const [pwUser, setPwUser] = useState("");
  const [pwUrl, setPwUrl] = useState("");
  const [pwSecret, setPwSecret] = useState("");

  // Card form — no CVV
  const [cardLabel, setCardLabel] = useState("");
  const [cardPan, setCardPan] = useState("");
  const [cardHolder, setCardHolder] = useState("");
  const [cardMonth, setCardMonth] = useState("");
  const [cardYear, setCardYear] = useState("");

  // Rotate form
  const [rotateValue, setRotateValue] = useState("");
  const [rotateMonth, setRotateMonth] = useState("");
  const [rotateYear, setRotateYear] = useState("");

  const onNeedsAdminRef = useRef(onNeedsAdmin);
  onNeedsAdminRef.current = onNeedsAdmin;

  const load = useCallback(async (signal?: AbortSignal) => {
    try {
      const rows = await listSecrets({ signal });
      if (signal?.aborted) return;
      setSecrets(rows);
      setLoadState("ready");
      setLoadError("");
    } catch (err) {
      if (wasAborted(err, signal)) return;
      if (deniedAdmin(err)) {
        setLoadState("denied");
        onNeedsAdminRef.current?.();
        return;
      }
      setLoadState("error");
      setLoadError(explainVaultError(err, "Could not load passwords and cards."));
    }
  }, []);

  useEffect(() => {
    const ac = new AbortController();
    void load(ac.signal);
    return () => ac.abort();
  }, [load, sealed, reloadKey]);

  // Clear revealed plaintext on a timer so it does not linger in React state.
  useEffect(() => {
    const ids = Object.keys(revealed);
    if (ids.length === 0) return;
    const timers = ids.map((id) =>
      window.setTimeout(() => {
        setRevealed((r) => {
          if (!(id in r)) return r;
          const next = { ...r };
          delete next[id];
          return next;
        });
      }, REVEAL_TTL_MS),
    );
    return () => {
      for (const t of timers) window.clearTimeout(t);
    };
  }, [revealed]);

  /** A 401 outside a dialog: say so, and hand the page a retry. */
  function askAdmin(retry: () => void) {
    setNotice({ tone: "warn", text: onNeedsAdmin ? ADMIN_RETRY : ADMIN_ELSEWHERE });
    onNeedsAdmin?.(retry);
  }

  function fail(err: unknown, fallback: string) {
    setNotice({ tone: "error", text: explainVaultError(err, fallback) });
    if (isApiError(err) && err.status === 404) void load();
  }

  async function run(id: string, action: () => Promise<unknown>, done: string, retry: () => void) {
    setBusy(id);
    setNotice(null);
    try {
      await action();
      await load();
      setNotice({ tone: "ok", text: done });
    } catch (err) {
      if (deniedAdmin(err)) askAdmin(retry);
      else fail(err, "That did not work. Try again.");
    } finally {
      setBusy(null);
    }
  }

  async function toggleReveal(row: SecretRow) {
    if (revealed[row.id]) {
      setRevealed((r) => {
        const next = { ...r };
        delete next[row.id];
        return next;
      });
      return;
    }
    setBusy(`reveal-${row.id}`);
    setNotice(null);
    try {
      const { secret } = await revealSecretValue(row.id);
      setRevealed((r) => ({ ...r, [row.id]: secret }));
    } catch (err) {
      if (deniedAdmin(err)) askAdmin(() => void toggleReveal(row));
      else fail(err, "Could not reveal that item.");
    } finally {
      setBusy(null);
    }
  }

  async function copyValue(row: SecretRow) {
    setBusy(`copy-${row.id}`);
    setNotice(null);
    try {
      const value = revealed[row.id] ?? (await revealSecretValue(row.id)).secret;
      await navigator.clipboard.writeText(value);
      setNotice({ tone: "ok", text: `Copied ${row.label}. Clear your clipboard when you are done.` });
    } catch (err) {
      if (deniedAdmin(err)) askAdmin(() => void copyValue(row));
      else if (isApiError(err)) fail(err, "Could not copy that item.");
      else setNotice({ tone: "error", text: "Could not copy. Reveal it and copy it by hand." });
    } finally {
      setBusy(null);
    }
  }

  function resetCreateForms() {
    setPwLabel("");
    setPwUser("");
    setPwUrl("");
    setPwSecret("");
    setCardLabel("");
    setCardPan("");
    setCardHolder("");
    setCardMonth("");
    setCardYear("");
  }

  function openCreate(mode: Exclude<CreateMode, null>) {
    resetCreateForms();
    setFormError("");
    setDialogNeedsAdmin(false);
    setCreateMode(mode);
  }

  function closeCreate() {
    setCreateMode(null);
    setFormError("");
    setDialogNeedsAdmin(false);
    resetCreateForms();
  }

  function openRotate(row: SecretRow) {
    setRotateValue("");
    setRotateMonth(row.kind === "payment_card" && row.exp_month != null ? String(row.exp_month) : "");
    setRotateYear(row.kind === "payment_card" && row.exp_year != null ? String(row.exp_year) : "");
    setFormError("");
    setDialogNeedsAdmin(false);
    setRotateTarget(row);
  }

  function closeRotate() {
    setRotateTarget(null);
    setFormError("");
    setDialogNeedsAdmin(false);
  }

  /** A 401 inside a dialog: keep the typed values and show the token field there. */
  function dialogFail(err: unknown, fallback: string) {
    if (deniedAdmin(err)) {
      setFormError("");
      setDialogNeedsAdmin(true);
      return;
    }
    setFormError(explainVaultError(err, fallback));
    // The 404 message says the list was refreshed; make that true.
    if (isApiError(err) && err.status === 404) void load();
  }

  async function submitPassword() {
    setBusy("create-pw");
    setFormError("");
    const label = pwLabel.trim();
    try {
      await createPassword({
        label,
        password: pwSecret,
        username: pwUser.trim() || undefined,
        url: pwUrl.trim() || undefined,
      });
      closeCreate();
      await load();
      setNotice({ tone: "ok", text: `Saved password for ${label}.` });
    } catch (err) {
      dialogFail(err, "Could not save the password.");
    } finally {
      setBusy(null);
    }
  }

  /** Expiry fields as numbers; a two-digit year means 20xx. */
  function parseExpiry(monthText: string, yearText: string): { month: number; year: number } | null {
    const month = Number(monthText.trim());
    let year = Number(yearText.trim());
    if (!Number.isInteger(month) || month < 1 || month > 12) {
      setFormError("Expiry month must be a number from 1 to 12.");
      return null;
    }
    if (Number.isInteger(year) && year >= 0 && year < 100) year += 2000;
    if (!Number.isInteger(year) || year < 2000 || year > 2100) {
      setFormError("Expiry year must be a year like 2029.");
      return null;
    }
    return { month, year };
  }

  async function submitCard() {
    setFormError("");
    const expiry = parseExpiry(cardMonth, cardYear);
    if (!expiry) return;
    const label = cardLabel.trim();
    setBusy("create-card");
    try {
      await createCard({
        label,
        pan: cardPan.replace(/[\s-]/g, ""),
        exp_month: expiry.month,
        exp_year: expiry.year,
        cardholder: cardHolder.trim() || undefined,
      });
      closeCreate();
      await load();
      setNotice({ tone: "ok", text: `Saved card ${label}.` });
    } catch (err) {
      dialogFail(err, "Could not save the card.");
    } finally {
      setBusy(null);
    }
  }

  async function submitRotate() {
    if (!rotateTarget) return;
    const row = rotateTarget;
    setFormError("");
    let expiry: { month: number; year: number } | null = null;
    if (row.kind === "payment_card" && (rotateMonth.trim() || rotateYear.trim())) {
      expiry = parseExpiry(rotateMonth, rotateYear);
      if (!expiry) return;
    }
    setBusy(`rotate-${row.id}`);
    try {
      if (row.kind === "password") {
        await rotateSecret(row.id, { new_password: rotateValue });
      } else {
        await rotateSecret(row.id, {
          new_pan: rotateValue.replace(/[\s-]/g, ""),
          exp_month: expiry?.month,
          exp_year: expiry?.year,
        });
      }
      closeRotate();
      setRotateValue("");
      setRotateMonth("");
      setRotateYear("");
      await load();
      setNotice({ tone: "ok", text: `Rotated ${row.label}. The old entry is kept as replaced.` });
    } catch (err) {
      dialogFail(err, "Could not rotate that item.");
    } finally {
      setBusy(null);
    }
  }

  function onDialogAdminSaved() {
    setDialogNeedsAdmin(false);
    onAdminSaved?.();
    if (rotateTarget) void submitRotate();
    else if (createMode === "password") void submitPassword();
    else if (createMode === "card") void submitCard();
  }

  async function deleteNow(row: SecretRow) {
    setRevealed((r) => {
      if (!(row.id in r)) return r;
      const next = { ...r };
      delete next[row.id];
      return next;
    });
    await run(row.id, () => deleteSecret(row.id), `Deleted ${row.label}.`, () => void deleteNow(row));
  }

  function confirmDelete() {
    const row = deleteTarget;
    if (!row) return;
    setDeleteTarget(null);
    void deleteNow(row);
  }

  function revoke(row: SecretRow) {
    void run(row.id, () => revokeSecret(row.id), `Revoked ${row.label}.`, () => revoke(row));
  }

  const passwords = secrets.filter((s) => s.kind === "password");
  const cards = secrets.filter((s) => s.kind === "payment_card");
  const others = secrets.filter((s) => s.kind !== "password" && s.kind !== "payment_card");
  const blocked = sealed || loadState === "denied";

  function rowHandlers(row: SecretRow) {
    return {
      onReveal: () => void toggleReveal(row),
      onCopy: () => void copyValue(row),
      onRotate: () => openRotate(row),
      onRevoke: () => revoke(row),
      onDelete: () => setDeleteTarget(row),
    };
  }

  let body: ReactNode;
  if (loadState === "loading") {
    body = (
      <div className="space-y-3 px-6 py-5" aria-busy="true" aria-label="Loading passwords and cards">
        {[0, 1].map((i) => (
          <div key={i} className="flex items-center gap-3">
            <span className="size-8 animate-pulse rounded-lg bg-muted" />
            <div className="flex-1 space-y-1.5">
              <span className="block h-3 w-40 animate-pulse rounded bg-muted" />
              <span className="block h-2.5 w-24 animate-pulse rounded bg-muted" />
            </div>
          </div>
        ))}
      </div>
    );
  } else if (loadState === "denied") {
    body = (
      <div className="px-6 py-5">
        <EmptyState
          icon={<ShieldAlert />}
          title="Admin access needed"
          description={
            onNeedsAdmin
              ? "Site passwords and cards need the admin token in this tab. It stays in this tab only."
              : "Site passwords and cards need the admin token in this tab. Add it on the Vault page, then reload."
          }
          action={
            onNeedsAdmin ? (
              <Button size="sm" onClick={() => onNeedsAdmin(() => void load())}>
                Add admin token
              </Button>
            ) : null
          }
        />
      </div>
    );
  } else if (loadState === "error") {
    body = (
      <div className="px-6 py-5">
        <EmptyState
          icon={<CircleAlert />}
          title="Could not load passwords and cards"
          description={loadError}
          action={
            <Button size="sm" variant="outline" onClick={() => void load()}>
              Try again
            </Button>
          }
        />
      </div>
    );
  } else if (secrets.length === 0) {
    body = (
      <div className="px-6 py-5">
        <EmptyState
          icon={<KeyRound />}
          title="No site passwords or cards yet"
          description="Save a site login or a payment card here. Cards never store the CVV."
          action={
            <Button size="sm" disabled={blocked} onClick={() => openCreate("password")}>
              <Plus />
              Add password
            </Button>
          }
        />
      </div>
    );
  } else {
    body = (
      <>
        <SecretGroup title="Passwords" empty="No passwords yet." count={passwords.length}>
          {passwords.map((row) => (
            <SecretItem
              key={row.id}
              row={row}
              icon={<Globe />}
              revealedValue={revealed[row.id]}
              busy={busy}
              sealed={sealed}
              {...rowHandlers(row)}
            />
          ))}
        </SecretGroup>
        <SecretGroup title="Payment cards" empty="No cards yet." count={cards.length}>
          {cards.map((row) => (
            <SecretItem
              key={row.id}
              row={row}
              icon={<CreditCard />}
              revealedValue={revealed[row.id]}
              busy={busy}
              sealed={sealed}
              {...rowHandlers(row)}
            />
          ))}
        </SecretGroup>
        {others.length > 0 ? (
          <SecretGroup title="Other items" empty="" count={others.length}>
            {others.map((row) => (
              <SecretItem
                key={row.id}
                row={row}
                icon={<FileText />}
                revealedValue={undefined}
                busy={busy}
                sealed={sealed}
                {...rowHandlers(row)}
              />
            ))}
          </SecretGroup>
        ) : null}
      </>
    );
  }

  const adminBar = dialogNeedsAdmin ? (
    <DialogAdminAccess onSaved={onDialogAdminSaved} onDismiss={() => setDialogNeedsAdmin(false)} />
  ) : null;

  return (
    <>
      <Panel
        className="mt-6"
        flush
        title="Site passwords & cards"
        description="Same custody as keys. The list shows masks; reveal only on purpose."
        actions={
          <>
            <Button variant="outline" disabled={blocked} onClick={() => openCreate("card")}>
              <CreditCard />
              Add card
            </Button>
            <Button disabled={blocked} onClick={() => openCreate("password")}>
              <Plus />
              Add password
            </Button>
          </>
        }
      >
        {notice ? (
          <div className="px-6 py-3">
            <Notice tone={notice.tone}>{notice.text}</Notice>
          </div>
        ) : null}
        {body}
      </Panel>

      <Modal
        isOpen={createMode === "password"}
        onClose={closeCreate}
        maxWidth="30rem"
        minWidth="min(20rem, 92vw)"
      >
        <DialogShell
          title="Add a site password"
          description="Stored encrypted in this vault. The list only ever shows a mask."
          footer={
            <>
              <Button variant="ghost" onClick={closeCreate}>
                Cancel
              </Button>
              <Button
                disabled={busy === "create-pw" || !pwLabel.trim() || !pwSecret}
                onClick={() => void submitPassword()}
              >
                {busy === "create-pw" ? "Saving…" : "Save password"}
              </Button>
            </>
          }
        >
          {adminBar}
          <Field
            id="field-label"
            label="Name"
            value={pwLabel}
            onChange={setPwLabel}
            placeholder="GitHub"
            required
          />
          <Field id="field-username" label="Username" value={pwUser} onChange={setPwUser} />
          <Field
            id="field-url"
            label="Website"
            value={pwUrl}
            onChange={setPwUrl}
            placeholder="https://github.com"
            inputMode="url"
          />
          <Field
            id="field-password"
            label="Password"
            value={pwSecret}
            onChange={setPwSecret}
            type="password"
            required
          />
          {formError ? <Notice tone="error">{formError}</Notice> : null}
        </DialogShell>
      </Modal>

      <Modal
        isOpen={createMode === "card"}
        onClose={closeCreate}
        maxWidth="30rem"
        minWidth="min(20rem, 92vw)"
      >
        <DialogShell
          title="Add a payment card"
          description="CVV is never stored — do not enter it here."
          footer={
            <>
              <Button variant="ghost" onClick={closeCreate}>
                Cancel
              </Button>
              <Button
                disabled={
                  busy === "create-card" ||
                  !cardLabel.trim() ||
                  !cardPan.trim() ||
                  !cardMonth.trim() ||
                  !cardYear.trim()
                }
                onClick={() => void submitCard()}
              >
                {busy === "create-card" ? "Saving…" : "Save card"}
              </Button>
            </>
          }
        >
          {adminBar}
          <Field
            id="field-label"
            label="Name"
            value={cardLabel}
            onChange={setCardLabel}
            placeholder="Personal Visa"
            required
          />
          <Field
            id="field-card-number"
            label="Card number"
            value={cardPan}
            onChange={setCardPan}
            inputMode="numeric"
            required
          />
          <Field id="field-cardholder" label="Name on card" value={cardHolder} onChange={setCardHolder} />
          <div className="grid grid-cols-2 gap-3">
            <Field
              id="field-exp-month"
              label="Expiry month"
              value={cardMonth}
              onChange={setCardMonth}
              placeholder="1-12"
              inputMode="numeric"
              required
            />
            <Field
              id="field-exp-year"
              label="Expiry year"
              value={cardYear}
              onChange={setCardYear}
              placeholder="2029"
              inputMode="numeric"
              required
            />
          </div>
          {formError ? <Notice tone="error">{formError}</Notice> : null}
        </DialogShell>
      </Modal>

      <Modal
        isOpen={rotateTarget != null}
        onClose={closeRotate}
        maxWidth="30rem"
        minWidth="min(20rem, 92vw)"
      >
        {rotateTarget ? (
          <DialogShell
            title={`Rotate ${rotateTarget.label}`}
            description="Saves the new value as a fresh entry and marks the old one replaced."
            footer={
              <>
                <Button variant="ghost" onClick={closeRotate}>
                  Cancel
                </Button>
                <Button
                  disabled={busy === `rotate-${rotateTarget.id}` || !rotateValue.trim()}
                  onClick={() => void submitRotate()}
                >
                  {busy === `rotate-${rotateTarget.id}` ? "Rotating…" : "Rotate"}
                </Button>
              </>
            }
          >
            {adminBar}
            {rotateTarget.kind === "password" ? (
              <Field
                id="field-new-password"
                label="New password"
                value={rotateValue}
                onChange={setRotateValue}
                type="password"
                required
              />
            ) : (
              <>
                <Field
                  id="field-new-card-number"
                  label="New card number"
                  value={rotateValue}
                  onChange={setRotateValue}
                  inputMode="numeric"
                  required
                />
                <div className="grid grid-cols-2 gap-3">
                  <Field
                    id="field-exp-month"
                    label="Expiry month"
                    value={rotateMonth}
                    onChange={setRotateMonth}
                    inputMode="numeric"
                  />
                  <Field
                    id="field-exp-year"
                    label="Expiry year"
                    value={rotateYear}
                    onChange={setRotateYear}
                    inputMode="numeric"
                  />
                </div>
              </>
            )}
            {formError ? <Notice tone="error">{formError}</Notice> : null}
          </DialogShell>
        ) : null}
      </Modal>

      <Modal
        isOpen={deleteTarget != null}
        onClose={() => setDeleteTarget(null)}
        maxWidth="28rem"
        minWidth="min(20rem, 92vw)"
      >
        {deleteTarget ? (
          <DialogShell
            title={`Delete ${deleteTarget.label}?`}
            description="This removes it from the vault for good. Revoke it instead if you only want to stop using it."
            footer={
              <>
                <Button variant="ghost" onClick={() => setDeleteTarget(null)}>
                  Cancel
                </Button>
                <Button variant="destructive" onClick={confirmDelete}>
                  <Trash2 />
                  Delete
                </Button>
              </>
            }
          />
        ) : null}
      </Modal>
    </>
  );
}

function DialogShell({
  title,
  description,
  children,
  footer,
}: {
  title: string;
  description?: string;
  children?: ReactNode;
  footer: ReactNode;
}) {
  return (
    <div className="flex flex-col">
      <div className="px-6 pb-1 pr-14 pt-6">
        <h3 className="text-base font-semibold tracking-tight text-foreground">{title}</h3>
        {description ? <p className="mt-1 text-sm text-muted-foreground">{description}</p> : null}
      </div>
      {children ? <div className="space-y-4 px-6 py-4">{children}</div> : <div className="pb-3" />}
      <div className="flex flex-col-reverse gap-2 border-t border-border px-6 py-4 sm:flex-row sm:items-center sm:justify-end">
        {footer}
      </div>
    </div>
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
}: {
  id: string;
  label: string;
  value: string;
  onChange: (v: string) => void;
  type?: string;
  placeholder?: string;
  required?: boolean;
  inputMode?: HTMLAttributes<HTMLInputElement>["inputMode"];
}) {
  return (
    <div className="space-y-1.5">
      <Label htmlFor={id}>
        {label}
        {required ? <span className="text-muted-foreground"> *</span> : null}
      </Label>
      <Input
        id={id}
        type={type}
        value={value}
        placeholder={placeholder}
        inputMode={inputMode}
        onChange={(e) => onChange(e.target.value)}
        autoComplete="off"
        spellCheck={false}
        className="h-10"
      />
    </div>
  );
}

function SecretGroup({
  title,
  empty,
  count,
  children,
}: {
  title: string;
  empty: string;
  count: number;
  children: ReactNode;
}) {
  return (
    <div>
      <div className="flex items-center justify-between bg-muted/40 px-6 py-2">
        <span className="text-xs font-medium text-muted-foreground">{title}</span>
        <span className="text-xs tabular-nums text-muted-foreground">{count}</span>
      </div>
      {count === 0 ? (
        <p className="px-6 py-4 text-sm text-muted-foreground">{empty}</p>
      ) : (
        <ul className="divide-y divide-border">{children}</ul>
      )}
    </div>
  );
}

function SecretItem({
  row,
  icon,
  revealedValue,
  busy,
  sealed,
  onReveal,
  onCopy,
  onRotate,
  onRevoke,
  onDelete,
}: {
  row: SecretRow;
  icon: ReactNode;
  revealedValue: string | undefined;
  busy: string | null;
  sealed: boolean;
  onReveal: () => void;
  onCopy: () => void;
  onRotate: () => void;
  onRevoke: () => void;
  onDelete: () => void;
}) {
  const active = row.lifecycle === "active";
  const canReveal = row.kind === "password" || row.kind === "payment_card";
  const rowBusy =
    busy === row.id || busy === `reveal-${row.id}` || busy === `copy-${row.id}`;

  const actions: MenuAction[] = [];
  if (canReveal) {
    actions.push(
      {
        id: "reveal",
        label: revealedValue ? "Hide" : "Reveal",
        icon: revealedValue ? <EyeOff className="size-4" /> : <Eye className="size-4" />,
        onClick: onReveal,
      },
      {
        id: "copy",
        label: "Copy",
        icon: <Copy className="size-4" />,
        onClick: onCopy,
      },
      {
        id: "rotate",
        label: "Rotate",
        icon: <RotateCw className="size-4" />,
        onClick: onRotate,
        disabled: !active,
        divider: true,
      },
    );
  }
  actions.push(
    {
      id: "revoke",
      label: "Revoke",
      icon: <Ban className="size-4" />,
      variant: "warning",
      onClick: onRevoke,
      disabled: !active,
    },
    {
      id: "delete",
      label: "Delete",
      icon: <Trash2 className="size-4" />,
      variant: "danger",
      onClick: onDelete,
    },
  );

  const menuDisabled = sealed || rowBusy;

  return (
    <li
      className={cn(
        "flex flex-wrap items-center gap-x-3 gap-y-1 px-6 py-3",
        !active && "opacity-70",
      )}
    >
      <span className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-muted text-muted-foreground [&_svg]:size-4">
        {icon}
      </span>
      <div className="min-w-0 flex-1">
        <div className="flex min-w-0 items-center gap-2">
          <p className="truncate text-sm font-medium text-foreground">{row.label}</p>
          {!active ? (
            <StatusBadge tone={row.lifecycle === "compromised" ? "error" : "neutral"}>
              {LIFECYCLE_LABEL[row.lifecycle] ?? row.lifecycle}
            </StatusBadge>
          ) : null}
        </div>
        <p className="truncate text-xs text-muted-foreground">{metaLine(row)}</p>
      </div>
      <code
        className={cn(
          "order-last w-full pl-11 font-mono text-xs sm:order-none sm:w-auto sm:max-w-[16rem] sm:pl-0",
          revealedValue
            ? "break-all text-foreground"
            : "hidden truncate text-muted-foreground sm:block",
        )}
      >
        {revealedValue ?? row.masked ?? "••••"}
      </code>
      <DropdownMenu
        actions={actions}
        align="right"
        disabled={menuDisabled}
        trigger={
          <span
            className={cn(
              buttonVariants({ variant: "ghost", size: "sm" }),
              "w-8 px-0",
              menuDisabled && "opacity-50",
            )}
          >
            {rowBusy ? <Loader2 className="animate-spin" /> : <MoreHorizontal />}
            <span className="sr-only">Actions for {row.label}</span>
          </span>
        }
      />
    </li>
  );
}
