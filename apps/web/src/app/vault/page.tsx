"use client";

/**
 * The vault.
 *
 * Two principles drive the layout:
 *
 * 1. The user should never do work we can do for them. Keys sitting in the
 *    environment are offered as a single import, not a scan-review-select-
 *    confirm wizard. Adding a key is paste, one tap, done.
 * 2. Nothing claims more than it knows. A key's status is whatever the last
 *    real provider probe returned: "unknown" is displayed as not tested rather
 *    than optimistically as fine. Empty vaults show a paste zone, not role dots.
 *
 * Old installs kept website passwords in the key list (SITE_* labels). The key
 * list no longer shows them; the page counts them and moves them into Passwords
 * only after a click and a confirm, never on load.
 *
 * Before this browser signs in, only the seal status and unlock work from this
 * page. The key list and every other action answer 401, so the page shows the
 * sign-in box once, up front, instead of failing row by row.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Plus } from "lucide-react";
import { Button } from "@/components/ui/button";
import DropdownMenu, { type MenuAction } from "@/components/ui/DropdownMenu";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Modal } from "@/components/ui/Modal";
import { PageContainer } from "@/components/ui/PageContainer";
import { PageHeader } from "@/components/ui/PageHeader";
import { ClipDropZone } from "@/components/vault/ClipDropZone";
import {
  deleteKey,
  ingestEnv,
  listKeys,
  listProviders,
  listSitePasswordHops,
  migrateSitePasswords,
  needsAdminToken,
  precheckAll,
  precheckKey,
  providerDisplayName,
  revealSecret,
  revokeKey,
  rotateKey,
  scanEnv,
  updateKey,
  fetchCoverage,
  fetchKeyHealth,
  vaultErrorText,
  wasAborted,
  KEY_ROLE_INFO,
  KEY_ROLES,
  type EnvCandidate,
  type KeyRole,
  type KeyRow,
  type KeyHealth,
  type PrecheckStatus,
  type ProviderSpec,
  type CoverageReport,
} from "@/lib/api/keys";
import { fetchVaultStatus } from "@/lib/api/secrets";
import {
  readRegisterIntent,
  rememberRegisterIntent,
  type RegisterIntent,
} from "@/lib/vault/registerIntent";
import { KeyHealthSpark } from "@/components/vault/KeyHealthSpark";
import { AdminRequiredNotice } from "@/components/shared/AdminRequiredNotice";
import { SecretsPanel } from "@/components/vault/SecretsPanel";
import { useConsoleSession } from "@/lib/api/useConsoleSession";
import { EnvTextImport } from "@/components/vault/EnvTextImport";
import { VaultSealBar } from "@/components/vault/VaultSealBar";
import { AddKeyDialog } from "./AddKeyDialog";

const REVEAL_TTL_MS = 15_000;
const TOAST_MS = 6_000;

type Tone = "ok" | "error" | "info";
type Notice = { tone: Tone; text: string; link?: { href: string; label: string } };
type BadgeTone = "success" | "warning" | "danger" | "muted";
type Badge = { label: string; tone: BadgeTone };
type GroupId = KeyRole | "other" | "old";

const GROUP_ORDER: readonly GroupId[] = [...KEY_ROLES, "other", "old"];

const GROUP_INFO: Record<GroupId, { name: string; blurb: string }> = {
  ...KEY_ROLE_INFO,
  other: { name: "Other", blurb: "Keys with a role this page does not know" },
  old: { name: "Old keys", blurb: "Replaced or retired. OpenVault does not use them." },
};

const BADGE_CLASS: Record<BadgeTone, string> = {
  success: "border-success-border bg-success-bg text-success",
  warning: "border-warning-border bg-warning-bg text-warning",
  danger: "border-destructive/40 bg-destructive/10 text-destructive",
  muted: "border-border text-muted-foreground",
};

const DOT_CLASS: Record<BadgeTone, string> = {
  success: "bg-success",
  warning: "bg-warning",
  danger: "bg-destructive",
  muted: "bg-muted-foreground/50",
};

const TONE_CLASS: Record<Tone, string> = {
  ok: "text-success",
  error: "text-destructive",
  info: "text-muted-foreground",
};

const PRECHECK_BADGE: Record<PrecheckStatus, Badge> = {
  ok: { label: "Working", tone: "success" },
  auth_fail: { label: "Rejected", tone: "danger" },
  rate_limit: { label: "Over its limit", tone: "warning" },
  timeout: { label: "No answer", tone: "warning" },
  error: { label: "Could not reach", tone: "warning" },
  unknown: { label: "Not tested", tone: "muted" },
};

function isActive(key: KeyRow): boolean {
  return !key.lifecycle || key.lifecycle === "active";
}

function isProbeMismatch(key: KeyRow): boolean {
  return (
    key.precheck_status === "ok" &&
    (key.last_error || "").toLowerCase().includes("probe mismatch")
  );
}

function needsAttention(key: KeyRow): boolean {
  return (
    isActive(key) &&
    key.enabled &&
    (key.precheck_status === "auth_fail" ||
      key.precheck_status === "error" ||
      key.precheck_status === "timeout")
  );
}

function badgeFor(key: KeyRow): Badge {
  if (key.lifecycle === "revoked") return { label: "Retired", tone: "muted" };
  if (key.lifecycle === "rotated") return { label: "Replaced", tone: "muted" };
  if (key.lifecycle === "compromised") return { label: "Exposed", tone: "danger" };
  if (!key.enabled) return { label: "Off", tone: "muted" };
  if (isProbeMismatch(key)) return { label: "Works, check model", tone: "warning" };
  return PRECHECK_BADGE[key.precheck_status] ?? PRECHECK_BADGE.unknown;
}

/** "Custom" is a kind of key, not a company, so sentences say "this provider". */
function providerInSentence(provider: string, name: string): string {
  return provider === "custom" ? "this provider" : name;
}

/** A LiteLLM key points at a proxy on this computer; the usual failure is that it is not running. */
function litellmDown(key: KeyRow): boolean {
  if (key.provider !== "litellm") return false;
  const err = key.last_error || "";
  return !key.enabled || /not running on :4000|all connection attempts failed/i.test(err);
}

/** What the last test means for a person, in place of "HTTP 401". */
function problemText(key: KeyRow, name: string): { tone: Tone; text: string } | null {
  if (isActive(key) && litellmDown(key)) {
    return {
      tone: "info",
      text: "The LiteLLM proxy on this computer is not running (port 4000). Start it, then test again.",
    };
  }
  if (!isActive(key) || !key.enabled) return null;
  const who = providerInSentence(key.provider, name);
  const Who = who.charAt(0).toUpperCase() + who.slice(1);
  switch (key.precheck_status) {
    case "auth_fail":
      return {
        tone: "error",
        text: `${Who} did not accept this key. Check that you copied all of it, or replace it with a new one.`,
      };
    case "rate_limit":
      return { tone: "info", text: `${Who} says this key has reached its limit for now. Try again later.` };
    case "timeout":
      return { tone: "info", text: `${Who} took too long to answer. Test again in a moment.` };
    case "error":
      return {
        tone: "error",
        text: `Could not reach ${who} with this key. Check your internet connection, then test again.`,
      };
    case "ok":
      return isProbeMismatch(key)
        ? { tone: "info", text: "The key works, but the test model did not reply as expected." }
        : null;
    default:
      return null;
  }
}

function groupOf(key: KeyRow): GroupId {
  if (!isActive(key)) return "old";
  return (KEY_ROLES as readonly string[]).includes(key.role) ? (key.role as KeyRole) : "other";
}

function plural(n: number, one: string, many: string): string {
  return `${n.toLocaleString()} ${n === 1 ? one : many}`;
}

function formatDate(seconds?: number | null): string | null {
  if (!seconds) return null;
  return new Date(seconds * 1000).toLocaleDateString(undefined, {
    day: "numeric",
    month: "short",
    year: "numeric",
  });
}

function StatusBadge({ badge }: { badge: Badge }) {
  return (
    <span
      className={`inline-flex shrink-0 items-center gap-1.5 rounded-full border px-2 py-0.5 text-xs ${BADGE_CLASS[badge.tone]}`}
    >
      <span aria-hidden className={`size-1.5 rounded-full ${DOT_CLASS[badge.tone]}`} />
      {badge.label}
    </span>
  );
}

function NoticeLine({
  notice,
  className = "",
  small = false,
}: {
  notice: Notice;
  className?: string;
  small?: boolean;
}) {
  return (
    <p
      role="status"
      className={`${small ? "text-xs" : "text-sm"} ${TONE_CLASS[notice.tone]} ${className}`}
    >
      {notice.text}
      {notice.link ? (
        <>
          {" "}
          <Link href={notice.link.href} className="font-medium text-foreground underline underline-offset-2">
            {notice.link.label}
          </Link>
        </>
      ) : null}
    </p>
  );
}

export default function VaultPage() {
  const router = useRouter();
  const [keys, setKeys] = useState<KeyRow[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [providers, setProviders] = useState<ProviderSpec[]>([]);
  const [envCandidates, setEnvCandidates] = useState<EnvCandidate[]>([]);
  const [collapsed, setCollapsed] = useState<Partial<Record<GroupId, boolean>>>({});
  const [revealed, setRevealed] = useState<Record<string, string>>({});
  const [pageNotice, setPageNotice] = useState<Notice | null>(null);
  const [rowNotice, setRowNotice] = useState<Record<string, Notice>>({});
  const [toast, setToast] = useState<Notice | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [addOpen, setAddOpen] = useState(false);
  const [clipSecret, setClipSecret] = useState<string | null>(null);
  const [pendingRegister, setPendingRegister] = useState<RegisterIntent | null>(null);
  const [coverage, setCoverage] = useState<CoverageReport | null>(null);
  const [healthById, setHealthById] = useState<Record<string, KeyHealth>>({});
  const [healthBlocked, setHealthBlocked] = useState(false);
  // null until the seal state is known; actions stay disabled meanwhile.
  const [sealState, setSealState] = useState<boolean | null>(null);
  const vaultSealed = sealState !== false;
  const [adminNeeded, setAdminNeeded] = useState(false);
  // The key list answered 401: show where keys will appear, not an error.
  const [keysLocked, setKeysLocked] = useState(false);
  // Bumped after a sign-in so every list on the page loads again.
  const [signInRound, setSignInRound] = useState(0);
  const session = useConsoleSession();
  const showSignIn =
    adminNeeded ||
    session.status === "signed-out" ||
    session.status === "other-local" ||
    session.status === "remote";
  const [confirm, setConfirm] = useState<{ kind: "delete" | "retire"; key: KeyRow } | null>(null);
  const [rotateTarget, setRotateTarget] = useState<KeyRow | null>(null);
  const [rotateValue, setRotateValue] = useState("");
  const [rotateError, setRotateError] = useState("");
  const [reloadTick, setReloadTick] = useState(0);
  const [sitePasswordHops, setSitePasswordHops] = useState(0);
  const sealReported = useRef(false);
  const revealTimers = useRef<Map<string, number>>(new Map());
  const toastTimer = useRef<number | null>(null);

  const refreshList = useCallback(async () => {
    setKeys(await listKeys());
  }, []);

  const showToast = useCallback((notice: Notice) => {
    setToast(notice);
    if (toastTimer.current !== null) window.clearTimeout(toastTimer.current);
    toastTimer.current = window.setTimeout(() => setToast(null), TOAST_MS);
  }, []);

  const noteFor = useCallback((id: string, value: Notice | null) => {
    setRowNotice((m) => {
      const next = { ...m };
      if (value) next[id] = value;
      else delete next[id];
      return next;
    });
  }, []);

  /** Plain error text; a 401 also raises the page-level sign-in notice. */
  const failed = useCallback((err: unknown, fallback: string): string => {
    if (needsAdminToken(err)) setAdminNeeded(true);
    return vaultErrorText(err, fallback);
  }, []);

  // Key list and catalog. Retried by the error card's button.
  useEffect(() => {
    const ac = new AbortController();
    setLoadError(null);
    setKeysLocked(false);
    void (async () => {
      try {
        const rows = await listKeys(ac.signal);
        if (!ac.signal.aborted) setKeys(rows);
      } catch (err) {
        if (ac.signal.aborted || wasAborted(err)) return;
        if (needsAdminToken(err)) {
          setAdminNeeded(true);
          setKeysLocked(true);
          return;
        }
        setLoadError(
          failed(
            err,
            "Could not load your keys. Check that OpenVault is running, then try again.",
          ),
        );
      }
    })();
    void (async () => {
      try {
        const catalog = await listProviders(ac.signal);
        if (!ac.signal.aborted) setProviders(catalog);
      } catch (err) {
        if (ac.signal.aborted || wasAborted(err)) return;
        setPageNotice({
          tone: "error",
          text: "Could not load the list of providers, so new keys cannot be added. Reload the page to try again.",
        });
      }
    })();
    return () => ac.abort();
  }, [reloadTick, failed]);

  // One-time extras: seal state fallback, keys found on this computer, coverage.
  useEffect(() => {
    const ac = new AbortController();
    void (async () => {
      // VaultSealBar reports the seal state, but if its own fetch fails it
      // never does, and Add key would stay disabled with no reason.
      try {
        const st = await fetchVaultStatus(ac.signal);
        if (!ac.signal.aborted && !sealReported.current) setSealState(st.sealed);
      } catch {
        /* VaultSealBar shows its own message */
      }
    })();
    void (async () => {
      // Count only. Moving changes custody, so it waits for a click and a confirm.
      try {
        const found = await listSitePasswordHops(ac.signal);
        if (!ac.signal.aborted) setSitePasswordHops(found.count);
      } catch {
        /* older API: the key list still hides SITE_* rows in the browser */
      }
    })();
    void (async () => {
      // Read-only and masked, so safe to run unprompted. Nothing is saved
      // without a click.
      try {
        const found = await scanEnv(ac.signal);
        if (!ac.signal.aborted) setEnvCandidates(found.filter((c) => c.known));
      } catch (err) {
        if (!ac.signal.aborted && needsAdminToken(err)) setAdminNeeded(true);
      }
    })();
    void (async () => {
      try {
        const cov = await fetchCoverage(ac.signal);
        if (!ac.signal.aborted) setCoverage(cov);
      } catch {
        /* the free backup hint is optional */
      }
    })();
    return () => ac.abort();
  }, [signInRound]);

  useEffect(() => {
    setPendingRegister(readRegisterIntent());
  }, [addOpen]);

  // Health history: fetched when the set of active keys changes, not after
  // every action. A 401 means this browser is not signed in; stop asking.
  const activeIdsSig = useMemo(
    () =>
      (keys ?? [])
        .filter(isActive)
        .slice(0, 40)
        .map((k) => k.id)
        .join(","),
    [keys],
  );

  useEffect(() => {
    if (!activeIdsSig || healthBlocked) return;
    const ids = activeIdsSig.split(",");
    const ac = new AbortController();
    void (async () => {
      const next: Record<string, KeyHealth> = {};
      try {
        next[ids[0]] = await fetchKeyHealth(ids[0], "24h", ac.signal);
      } catch (err) {
        if (ac.signal.aborted) return;
        if (needsAdminToken(err)) {
          setHealthBlocked(true);
          setAdminNeeded(true);
          return;
        }
      }
      const rest = await Promise.all(
        ids.slice(1).map(async (id) => {
          try {
            return [id, await fetchKeyHealth(id, "24h", ac.signal)] as const;
          } catch {
            return null;
          }
        }),
      );
      if (ac.signal.aborted) return;
      for (const row of rest) if (row) next[row[0]] = row[1];
      setHealthById(next);
    })();
    return () => ac.abort();
  }, [activeIdsSig, healthBlocked]);

  const refreshHealth = useCallback(
    (id: string) => {
      if (healthBlocked) return;
      fetchKeyHealth(id, "24h")
        .then((h) => setHealthById((m) => ({ ...m, [id]: h })))
        .catch(() => undefined);
    },
    [healthBlocked],
  );

  /* -- Revealed secrets: one timer each, gone on lock or unmount -------- */

  const hide = useCallback((id: string) => {
    const t = revealTimers.current.get(id);
    if (t !== undefined) window.clearTimeout(t);
    revealTimers.current.delete(id);
    setRevealed((r) => {
      if (!(id in r)) return r;
      const next = { ...r };
      delete next[id];
      return next;
    });
  }, []);

  const hideAll = useCallback(() => {
    for (const t of revealTimers.current.values()) window.clearTimeout(t);
    revealTimers.current.clear();
    setRevealed({});
  }, []);

  useEffect(() => {
    if (vaultSealed) hideAll();
  }, [vaultSealed, hideAll]);

  useEffect(
    () => () => {
      hideAll();
      if (toastTimer.current !== null) window.clearTimeout(toastTimer.current);
    },
    [hideAll],
  );

  async function toggleReveal(key: KeyRow) {
    if (revealed[key.id]) {
      hide(key.id);
      return;
    }
    setBusy(`reveal:${key.id}`);
    noteFor(key.id, null);
    try {
      const { secret } = await revealSecret(key.id);
      const old = revealTimers.current.get(key.id);
      if (old !== undefined) window.clearTimeout(old);
      revealTimers.current.set(
        key.id,
        window.setTimeout(() => hide(key.id), REVEAL_TTL_MS),
      );
      setRevealed((r) => ({ ...r, [key.id]: secret }));
    } catch (err) {
      noteFor(key.id, { tone: "error", text: failed(err, "Could not show this key.") });
    } finally {
      setBusy(null);
    }
  }

  async function copyRevealed(key: KeyRow) {
    const value = revealed[key.id];
    if (!value) return;
    try {
      await navigator.clipboard.writeText(value);
      noteFor(key.id, { tone: "ok", text: "Copied." });
    } catch {
      noteFor(key.id, {
        tone: "error",
        text: "The browser blocked copying. Select the key and copy it yourself.",
      });
    }
  }

  /* -- Actions ------------------------------------------------------------ */

  function openAdd(secret?: string) {
    setClipSecret(secret ?? null);
    setPendingRegister(readRegisterIntent());
    setAddOpen(true);
  }

  function startRegister(providerId: string, providerName: string, registerUrl: string) {
    rememberRegisterIntent({ providerId, providerName, registerUrl });
    setPendingRegister(readRegisterIntent());
    router.push(`/tool/register?provider=${encodeURIComponent(providerId)}`);
  }

  /** Run the first test on a key that was just saved, and say how it went. */
  async function testAfterSave(id: string, savedWord: string) {
    noteFor(id, { tone: "info", text: `${savedWord}. Testing it now…` });
    try {
      const result = await precheckKey(id);
      const word = (PRECHECK_BADGE[result.status] ?? PRECHECK_BADGE.unknown).label.toLowerCase();
      noteFor(id, {
        tone: result.status === "ok" ? "ok" : "error",
        text: result.status === "ok" ? `${savedWord} and tested: working.` : `${savedWord}. Test result: ${word}.`,
      });
      await refreshList().catch(() => undefined);
      refreshHealth(id);
    } catch (err) {
      if (needsAdminToken(err)) {
        setAdminNeeded(true);
        noteFor(id, {
          tone: "info",
          text: `${savedWord}. It was not tested, because this browser is not signed in.`,
        });
        return;
      }
      noteFor(id, {
        tone: "info",
        text: `${savedWord}. The test could not run: ${vaultErrorText(err, "try Test again later.")}`,
      });
    }
  }

  async function onKeySaved(created: KeyRow) {
    setClipSecret(null);
    showToast({
      tone: "ok",
      text: `Saved ${created.label}.`,
      link: { href: "/freeroute", label: "Use it in FreeRoute" },
    });
    try {
      await refreshList();
    } catch (err) {
      setPageNotice({
        tone: "error",
        text: `The key was saved, but the list could not be refreshed. ${vaultErrorText(err, "Reload the page.")}`,
      });
    }
    await testAfterSave(created.id, "Saved");
  }

  async function testOne(key: KeyRow) {
    setBusy(`key:${key.id}`);
    noteFor(key.id, null);
    try {
      const result = await precheckKey(key.id);
      const word = (PRECHECK_BADGE[result.status] ?? PRECHECK_BADGE.unknown).label.toLowerCase();
      noteFor(key.id, {
        tone: result.status === "ok" ? "ok" : "error",
        text: `Tested just now: ${word}.`,
      });
      await refreshList().catch(() => undefined);
      refreshHealth(key.id);
    } catch (err) {
      noteFor(key.id, { tone: "error", text: failed(err, "Could not test this key.") });
    } finally {
      setBusy(null);
    }
  }

  async function testAll() {
    setBusy("all");
    setPageNotice({ tone: "info", text: "Testing every key. This can take a minute…" });
    try {
      await precheckAll();
      await refreshList();
      setPageNotice({ tone: "ok", text: "Tested every key. Each row shows its result." });
    } catch (err) {
      setPageNotice({ tone: "error", text: failed(err, "Could not test the keys.") });
    } finally {
      setBusy(null);
    }
  }

  async function rowAction(
    key: KeyRow,
    action: () => Promise<unknown>,
    done: string,
    fallback: string,
  ) {
    setBusy(`key:${key.id}`);
    noteFor(key.id, null);
    hide(key.id);
    try {
      await action();
      showToast({ tone: "ok", text: done });
      await refreshList().catch(() => undefined);
    } catch (err) {
      noteFor(key.id, { tone: "error", text: failed(err, fallback) });
    } finally {
      setBusy(null);
    }
  }

  async function confirmAction() {
    if (!confirm) return;
    const { kind, key } = confirm;
    setConfirm(null);
    if (kind === "delete") {
      await rowAction(key, () => deleteKey(key.id), `Deleted ${key.label}.`, "Could not delete this key.");
    } else {
      await rowAction(
        key,
        () => revokeKey(key.id),
        `Retired ${key.label}. It is kept under Old keys.`,
        "Could not retire this key.",
      );
    }
  }

  async function submitRotate() {
    if (!rotateTarget || !rotateValue.trim()) return;
    const key = rotateTarget;
    setBusy("rotate");
    setRotateError("");
    try {
      const created = await rotateKey(key.id, rotateValue.trim());
      hide(key.id);
      setRotateTarget(null);
      setRotateValue("");
      showToast({ tone: "ok", text: `Replaced ${key.label}. The old key is kept under Old keys.` });
      await refreshList().catch(() => undefined);
      setBusy(null);
      await testAfterSave(created.id, "Replaced");
    } catch (err) {
      setRotateError(failed(err, "Could not replace the key."));
      setBusy(null);
    }
  }

  async function importEnv() {
    setBusy("env");
    setPageNotice(null);
    try {
      const res = await ingestEnv(false);
      setEnvCandidates([]);
      await refreshList().catch(() => undefined);
      const n = res.imported ?? 0;
      const saved = `Saved ${plural(n, "key", "keys")} from this computer`;
      setPageNotice({ tone: "info", text: `${saved}. Testing them now…` });
      try {
        await precheckAll();
        await refreshList().catch(() => undefined);
        setPageNotice({ tone: "ok", text: `${saved} and tested them. Each row shows its result.` });
      } catch (err) {
        setPageNotice({
          tone: "info",
          text: needsAdminToken(err)
            ? `${saved}. They were not tested, because this browser is not signed in.`
            : `${saved}. The test could not run: ${vaultErrorText(err, "try Test all keys later.")}`,
        });
        if (needsAdminToken(err)) setAdminNeeded(true);
      }
    } catch (err) {
      setPageNotice({
        tone: "error",
        text: failed(err, "Could not save the keys found on this computer."),
      });
    } finally {
      setBusy(null);
    }
  }

  async function moveSitePasswords() {
    // Moving changes where the passwords live, so it always asks first.
    const ok = window.confirm(
      `Move ${plural(sitePasswordHops, "password", "passwords")} to Passwords? ` +
        "If a different password already has the same name, that one stays where it is.",
    );
    if (!ok) return;
    setBusy("site-passwords");
    setPageNotice(null);
    try {
      const result = await migrateSitePasswords();
      const moved = result.migrated ?? 0;
      const kept = result.conflicts ?? 0;
      try {
        setSitePasswordHops((await listSitePasswordHops()).count);
      } catch {
        setSitePasswordHops(0);
      }
      await refreshList().catch(() => undefined);
      setPageNotice({
        tone: "ok",
        text: kept
          ? `Moved ${plural(moved, "password", "passwords")} to Passwords. ${plural(kept, "was", "were")} kept where ${kept === 1 ? "it was" : "they were"}: a different password already has that name.`
          : `Moved ${plural(moved, "password", "passwords")} to Passwords.`,
      });
    } catch (err) {
      setPageNotice({ tone: "error", text: failed(err, "Could not move the passwords.") });
    } finally {
      setBusy(null);
    }
  }

  function scrollToKey(key: KeyRow) {
    setCollapsed((c) => ({ ...c, [groupOf(key)]: false }));
    window.setTimeout(() => {
      document
        .getElementById(`vault-key-${key.id}`)
        ?.scrollIntoView({ behavior: "smooth", block: "center" });
    }, 50);
  }

  /* -- Derived ------------------------------------------------------------ */

  const savableIds = useMemo(() => new Set(providers.map((p) => p.id)), [providers]);
  const providerNames = useMemo(() => {
    const m = new Map<string, string>();
    for (const p of providers) m.set(p.id, p.name);
    return m;
  }, [providers]);
  const nameOf = useCallback(
    (id: string) => providerDisplayName(id, providerNames),
    [providerNames],
  );

  const grouped = useMemo(() => {
    const groups: Partial<Record<GroupId, KeyRow[]>> = {};
    for (const key of keys ?? []) (groups[groupOf(key)] ||= []).push(key);
    for (const rows of Object.values(groups)) {
      rows?.sort((a, b) => a.priority - b.priority || a.label.localeCompare(b.label));
    }
    return groups;
  }, [keys]);

  const activeKeys = (keys ?? []).filter(isActive);
  const working = activeKeys.filter((k) => k.enabled && k.precheck_status === "ok").length;
  const failing = activeKeys.filter(needsAttention);
  const hasFreeFallback = activeKeys.some(
    (k) =>
      k.enabled &&
      (k.role === "free" ||
        k.role === "cheap" ||
        ["groq", "google", "openrouter", "ollama"].includes(k.provider)),
  );
  const freeSuggest =
    coverage?.free_or_local_catalog?.find((p) => p.tier === "free" || p.tier === "freemium") ??
    null;
  const envNames = Array.from(new Set(envCandidates.map((c) => nameOf(c.provider))));

  /* -- Render ------------------------------------------------------------- */

  return (
    <PageContainer>
      <PageHeader
        title="Vault"
        description="Your saved API keys. Add a key, check that it works, or remove one you no longer use."
      />

      <VaultSealBar
        onStatus={(st) => {
          sealReported.current = true;
          setSealState(st.sealed);
        }}
        pageShowsSignIn={showSignIn}
      />

      {showSignIn ? (
        <AdminRequiredNotice
          title="Sign in this browser to see your keys"
          message="Your keys, passwords and cards show here once this browser is signed in. You sign in once and it lasts 30 days."
          className="mb-5"
          onSignedIn={() => {
            setAdminNeeded(false);
            setHealthBlocked(false);
            setReloadTick((n) => n + 1);
            setSignInRound((n) => n + 1);
            session.refresh();
          }}
        />
      ) : null}

      {keysLocked ? (
        <div
          data-glass
          className="mb-5 rounded-2xl border border-dashed border-border bg-card p-6 text-center"
        >
          <p className="text-sm text-muted-foreground">
            Your keys show here once this browser is signed in.
          </p>
        </div>
      ) : loadError ? (
        <div
          data-glass
          role="alert"
          className="mb-5 flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-destructive/40 bg-destructive/10 p-4"
        >
          <p className="min-w-0 flex-1 text-sm text-destructive">{loadError}</p>
          <Button variant="outline" size="sm" onClick={() => setReloadTick((n) => n + 1)}>
            Try again
          </Button>
        </div>
      ) : keys === null ? (
        <div
          data-glass
          aria-busy
          className="mb-5 space-y-3 rounded-2xl border border-border bg-card p-4"
        >
          <p className="text-sm text-muted-foreground">Loading your keys…</p>
          <div className="h-3 w-2/3 animate-pulse rounded bg-muted" />
          <div className="h-3 w-1/2 animate-pulse rounded bg-muted" />
          <div className="h-3 w-3/5 animate-pulse rounded bg-muted" />
        </div>
      ) : keys.length === 0 ? (
        <div className="mb-5 space-y-4">
          <ClipDropZone
            hero
            onSecret={openAdd}
            ignoreSecret={clipSecret}
            knownProviderIds={savableIds}
            providerNames={providerNames}
            disabled={vaultSealed}
            disabledHint={sealState === null ? "Checking the vault…" : undefined}
          />
          <div className="flex flex-col items-center gap-2">
            <Button onClick={() => openAdd()} disabled={vaultSealed || providers.length === 0}>
              <Plus aria-hidden />
              Add a key by hand
            </Button>
            {pendingRegister ? (
              <p className="text-center text-xs text-muted-foreground">
                Copy your new {pendingRegister.providerName} key from the sign-up page, then
                paste it here.
              </p>
            ) : null}
          </div>
        </div>
      ) : (
        <div data-glass className="mb-5 space-y-3 rounded-2xl border border-border bg-card p-4">
          <div className="flex flex-wrap items-center gap-2">
            <Button onClick={() => openAdd()} disabled={vaultSealed || providers.length === 0}>
              <Plus aria-hidden />
              Add key
            </Button>
            <Button
              variant="outline"
              onClick={() => void testAll()}
              disabled={busy === "all" || activeKeys.length === 0 || vaultSealed}
            >
              {busy === "all" ? "Testing…" : "Test all keys"}
            </Button>
            <div className="flex w-full flex-wrap gap-2 text-xs sm:ml-auto sm:w-auto">
              <span className="rounded-full border border-border px-2.5 py-1 text-muted-foreground">
                {plural(activeKeys.length, "key", "keys")}
              </span>
              {working > 0 ? (
                <span className="rounded-full border border-success-border bg-success-bg px-2.5 py-1 text-success">
                  {working.toLocaleString()} working
                </span>
              ) : null}
              {failing.length > 0 ? (
                <button
                  type="button"
                  onClick={() => scrollToKey(failing[0])}
                  className="rounded-full border border-destructive/40 bg-destructive/10 px-2.5 py-1 text-destructive hover:bg-destructive/15"
                >
                  {failing.length === 1
                    ? "1 key needs attention"
                    : `${failing.length.toLocaleString()} keys need attention`}
                </button>
              ) : null}
            </div>
          </div>
          {sealState === true ? (
            <p className="text-xs text-muted-foreground">Unlock the vault above to add keys.</p>
          ) : null}
          <ClipDropZone
            onSecret={openAdd}
            ignoreSecret={clipSecret}
            knownProviderIds={savableIds}
            providerNames={providerNames}
            disabled={vaultSealed}
            disabledHint={sealState === null ? "Checking the vault…" : undefined}
          />
        </div>
      )}

      {pageNotice ? <NoticeLine notice={pageNotice} className="mb-4" /> : null}

      {envCandidates.length > 0 ? (
        <div
          data-glass
          className="mb-5 flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-info-border bg-info-bg p-4"
        >
          <div className="min-w-0">
            <p className="text-sm font-medium text-foreground">
              We found {plural(envCandidates.length, "key", "keys")} on this computer
            </p>
            <p className="mt-0.5 text-sm text-muted-foreground">{envNames.join(", ")}</p>
          </div>
          <Button onClick={() => void importEnv()} disabled={busy === "env" || vaultSealed}>
            {busy === "env" ? "Saving…" : "Save these keys"}
          </Button>
        </div>
      ) : null}

      {sitePasswordHops > 0 ? (
        <div
          data-glass
          className="mb-5 flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-info-border bg-info-bg p-4"
        >
          <div className="min-w-0">
            <p className="text-sm font-medium text-foreground">
              {plural(
                sitePasswordHops,
                "website password is saved as a key",
                "website passwords are saved as keys",
              )}
            </p>
            <p className="mt-0.5 text-sm text-muted-foreground">
              They belong under Passwords below. Moving them keeps them encrypted.
            </p>
          </div>
          <Button
            onClick={() => void moveSitePasswords()}
            disabled={busy === "site-passwords" || vaultSealed}
            title={vaultSealed ? "Unlock the vault first" : undefined}
          >
            {busy === "site-passwords" ? "Moving…" : "Move to Passwords"}
          </Button>
        </div>
      ) : null}

      <div className="space-y-3">
        {GROUP_ORDER.filter((g) => (grouped[g] ?? []).length > 0).map((group) => {
          const rows = grouped[group] ?? [];
          const isCollapsed = collapsed[group] ?? group === "old";
          const groupOk = rows.filter((r) => r.enabled && r.precheck_status === "ok").length;
          const info = GROUP_INFO[group];
          return (
            <section key={group} data-glass className="rounded-2xl border border-border bg-card">
              <button
                type="button"
                onClick={() => setCollapsed((c) => ({ ...c, [group]: !isCollapsed }))}
                className={`flex w-full flex-wrap items-center gap-x-3 gap-y-1 px-4 py-3 text-left hover:bg-accent/40 ${
                  isCollapsed ? "rounded-2xl" : "rounded-t-2xl"
                }`}
                aria-expanded={!isCollapsed}
              >
                <span
                  aria-hidden
                  className={`text-muted-foreground transition-transform ${isCollapsed ? "" : "rotate-90"}`}
                >
                  ›
                </span>
                <span className="text-sm font-semibold text-foreground">{info.name}</span>
                <span className="text-xs text-muted-foreground">{info.blurb}</span>
                <span className="ml-auto text-xs text-muted-foreground">
                  {group === "old"
                    ? plural(rows.length, "key", "keys")
                    : `${groupOk} of ${rows.length} working`}
                </span>
              </button>

              {!isCollapsed ? (
                <ul>
                  {rows.map((key) => (
                    <KeyRowItem
                      key={key.id}
                      row={key}
                      providerName={nameOf(key.provider)}
                      revealedValue={revealed[key.id]}
                      notice={rowNotice[key.id]}
                      health={healthById[key.id]}
                      busy={busy}
                      sealed={vaultSealed}
                      onTest={() => void testOne(key)}
                      onReveal={() => void toggleReveal(key)}
                      onCopy={() => void copyRevealed(key)}
                      onRole={(role) =>
                        void rowAction(
                          key,
                          () => updateKey(key.id, { role }),
                          `${key.label} is now a ${KEY_ROLE_INFO[role].name.toLowerCase()} key.`,
                          "Could not change the role.",
                        )
                      }
                      onToggleEnabled={() =>
                        void rowAction(
                          key,
                          () => updateKey(key.id, { enabled: !key.enabled }),
                          key.enabled
                            ? `Turned off ${key.label}. OpenVault will not use it until you turn it back on.`
                            : `Turned on ${key.label}.`,
                          key.enabled ? "Could not turn this key off." : "Could not turn this key on.",
                        )
                      }
                      onReplace={() => {
                        setRotateValue("");
                        setRotateError("");
                        setRotateTarget(key);
                      }}
                      onRetire={() => setConfirm({ kind: "retire", key })}
                      onDelete={() => setConfirm({ kind: "delete", key })}
                    />
                  ))}
                </ul>
              ) : null}
            </section>
          );
        })}
      </div>

      {keys !== null && !hasFreeFallback && freeSuggest ? (
        <div
          data-glass
          className="mt-5 flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-warning-border bg-warning-bg p-4"
        >
          <div className="min-w-0">
            <p className="text-sm font-medium text-foreground">No free backup key yet</p>
            <p className="mt-0.5 text-sm text-muted-foreground">
              Add a free {freeSuggest.name} key so chat keeps working when your paid keys fail.
            </p>
          </div>
          {freeSuggest.register_url ? (
            <Button
              variant="outline"
              size="sm"
              onClick={() =>
                startRegister(freeSuggest.id, freeSuggest.name, freeSuggest.register_url as string)
              }
            >
              Get a free {freeSuggest.name} key
            </Button>
          ) : null}
        </div>
      ) : null}

      <details data-glass className="group mt-6 rounded-2xl border border-border bg-card">
        <summary className="flex cursor-pointer list-none items-start gap-3 rounded-2xl px-4 py-3 hover:bg-accent/40 [&::-webkit-details-marker]:hidden">
          <span aria-hidden className="mt-0.5 text-muted-foreground transition-transform group-open:rotate-90">
            ›
          </span>
          <span className="min-w-0">
            <span className="block text-sm font-medium text-foreground">
              Import keys from a .env file
            </span>
            <span className="mt-0.5 block text-xs text-muted-foreground">
              Paste the contents of a .env file. We find the keys we recognise, show them hidden,
              and save them when you click Save.
            </span>
          </span>
        </summary>
        <div className="border-t border-border p-4">
          <EnvTextImport
            disabled={vaultSealed}
            disabledHint={sealState === null ? "Checking the vault…" : undefined}
            existingKeys={keys ?? []}
            onImported={() => {
              void refreshList().catch(() => undefined);
            }}
          />
        </div>
      </details>

      <SecretsPanel key={signInRound} sealed={sealState} adminNoticeAbove={showSignIn} />

      <AddKeyDialog
        isOpen={addOpen}
        onClose={() => {
          setAddOpen(false);
          setClipSecret(null);
        }}
        providers={providers}
        initialSecret={clipSecret}
        pendingRegister={pendingRegister}
        onStored={onKeySaved}
      />

      <Modal
        isOpen={rotateTarget != null}
        onClose={() => setRotateTarget(null)}
        maxWidth="30rem"
        minWidth="min(22rem, 92vw)"
      >
        {rotateTarget ? (
          <form
            className="space-y-4 p-1"
            onSubmit={(e) => {
              e.preventDefault();
              if (busy !== "rotate") void submitRotate();
            }}
          >
            <div>
              <h3 className="text-base font-semibold text-foreground">
                Replace {rotateTarget.label}
              </h3>
              <p className="mt-1 text-sm text-muted-foreground">
                Paste the new key from{" "}
                {providerInSentence(rotateTarget.provider, nameOf(rotateTarget.provider))}.
                OpenVault switches to it and keeps the old key under Old keys.
              </p>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="vault-rotate-secret">New key</Label>
              <Input
                id="vault-rotate-secret"
                type="password"
                autoFocus
                autoComplete="off"
                spellCheck={false}
                placeholder="Paste the new key here"
                value={rotateValue}
                onChange={(e) => setRotateValue(e.target.value)}
              />
            </div>
            {rotateError ? (
              <p role="alert" className="text-sm text-destructive">
                {rotateError}
              </p>
            ) : null}
            <div className="flex justify-end gap-2">
              <Button type="button" variant="ghost" onClick={() => setRotateTarget(null)}>
                Cancel
              </Button>
              <Button type="submit" disabled={busy === "rotate" || !rotateValue.trim()}>
                {busy === "rotate" ? "Replacing…" : "Replace key"}
              </Button>
            </div>
          </form>
        ) : null}
      </Modal>

      <Modal
        isOpen={confirm != null}
        onClose={() => setConfirm(null)}
        maxWidth="28rem"
        minWidth="min(20rem, 92vw)"
      >
        {confirm ? (
          <div className="space-y-4 p-1">
            <h3 className="text-base font-semibold text-foreground">
              {confirm.kind === "delete" ? `Delete ${confirm.key.label}?` : `Retire ${confirm.key.label}?`}
            </h3>
            <p className="text-sm text-muted-foreground">
              {confirm.kind === "delete"
                ? "This removes the key from OpenVault for good. You cannot undo this."
                : "OpenVault stops using this key and keeps it under Old keys as a record. You cannot undo this."}{" "}
              The key itself keeps working at{" "}
              {providerInSentence(confirm.key.provider, nameOf(confirm.key.provider))} until you
              delete it on their website.
            </p>
            <div className="flex justify-end gap-2">
              <Button variant="ghost" onClick={() => setConfirm(null)}>
                Cancel
              </Button>
              <Button
                variant={confirm.kind === "delete" ? "destructive" : "default"}
                onClick={() => void confirmAction()}
              >
                {confirm.kind === "delete" ? "Delete key" : "Retire key"}
              </Button>
            </div>
          </div>
        ) : null}
      </Modal>

      {toast ? (
        <div className="pointer-events-none fixed inset-x-4 bottom-4 z-50 flex justify-center">
          <div
            data-glass
            className="pointer-events-auto w-full max-w-md rounded-xl border border-border bg-card px-4 py-3 shadow-lg"
          >
            <NoticeLine notice={toast} />
          </div>
        </div>
      ) : null}
    </PageContainer>
  );
}

function KeyRowItem({
  row,
  providerName,
  revealedValue,
  notice,
  health,
  busy,
  sealed,
  onTest,
  onReveal,
  onCopy,
  onRole,
  onToggleEnabled,
  onReplace,
  onRetire,
  onDelete,
}: {
  row: KeyRow;
  providerName: string;
  revealedValue?: string;
  notice?: Notice;
  health?: KeyHealth;
  busy: string | null;
  sealed: boolean;
  onTest: () => void;
  onReveal: () => void;
  onCopy: () => void;
  onRole: (role: KeyRole) => void;
  onToggleEnabled: () => void;
  onReplace: () => void;
  onRetire: () => void;
  onDelete: () => void;
}) {
  const active = isActive(row);
  const rowBusy = busy === `key:${row.id}`;
  const revealBusy = busy === `reveal:${row.id}`;
  const problem = problemText(row, providerName);
  const added = formatDate(row.created_at);
  const tested = formatDate(row.last_precheck_at);
  const knownRole = (KEY_ROLES as readonly string[]).includes(row.role);

  const menu: MenuAction[] = active
    ? [
        { id: "replace", label: "Replace key…", disabled: sealed || rowBusy, onClick: onReplace },
        {
          id: "toggle",
          label: row.enabled ? "Turn off" : "Turn on",
          disabled: sealed || rowBusy,
          onClick: onToggleEnabled,
        },
        { id: "retire", label: "Retire…", disabled: sealed || rowBusy, onClick: onRetire },
        {
          id: "delete",
          label: "Delete…",
          variant: "danger",
          disabled: sealed || rowBusy,
          onClick: onDelete,
        },
      ]
    : [
        {
          id: "delete",
          label: "Delete…",
          variant: "danger",
          disabled: sealed || rowBusy,
          onClick: onDelete,
        },
      ];

  return (
    <li id={`vault-key-${row.id}`} className="border-t border-border px-4 py-3">
      <div className="flex flex-wrap items-start gap-x-3 gap-y-2">
        <div className="min-w-0 flex-1 basis-56">
          <div className="flex flex-wrap items-center gap-2">
            <p className="break-words text-sm font-medium text-foreground">{row.label}</p>
            <StatusBadge badge={badgeFor(row)} />
          </div>
          <p className="mt-0.5 text-xs text-muted-foreground">
            {providerName}
            {added ? ` · Added ${added}` : ""}
          </p>

          {revealedValue ? (
            <div className="mt-2 rounded-lg border border-border bg-background px-2.5 py-1.5">
              <p className="break-all font-mono text-xs text-foreground">{revealedValue}</p>
              <div className="mt-1 flex flex-wrap items-center gap-2 text-[11px] text-muted-foreground">
                <button
                  type="button"
                  className="font-medium text-foreground underline-offset-2 hover:underline"
                  onClick={onCopy}
                >
                  Copy
                </button>
                <span>Hidden again in 15 seconds.</span>
              </div>
            </div>
          ) : (
            <p className="mt-0.5 break-all font-mono text-xs text-muted-foreground">
              {row.masked_secret || "••••••••"}
            </p>
          )}

          {problem ? (
            <p className={`mt-1 text-xs ${TONE_CLASS[problem.tone]}`}>{problem.text}</p>
          ) : null}

          {health && health.samples.length > 0 ? (
            <KeyHealthSpark
              samples={health.samples}
              uptimePct={health.uptime_pct}
              p95Ms={health.p95_latency_ms}
            />
          ) : null}

          {notice ? <NoticeLine notice={notice} className="mt-1.5" small /> : null}

          <details className="mt-1.5 text-[11px] text-muted-foreground">
            <summary className="w-fit cursor-pointer select-none">Technical details</summary>
            <dl className="mt-1 grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5 break-all">
              <dt>Provider</dt>
              <dd>{row.provider}</dd>
              <dt>Key id</dt>
              <dd className="font-mono">{row.id}</dd>
              <dt>Role</dt>
              <dd>{row.role}</dd>
              {row.base_url ? (
                <>
                  <dt>Address</dt>
                  <dd>{row.base_url}</dd>
                </>
              ) : null}
              {tested ? (
                <>
                  <dt>Last test</dt>
                  <dd>{tested}</dd>
                </>
              ) : null}
              {row.last_latency_ms != null ? (
                <>
                  <dt>Answer time</dt>
                  <dd>{Math.round(row.last_latency_ms)} ms</dd>
                </>
              ) : null}
              {row.last_error ? (
                <>
                  <dt>Last message</dt>
                  <dd>{row.last_error}</dd>
                </>
              ) : null}
            </dl>
          </details>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          {active ? (
            <select
              aria-label={`Role for ${row.label}`}
              className="h-8 rounded-md border border-input bg-background px-2 text-xs text-foreground"
              value={knownRole ? row.role : "__other"}
              onChange={(e) => {
                if (e.target.value !== "__other") onRole(e.target.value as KeyRole);
              }}
              disabled={rowBusy || sealed}
            >
              {!knownRole ? (
                <option value="__other" disabled>
                  Other
                </option>
              ) : null}
              {KEY_ROLES.map((r) => (
                <option key={r} value={r}>
                  {KEY_ROLE_INFO[r].name}
                </option>
              ))}
            </select>
          ) : null}
          {active && row.enabled ? (
            <Button variant="outline" size="sm" disabled={rowBusy || sealed} onClick={onTest}>
              {rowBusy ? "Working…" : "Test"}
            </Button>
          ) : null}
          <Button variant="ghost" size="sm" disabled={revealBusy || sealed} onClick={onReveal}>
            {revealBusy ? "Showing…" : revealedValue ? "Hide" : "Show"}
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
      </div>
    </li>
  );
}
