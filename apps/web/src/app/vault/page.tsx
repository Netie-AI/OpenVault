"use client";

/**
 * The vault.
 *
 * Two principles drive the layout:
 *
 * 1. The user should never do work we can do for them. Keys sitting in the
 *    environment are offered as a single import, not a scan-review-select-
 *    confirm wizard. Adding a key is ClipDrop → one tap → Proxy.
 * 2. Nothing claims more than it knows. A key's status is whatever the last
 *    real provider probe returned — "unknown" is displayed as unknown rather
 *    than optimistically as fine. Empty vaults show a catch zone, not role dots.
 *
 * Layout: title with Test all / Add key on the right, the lock bar, one-line
 * alerts, a stats row, then one key table (name, provider, role, status, last
 * check, "..." menu) in fallback order. Site passwords and the .env import
 * sit below it.
 */

import { Fragment, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useRouter } from "next/navigation";
import {
  Activity,
  Ban,
  ChevronRight,
  CircleAlert,
  Copy,
  Eye,
  EyeOff,
  HardDrive,
  Loader2,
  MoreHorizontal,
  Plus,
  RefreshCw,
  ShieldAlert,
  Sparkles,
  Trash2,
  TriangleAlert,
} from "lucide-react";
import { Button, buttonVariants } from "@/components/ui/button";
import DropdownMenu, { type MenuAction } from "@/components/ui/DropdownMenu";
import { Modal } from "@/components/ui/Modal";
import { PageContainer } from "@/components/ui/PageContainer";
import { PageHeader } from "@/components/ui/PageHeader";
import { EmptyState, Notice, Panel, StatusBadge, StatusBar, type Tone } from "@/components/ui/Panel";
import { ClipDropZone } from "@/components/vault/ClipDropZone";
import { apiGet, apiPost, isApiError } from "@/lib/api/client";
import {
  deleteKey,
  ingestEnv,
  listKeys,
  listProviders,
  precheckAll,
  precheckKey,
  revealSecret,
  scanEnv,
  updateKey,
  fetchCoverage,
  fetchOpenFreeBudget,
  fetchKeyHealth,
  KEY_ROLES,
  type EnvCandidate,
  type KeyRole,
  type KeyRow,
  type KeyHealth,
  type PrecheckStatus,
  type ProviderSpec,
  type CoverageReport,
  type OpenFreeBudget,
} from "@/lib/api/keys";
import {
  readRegisterIntent,
  rememberRegisterIntent,
  type RegisterIntent,
} from "@/lib/vault/registerIntent";
import { cn } from "@/lib/utils";
import { KeyHealthSpark } from "@/components/vault/KeyHealthSpark";
import { SecretsPanel } from "@/components/vault/SecretsPanel";
import { EnvTextImport } from "@/components/vault/EnvTextImport";
import { VaultSealBar } from "@/components/vault/VaultSealBar";
import {
  ADMIN_RETRY,
  REVEAL_TTL_MS,
  deniedAdmin,
  explainVaultError,
  formatAgo,
  formatWhen,
  wasAborted,
} from "@/components/vault/vaultMessages";
import { DialogAdminAccess } from "@/components/vault/DialogAdminAccess";
import { AddKeyDialog } from "./AddKeyDialog";

const ROLE_LABEL: Record<KeyRole, string> = {
  primary: "Primary",
  backup: "Backup",
  cheap: "Cheap",
  free: "Free",
};

const ROLE_BLURB: Record<KeyRole, string> = {
  primary: "Tried first",
  backup: "Used when primary fails",
  cheap: "Preferred for bulk work",
  free: "Free tiers, tried last",
};

const ROLE_ORDER: Record<string, number> = { primary: 0, backup: 1, cheap: 2, free: 3 };

// Keyed by string: the backend also sends "timeout", which PrecheckStatus lacks.
const STATUS: Record<PrecheckStatus | "timeout", { label: string; tone: Tone }> = {
  ok: { label: "Working", tone: "ok" },
  auth_fail: { label: "Rejected", tone: "error" },
  rate_limit: { label: "Rate limited", tone: "warn" },
  error: { label: "Unreachable", tone: "warn" },
  timeout: { label: "Timed out", tone: "warn" },
  unknown: { label: "Not tested", tone: "neutral" },
};

function statusWord(status: string): { label: string; tone: Tone } {
  return STATUS[status as keyof typeof STATUS] ?? STATUS.unknown;
}

/** Failed its last real check (not merely rate limited or untested). */
function failedCheck(status: string): boolean {
  return status === "auth_fail" || status === "error" || status === "timeout";
}

const LIFECYCLE: Record<string, { label: string; tone: Tone }> = {
  revoked: { label: "Revoked", tone: "neutral" },
  rotated: { label: "Replaced", tone: "neutral" },
  compromised: { label: "Compromised", tone: "error" },
};

/**
 * Name, provider, role, status, last check, menu. Below `md` the row stacks:
 * at `sm` widths the status column is too narrow for its badge.
 */
const ROW_GRID =
  "grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-4 gap-y-2 px-6 py-3 md:grid-cols-[minmax(0,1.7fr)_minmax(0,1fr)_7.5rem_minmax(0,1.3fr)_5.5rem_2rem]";

type LoadState = "loading" | "ready" | "denied" | "error";
type Note = { tone: Tone; text: string } | null;
type Confirm = { action: "delete" | "revoke"; key: KeyRow } | null;

/** The list carries `lifecycle` even though KeyRow does not declare it yet. */
function lifecycleOf(key: KeyRow): string {
  const raw = (key as unknown as Record<string, unknown>).lifecycle;
  return typeof raw === "string" && raw ? raw : "active";
}

function isActive(key: KeyRow): boolean {
  return lifecycleOf(key) === "active";
}

function probeMismatch(key: KeyRow): boolean {
  return (
    key.precheck_status === "ok" &&
    (key.last_error || "").toLowerCase().includes("probe mismatch")
  );
}

function statusOf(key: KeyRow, health?: KeyHealth): { label: string; tone: Tone } {
  const life = LIFECYCLE[lifecycleOf(key)];
  if (life) return life;
  if (!key.enabled) return { label: "Paused", tone: "neutral" };
  if (health?.current_status === "quota_exhausted") return { label: "Quota used up", tone: "warn" };
  if (probeMismatch(key)) return { label: "Probe warning", tone: "warn" };
  return statusWord(key.precheck_status);
}

function needsAttention(key: KeyRow): boolean {
  return isActive(key) && key.enabled && failedCheck(key.precheck_status);
}

function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? "" : "s"}`;
}

export default function VaultPage() {
  const router = useRouter();
  const [keys, setKeys] = useState<KeyRow[]>([]);
  const [keysState, setKeysState] = useState<LoadState>("loading");
  const [keysError, setKeysError] = useState("");
  const [providers, setProviders] = useState<ProviderSpec[]>([]);
  const [envCandidates, setEnvCandidates] = useState<EnvCandidate[]>([]);
  const [revealed, setRevealed] = useState<Record<string, string>>({});
  const [notice, setNotice] = useState<Note>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [addOpen, setAddOpen] = useState(false);
  const [clipSecret, setClipSecret] = useState<string | null>(null);
  // The catch zone remounts when the vault goes from empty to not empty; this
  // stops it offering the key that was just stored a second time.
  const [lastClip, setLastClip] = useState<string | null>(null);
  const [pendingRegister, setPendingRegister] = useState<RegisterIntent | null>(null);
  const [coverage, setCoverage] = useState<CoverageReport | null>(null);
  const [budget, setBudget] = useState<OpenFreeBudget | null>(null);
  const [healthById, setHealthById] = useState<Record<string, KeyHealth>>({});
  // null until the lock bar reports; treated as sealed for buttons, silent for hints.
  const [vaultSealed, setVaultSealed] = useState<boolean | null>(null);
  const [confirm, setConfirm] = useState<Confirm>(null);

  const [needsAdmin, setNeedsAdmin] = useState(false);
  const [authEpoch, setAuthEpoch] = useState(0);
  const [secretsReload, setSecretsReload] = useState(0);
  const retryRef = useRef<(() => void) | null>(null);
  const adminDismissedRef = useRef(false);
  const adminBarRef = useRef<HTMLDivElement>(null);
  // Bumped when a click asks for admin access, so the bar scrolls into view.
  const [adminPing, setAdminPing] = useState(0);

  const sealed = vaultSealed !== false;

  /**
   * Show the admin bar. A retry, when given, runs once the token is saved.
   * Background loads (no retry) stay quiet after "Not now"; a click or
   * `force` always shows it.
   */
  const requestAdmin = useCallback((retry?: () => void, force = false) => {
    if (!retry && !force && adminDismissedRef.current) return;
    if (retry) retryRef.current = retry;
    setNeedsAdmin(true);
    if (retry || force) setAdminPing((n) => n + 1);
  }, []);

  // The bar sits at the top; an action further down would otherwise only see
  // "paste the admin token above" with the field off-screen.
  useEffect(() => {
    if (adminPing === 0) return;
    const bar = adminBarRef.current;
    if (!bar) return;
    bar.scrollIntoView({ block: "nearest", behavior: "smooth" });
    bar.querySelector("input")?.focus({ preventScroll: true });
  }, [adminPing]);

  function onAdminSaved() {
    adminDismissedRef.current = false;
    setNeedsAdmin(false);
    setAuthEpoch((n) => n + 1);
    setSecretsReload((n) => n + 1);
    const retry = retryRef.current;
    retryRef.current = null;
    retry?.();
  }

  function dismissAdmin() {
    adminDismissedRef.current = true;
    setNeedsAdmin(false);
    retryRef.current = null;
  }

  const loadKeys = useCallback(
    async (signal?: AbortSignal) => {
      try {
        const rows = await listKeys(signal);
        if (signal?.aborted) return;
        setKeys(rows);
        setKeysState("ready");
        setKeysError("");
      } catch (err) {
        if (wasAborted(err, signal)) return;
        if (deniedAdmin(err)) {
          setKeysState("denied");
          requestAdmin();
          return;
        }
        setKeysState("error");
        setKeysError(explainVaultError(err, "Could not load your keys."));
      }
    },
    [requestAdmin],
  );

  const scanMachine = useCallback(
    async (signal?: AbortSignal, announce = false) => {
      try {
        // Read-only and masked, so it is safe to run unprompted. Nothing is
        // imported without a click.
        const found = (await scanEnv(signal)).filter((c) => c.known);
        if (signal?.aborted) return;
        setEnvCandidates(found);
        if (announce) {
          setNotice(
            found.length
              ? { tone: "neutral", text: `Found ${plural(found.length, "provider key")} on this machine.` }
              : { tone: "neutral", text: "No provider keys found in this machine's environment." },
          );
        }
      } catch (err) {
        if (wasAborted(err, signal)) return;
        if (deniedAdmin(err)) {
          if (announce) setNotice({ tone: "warn", text: ADMIN_RETRY });
          requestAdmin(announce ? () => void scanMachine(undefined, true) : undefined);
          return;
        }
        if (announce) {
          setNotice({
            tone: "error",
            text: explainVaultError(err, "Could not check this machine for keys."),
          });
        }
      }
    },
    [requestAdmin],
  );

  useEffect(() => {
    const ac = new AbortController();
    void loadKeys(ac.signal);
    void scanMachine(ac.signal);
    return () => ac.abort();
  }, [loadKeys, scanMachine, authEpoch]);

  useEffect(() => {
    const ac = new AbortController();
    listProviders(ac.signal)
      .then(setProviders)
      .catch(() => undefined);
    // Optional strips: a failure only hides the hint.
    fetchCoverage(ac.signal)
      .then(setCoverage)
      .catch(() => undefined);
    fetchOpenFreeBudget(ac.signal)
      .then(setBudget)
      .catch(() => undefined);
    return () => ac.abort();
  }, []);

  useEffect(() => {
    setPendingRegister(readRegisterIntent());
  }, [addOpen]);

  useEffect(() => {
    if (keys.length === 0) {
      setHealthById({});
      return;
    }
    const ac = new AbortController();
    const seen = { denied: false };
    void (async () => {
      const entries = await Promise.all(
        keys.slice(0, 40).map(async (k) => {
          try {
            const h = await fetchKeyHealth(k.id, "24h", ac.signal);
            return [k.id, h] as const;
          } catch (err) {
            if (deniedAdmin(err)) seen.denied = true;
            return null;
          }
        }),
      );
      if (ac.signal.aborted) return;
      const next: Record<string, KeyHealth> = {};
      for (const row of entries) {
        if (row) next[row[0]] = row[1];
      }
      setHealthById(next);
      if (seen.denied) requestAdmin();
    })();
    return () => ac.abort();
  }, [keys, authEpoch, requestAdmin]);

  // Clear revealed plaintext on a timer so it does not linger on screen.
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

  function openAdd(secret?: string) {
    setClipSecret(secret ?? null);
    setPendingRegister(readRegisterIntent());
    setAddOpen(true);
  }

  function onClipSecret(secret: string) {
    setLastClip(secret);
    openAdd(secret);
  }

  function startRegister(providerId: string, providerName: string, registerUrl: string) {
    rememberRegisterIntent({ providerId, providerName, registerUrl });
    setPendingRegister(readRegisterIntent());
    router.push(`/tool/register?provider=${encodeURIComponent(providerId)}`);
  }

  const knownProviderIds = useMemo(
    () => new Set(providers.map((p) => p.id)),
    [providers],
  );
  const providerNames = useMemo(() => {
    const m = new Map<string, string>();
    for (const p of providers) m.set(p.id, p.name);
    return m;
  }, [providers]);

  const sortedKeys = useMemo(
    () =>
      [...keys].sort(
        (a, b) =>
          Number(!isActive(a)) - Number(!isActive(b)) ||
          (ROLE_ORDER[a.role] ?? 9) - (ROLE_ORDER[b.role] ?? 9) ||
          a.priority - b.priority ||
          a.label.localeCompare(b.label),
      ),
    [keys],
  );

  const liveKeys = keys.filter((k) => isActive(k) && k.enabled);
  const working = liveKeys.filter((k) => k.precheck_status === "ok").length;
  const attention = keys.filter(needsAttention);
  const retired = keys.length - keys.filter(isActive).length;
  const hasFreeFallback = keys.some(
    (k) =>
      k.enabled &&
      (k.role === "free" ||
        k.role === "cheap" ||
        ["groq", "google", "openrouter", "ollama"].includes(k.provider)),
  );
  const freeSuggest =
    coverage?.free_or_local_catalog?.find((p) => p.tier === "free" || p.tier === "freemium") ??
    null;
  const remaining = budget?.remaining_tokens ?? budget?.remaining ?? null;

  function askAdmin(retry: () => void) {
    setNotice({ tone: "warn", text: ADMIN_RETRY });
    requestAdmin(retry);
  }

  function fail(err: unknown, fallback: string) {
    setNotice({ tone: "error", text: explainVaultError(err, fallback) });
    if (isApiError(err) && err.status === 404) void loadKeys();
  }

  async function run(id: string, action: () => Promise<unknown>, done: string, retry: () => void) {
    setBusy(id);
    setNotice(null);
    try {
      await action();
      await loadKeys();
      setNotice({ tone: "ok", text: done });
    } catch (err) {
      if (deniedAdmin(err)) askAdmin(retry);
      else fail(err, "That did not work. Try again.");
    } finally {
      setBusy(null);
    }
  }

  async function testKey(key: KeyRow) {
    setBusy(key.id);
    setNotice(null);
    try {
      const res = await precheckKey(key.id);
      await loadKeys();
      const word = statusWord(res.status).label;
      const why = res.error || res.detail || "";
      setNotice(
        res.status === "ok"
          ? { tone: "ok", text: `${key.label} is working.` }
          : { tone: "warn", text: `${key.label}: ${word}.${why ? ` ${why}` : ""}` },
      );
    } catch (err) {
      if (deniedAdmin(err)) askAdmin(() => void testKey(key));
      else fail(err, "Could not test that key. Try again.");
    } finally {
      setBusy(null);
    }
  }

  async function testAll() {
    setBusy("all");
    setNotice(null);
    try {
      const res = (await precheckAll()) as { results?: Array<{ status?: string }> } | null;
      await loadKeys();
      const results = res?.results ?? [];
      const ok = results.filter((r) => r.status === "ok").length;
      setNotice(
        results.length === 0
          ? { tone: "neutral", text: "No keys to test." }
          : {
              tone: ok === results.length ? "ok" : "warn",
              text: `Tested ${plural(results.length, "key")}: ${ok} working, ${results.length - ok} need attention.`,
            },
      );
    } catch (err) {
      if (deniedAdmin(err)) askAdmin(() => void testAll());
      else fail(err, "Could not test the keys. Try again.");
    } finally {
      setBusy(null);
    }
  }

  function changeRole(key: KeyRow, role: KeyRole) {
    void run(
      key.id,
      () => updateKey(key.id, { role }),
      `Moved ${key.label} to ${ROLE_LABEL[role]}.`,
      () => changeRole(key, role),
    );
  }

  function revokeNow(key: KeyRow) {
    void run(
      key.id,
      // revokeKey() in lib/api/keys posts no body, and FastAPI answers 422
      // because the KeyRevoke body is required. Send the default reason.
      () =>
        apiPost<KeyRow>(`/api/keys/${encodeURIComponent(key.id)}/revoke`, {
          reason: "operator_revoke",
        }),
      `Revoked ${key.label}. FreeRoute no longer uses it.`,
      () => revokeNow(key),
    );
  }

  function deleteNow(key: KeyRow) {
    setRevealed((r) => {
      if (!(key.id in r)) return r;
      const next = { ...r };
      delete next[key.id];
      return next;
    });
    void run(key.id, () => deleteKey(key.id), `Deleted ${key.label}.`, () => deleteNow(key));
  }

  function confirmAction() {
    const pending = confirm;
    if (!pending) return;
    setConfirm(null);
    if (pending.action === "delete") deleteNow(pending.key);
    else revokeNow(pending.key);
  }

  async function toggleReveal(key: KeyRow) {
    if (revealed[key.id]) {
      setRevealed((r) => {
        const next = { ...r };
        delete next[key.id];
        return next;
      });
      return;
    }
    setBusy(key.id);
    setNotice(null);
    try {
      const { secret } = await revealSecret(key.id);
      setRevealed((r) => ({ ...r, [key.id]: secret }));
    } catch (err) {
      if (deniedAdmin(err)) askAdmin(() => void toggleReveal(key));
      else fail(err, "Could not reveal that key.");
    } finally {
      setBusy(null);
    }
  }

  async function copyKey(key: KeyRow) {
    setBusy(key.id);
    setNotice(null);
    try {
      const value = revealed[key.id] ?? (await revealSecret(key.id)).secret;
      await navigator.clipboard.writeText(value);
      // Already stored: the catch zone must not offer it back on next focus.
      setLastClip(value);
      setNotice({ tone: "ok", text: `Copied ${key.label}. Clear your clipboard when you are done.` });
    } catch (err) {
      if (deniedAdmin(err)) askAdmin(() => void copyKey(key));
      else if (isApiError(err)) fail(err, "Could not copy that key.");
      else setNotice({ tone: "error", text: "Could not copy. Reveal the key and copy it by hand." });
    } finally {
      setBusy(null);
    }
  }

  async function importEnv() {
    setBusy("env");
    setNotice(null);
    try {
      const res = await ingestEnv(false);
      const imported = res.imported ?? 0;
      const passwords = res.passwords_imported ?? 0;
      const what =
        plural(imported, "key") + (passwords ? ` and ${plural(passwords, "password")}` : "");
      setEnvCandidates([]);
      await loadKeys();
      if (passwords) setSecretsReload((n) => n + 1);
      setNotice({ tone: "neutral", text: `Imported ${what}. Testing them now…` });
      try {
        await precheckAll();
        await loadKeys();
        setNotice({ tone: "ok", text: `Imported ${what} and tested the keys.` });
      } catch {
        setNotice({
          tone: "warn",
          text: `Imported ${what}. The test did not finish; use Test all to run it again.`,
        });
      }
    } catch (err) {
      if (deniedAdmin(err)) askAdmin(() => void importEnv());
      else fail(err, "Import failed. Try again.");
    } finally {
      setBusy(null);
    }
  }

  async function syncPreview() {
    setBusy("sync");
    setNotice(null);
    try {
      const snap = await apiGet<{
        providers?: Array<{ id?: string; label?: string; configured?: boolean }>;
      }>("/api/keyvault/snapshot");
      const configured = (snap.providers ?? []).filter((p) => p.configured);
      const names = configured
        .map((p) => p.label || p.id || "?")
        .slice(0, 8)
        .join(", ");
      setNotice({
        tone: "neutral",
        text: configured.length
          ? `Apps that read this vault see ${plural(configured.length, "configured provider")}: ${names}${configured.length > 8 ? ", …" : ""}.`
          : "Apps that read this vault see no configured providers yet.",
      });
      await loadKeys();
    } catch (err) {
      if (deniedAdmin(err)) askAdmin(() => void syncPreview());
      else fail(err, "Could not load the app sync preview.");
    } finally {
      setBusy(null);
    }
  }

  const moreActions: MenuAction[] = [
    {
      id: "rescan",
      label: "Check this machine for keys",
      icon: <HardDrive className="size-4" />,
      onClick: () => void scanMachine(undefined, true),
    },
    {
      id: "sync",
      label: busy === "sync" ? "Loading sync preview…" : "Preview app sync",
      icon: <RefreshCw className="size-4" />,
      onClick: () => void syncPreview(),
      disabled: busy === "sync",
    },
  ];

  function keyActions(key: KeyRow): MenuAction[] {
    const active = isActive(key);
    const shown = Boolean(revealed[key.id]);
    return [
      {
        id: "test",
        label: "Test now",
        icon: <Activity className="size-4" />,
        onClick: () => void testKey(key),
        disabled: !active,
      },
      {
        id: "reveal",
        label: shown ? "Hide key" : "Reveal key",
        icon: shown ? <EyeOff className="size-4" /> : <Eye className="size-4" />,
        onClick: () => void toggleReveal(key),
      },
      {
        id: "copy",
        label: "Copy key",
        icon: <Copy className="size-4" />,
        onClick: () => void copyKey(key),
        divider: true,
      },
      {
        id: "revoke",
        label: "Revoke",
        icon: <Ban className="size-4" />,
        variant: "warning",
        onClick: () => setConfirm({ action: "revoke", key }),
        disabled: !active,
      },
      {
        id: "delete",
        label: "Delete",
        icon: <Trash2 className="size-4" />,
        variant: "danger",
        onClick: () => setConfirm({ action: "delete", key }),
      },
    ];
  }

  const alerts: ReactNode[] = [];
  if (envCandidates.length > 0) {
    // The single highest-value action on the page: keys the user already
    // has, imported without them hunting for them.
    alerts.push(
      <StatusBar
        key="env"
        tone="info"
        icon={<HardDrive />}
        title={`${plural(envCandidates.length, "provider key")} found on this machine`}
        detail={
          <span className="block truncate font-mono">
            {envCandidates.map((c) => c.env_key).join(" · ")}
          </span>
        }
        actions={
          <Button size="sm" onClick={() => void importEnv()} disabled={busy === "env" || sealed}>
            {busy === "env" ? "Importing…" : "Import them"}
          </Button>
        }
      />,
    );
  }
  if (attention.length > 0) {
    alerts.push(
      <StatusBar
        key="attention"
        tone="error"
        icon={<TriangleAlert />}
        title={`${plural(attention.length, "key")} ${attention.length === 1 ? "needs" : "need"} attention`}
        detail={`${attention
          .slice(0, 4)
          .map((k) => k.label)
          .join(", ")}${attention.length > 4 ? ", …" : ""}. Test again, or replace the key with a fresh one.`}
      />,
    );
  }
  if (keysState === "ready" && !hasFreeFallback && freeSuggest) {
    alerts.push(
      <StatusBar
        key="free"
        tone="warn"
        icon={<Sparkles />}
        title="No free fallback key yet"
        detail={`Add ${freeSuggest.name} so chat still works when paid providers fail.`}
        actions={
          freeSuggest.register_url ? (
            <Button
              variant="outline"
              size="sm"
              onClick={() =>
                startRegister(freeSuggest.id, freeSuggest.name, freeSuggest.register_url)
              }
            >
              Get free key
            </Button>
          ) : null
        }
      />,
    );
  }

  const emptyVault = keysState === "ready" && keys.length === 0;

  const clipProps = {
    onSecret: onClipSecret,
    ignoreSecret: clipSecret ?? lastClip,
    knownProviderIds,
    providerNames,
  };

  let keysBody: ReactNode;
  if (keysState === "loading") {
    keysBody = (
      <div className="space-y-4 px-6 py-5" aria-busy="true" aria-label="Loading keys">
        {[0, 1, 2].map((i) => (
          <div key={i} className="flex items-center gap-4">
            <div className="flex-1 space-y-1.5">
              <span className="block h-3 w-44 max-w-full animate-pulse rounded bg-muted" />
              <span className="block h-2.5 w-28 animate-pulse rounded bg-muted" />
            </div>
            <span className="hidden h-5 w-20 animate-pulse rounded-full bg-muted sm:block" />
            <span className="size-8 animate-pulse rounded-lg bg-muted" />
          </div>
        ))}
      </div>
    );
  } else if (keysState === "denied") {
    keysBody = (
      <div className="px-6 py-5">
        <EmptyState
          icon={<ShieldAlert />}
          title="Admin access needed to list keys"
          description="Paste the admin token in the bar above. It stays in this tab only."
          action={
            <Button size="sm" onClick={() => requestAdmin(() => void loadKeys())}>
              Add admin token
            </Button>
          }
        />
      </div>
    );
  } else if (keysState === "error") {
    keysBody = (
      <div className="px-6 py-5">
        <EmptyState
          icon={<CircleAlert />}
          title="Could not load your keys"
          description={keysError}
          action={
            <Button
              size="sm"
              variant="outline"
              onClick={() => {
                setKeysState("loading");
                void loadKeys();
              }}
            >
              Try again
            </Button>
          }
        />
      </div>
    );
  } else if (emptyVault) {
    keysBody = (
      <div className="p-6">
        <ClipDropZone
          hero
          {...clipProps}
          action={
            <Button variant="outline" onClick={() => openAdd()} disabled={sealed}>
              Type a key instead
            </Button>
          }
          footnote={
            pendingRegister
              ? `${pendingRegister.providerName} — copy the key from the signup tab and return.`
              : null
          }
        />
      </div>
    );
  } else {
    keysBody = (
      <>
        <div className="flex flex-wrap items-center gap-x-1.5 gap-y-2 px-6 py-3">
          <span className="mr-1 text-xs text-muted-foreground">Fallback order</span>
          {KEY_ROLES.map((role, i) => {
            const rows = liveKeys.filter((k) => k.role === role);
            const ok = rows.filter((k) => k.precheck_status === "ok").length;
            return (
              <Fragment key={role}>
                {i > 0 ? (
                  <ChevronRight className="size-3.5 text-muted-foreground" aria-hidden />
                ) : null}
                <span
                  title={ROLE_BLURB[role]}
                  className={cn(
                    "inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-xs",
                    rows.length
                      ? "border-border text-foreground"
                      : "border-dashed border-border text-muted-foreground",
                  )}
                >
                  {ROLE_LABEL[role]}
                  <span className="tabular-nums text-muted-foreground">
                    {rows.length ? `${ok}/${rows.length}` : "none"}
                  </span>
                </span>
              </Fragment>
            );
          })}
        </div>

        <div
          aria-hidden
          className={cn(
            ROW_GRID,
            "hidden py-2 text-[11px] font-medium uppercase tracking-wide text-muted-foreground md:grid",
          )}
        >
          <span>Name</span>
          <span>Provider</span>
          <span>Role</span>
          <span>Status</span>
          <span>Last check</span>
          <span />
        </div>

        <ul className="divide-y divide-border" aria-label="Stored keys">
          {sortedKeys.map((key) => {
            const active = isActive(key);
            const health = healthById[key.id];
            const status = statusOf(key, health);
            const shown = revealed[key.id];
            const rowBusy = busy === key.id;
            const menuDisabled = sealed || rowBusy;
            const errorTone =
              key.last_error &&
              active &&
              (failedCheck(key.precheck_status) || key.precheck_status === "rate_limit")
                ? "text-destructive"
                : key.last_error && probeMismatch(key)
                  ? "text-warning"
                  : null;
            const checked = formatAgo(key.last_precheck_at);
            return (
              <li key={key.id} className={cn(ROW_GRID, !active && "opacity-70")}>
                <div className="min-w-0">
                  <p className="truncate text-sm font-medium text-foreground" title={key.label}>
                    {key.label}
                  </p>
                  {shown ? (
                    <p className="break-all font-mono text-[11px] text-foreground">{shown}</p>
                  ) : (
                    <p className="truncate font-mono text-[11px] text-muted-foreground">
                      {key.masked_secret || "••••"}
                    </p>
                  )}
                  {errorTone ? (
                    <p
                      className={cn("mt-0.5 line-clamp-2 break-words text-[11px]", errorTone)}
                      title={key.last_error ?? undefined}
                    >
                      {key.last_error}
                    </p>
                  ) : null}
                </div>

                {/* One wrapped line on narrow screens; from md up these four
                    become their own grid columns. */}
                <div className="col-span-2 row-start-2 flex flex-wrap items-center gap-x-3 gap-y-2 md:contents">
                  <div
                    className="min-w-0 truncate text-sm text-foreground"
                    title={key.base_url ?? undefined}
                  >
                    {providerNames.get(key.provider) ??
                      (key.provider === "custom" ? "Custom endpoint" : key.provider)}
                  </div>
                  <div>
                    {/* Changing a key's role is a one-step choice. Drag
                        between groups is deliberately not used: without a
                        bulk reorder endpoint it would be optimistic-only
                        and silently revert on reload. */}
                    <select
                      aria-label={`Role for ${key.label}`}
                      className="h-8 w-full rounded-lg border border-input bg-background px-2 text-xs text-foreground focus-visible:border-ring focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 disabled:cursor-not-allowed disabled:opacity-50"
                      value={KEY_ROLES.includes(key.role as KeyRole) ? key.role : "backup"}
                      onChange={(e) => changeRole(key, e.target.value as KeyRole)}
                      disabled={rowBusy || sealed || !active}
                    >
                      {KEY_ROLES.map((r) => (
                        <option key={r} value={r}>
                          {ROLE_LABEL[r]}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div className="min-w-0 space-y-1">
                    <StatusBadge tone={status.tone}>{status.label}</StatusBadge>
                    {health ? (
                      <KeyHealthSpark
                        className="hidden md:flex"
                        samples={health.samples}
                        uptimePct={health.uptime_pct}
                        p95Ms={health.p95_latency_ms}
                      />
                    ) : null}
                  </div>
                  <div
                    className="text-xs text-muted-foreground"
                    title={formatWhen(key.last_precheck_at) || undefined}
                  >
                    <span className="md:hidden">
                      {key.last_precheck_at ? `Checked ${checked.toLowerCase()}` : "Never checked"}
                    </span>
                    <span className="hidden md:inline">{checked}</span>
                    {key.last_latency_ms != null ? (
                      <span className="md:block md:text-[11px]">
                        <span className="md:hidden"> · </span>
                        {Math.round(key.last_latency_ms)} ms
                      </span>
                    ) : null}
                  </div>
                </div>

                <div className="col-start-2 row-start-1 justify-self-end md:col-start-auto md:row-start-auto">
                  <DropdownMenu
                    actions={keyActions(key)}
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
                        <span className="sr-only">Actions for {key.label}</span>
                      </span>
                    }
                  />
                </div>
              </li>
            );
          })}
        </ul>
      </>
    );
  }

  return (
    <PageContainer>
      <div className="max-w-5xl">
        <PageHeader
          title="Vault"
          description="Every key, encrypted at rest and tested against its provider."
          actions={
            <>
              {keys.length > 0 ? (
                <Button
                  variant="outline"
                  onClick={() => void testAll()}
                  disabled={busy === "all" || sealed}
                >
                  {busy === "all" ? <Loader2 className="animate-spin" /> : <Activity />}
                  {busy === "all" ? "Testing…" : "Test all"}
                </Button>
              ) : null}
              <Button onClick={() => openAdd()} disabled={sealed}>
                <Plus />
                Add key
              </Button>
            </>
          }
        />

        <VaultSealBar
          onStatus={(st) => setVaultSealed(st.sealed)}
          onNeedsAdmin={() => requestAdmin(undefined, true)}
        />

        {needsAdmin && !addOpen ? (
          <div ref={adminBarRef} className="scroll-mt-24">
            <DialogAdminAccess variant="page" onSaved={onAdminSaved} onDismiss={dismissAdmin} />
          </div>
        ) : null}

        {alerts.length > 0 ? <div className="mb-6 space-y-3">{alerts}</div> : null}

        {keysState === "ready" && keys.length > 0 ? (
          <div className="mb-6 grid grid-cols-2 gap-3 sm:grid-cols-4">
            <Stat
              label="Stored keys"
              value={String(keys.length - retired)}
              hint={retired ? `${retired} revoked or replaced` : "Encrypted at rest"}
            />
            <Stat label="Working" value={String(working)} tone="ok" hint="Passed the last check" />
            <Stat
              label="Need attention"
              value={String(attention.length)}
              tone={attention.length ? "error" : undefined}
              hint={attention.length ? "Rejected or unreachable" : "All clear"}
            />
            <Stat
              label="FreeRoute budget"
              value={remaining != null ? Number(remaining).toLocaleString() : "—"}
              hint={
                remaining == null
                  ? "Not available"
                  : budget?.tokens_per_min != null
                    ? `tokens left · ${Number(budget.tokens_per_min).toLocaleString()}/min`
                    : "tokens left"
              }
            />
          </div>
        ) : null}

        <Panel
          flush
          title="API keys"
          description="Tried in fallback order, primary first and free last. Status is the last real check."
          actions={
            <DropdownMenu
              actions={moreActions}
              align="right"
              trigger={
                <span className={cn(buttonVariants({ variant: "outline", size: "sm" }), "w-8 px-0")}>
                  <MoreHorizontal />
                  <span className="sr-only">More key actions</span>
                </span>
              }
            />
          }
          footer={
            emptyVault ? undefined : <ClipDropZone {...clipProps} className="w-full sm:flex-1" />
          }
        >
          {notice ? (
            <div className="px-6 py-3">
              <Notice tone={notice.tone}>{notice.text}</Notice>
            </div>
          ) : null}
          {keysBody}
        </Panel>

        <SecretsPanel
          sealed={sealed}
          onNeedsAdmin={requestAdmin}
          reloadKey={secretsReload}
          onAdminSaved={onAdminSaved}
        />

        <Panel
          className="mt-6"
          title="Import a .env file"
          description="Parsed in this browser. You see a masked preview, then each known provider key is added."
        >
          {vaultSealed === true ? (
            <Notice tone="warn" className="mb-3">
              Unseal the vault to add keys.
            </Notice>
          ) : null}
          <EnvTextImport
            disabled={sealed}
            onImported={() => void loadKeys()}
            onNeedsAdmin={requestAdmin}
          />
        </Panel>
      </div>

      <AddKeyDialog
        isOpen={addOpen}
        onClose={() => {
          setAddOpen(false);
          setClipSecret(null);
        }}
        providers={providers}
        initialSecret={clipSecret}
        pendingRegister={pendingRegister}
        sealed={vaultSealed === true}
        onAdminSaved={onAdminSaved}
        onStored={async (created) => {
          await loadKeys();
          setClipSecret(null);
          setNotice({
            tone: "ok",
            text: `Stored ${created.label}. Its status updates here when the test finishes.`,
          });
        }}
        onTested={() => void loadKeys()}
        onWireToProxy={() => {
          router.push("/freeroute");
        }}
      />

      <Modal
        isOpen={confirm != null}
        onClose={() => setConfirm(null)}
        maxWidth="28rem"
        minWidth="min(20rem, 92vw)"
      >
        {confirm ? (
          <div className="flex flex-col">
            <div className="px-6 pb-4 pr-14 pt-6">
              <h2 className="text-base font-semibold tracking-tight text-foreground">
                {confirm.action === "delete"
                  ? `Delete ${confirm.key.label}?`
                  : `Revoke ${confirm.key.label}?`}
              </h2>
              <p className="mt-1 text-sm text-muted-foreground">
                {confirm.action === "delete"
                  ? "This removes the key from the vault for good. You cannot undo it."
                  : "The key stays in the list but is switched off, and FreeRoute stops using it. Delete it later if you no longer need it."}
              </p>
            </div>
            <div className="flex flex-col-reverse gap-2 border-t border-border px-6 py-4 sm:flex-row sm:items-center sm:justify-end">
              <Button variant="ghost" onClick={() => setConfirm(null)}>
                Cancel
              </Button>
              {confirm.action === "delete" ? (
                <Button variant="destructive" onClick={confirmAction}>
                  <Trash2 />
                  Delete key
                </Button>
              ) : (
                <Button onClick={confirmAction}>
                  <Ban />
                  Revoke key
                </Button>
              )}
            </div>
          </div>
        ) : null}
      </Modal>
    </PageContainer>
  );
}

function Stat({
  label,
  value,
  hint,
  tone,
}: {
  label: string;
  value: string;
  hint?: string;
  tone?: "ok" | "error";
}) {
  return (
    <div className="min-w-0 rounded-xl border border-border bg-card px-4 py-3">
      <p className="truncate text-xs text-muted-foreground">{label}</p>
      <p
        className={cn(
          "mt-1 text-xl font-semibold tabular-nums tracking-tight text-foreground",
          tone === "ok" && "text-success",
          tone === "error" && "text-destructive",
        )}
      >
        {value}
      </p>
      {hint ? <p className="mt-0.5 truncate text-[11px] text-muted-foreground">{hint}</p> : null}
    </div>
  );
}
