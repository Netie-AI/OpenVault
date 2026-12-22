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
 *
 * Each key row is two lines: name, badge, one action picked from its state
 * (Test, Turn on, or Replace for a rejected key) and More; then provider and
 * masked key. Health history and wire values open from More > Details.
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
import { StatusBadge, type StatusTone } from "@/components/ui/StatusBadge";
import { TechnicalDetails } from "@/components/shared/TechnicalDetails";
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
import { AddKeyDialog } from "../AddKeyDialog";

const REVEAL_TTL_MS = 15_000;
const TOAST_MS = 6_000;

type Tone = "ok" | "error" | "info";
type Notice = { tone: Tone; text: string; link?: { href: string; label: string } };
type Badge = { label: string; tone: StatusTone };
type GroupId = KeyRole | "other" | "old";
/** What a row is doing right now; the busy key is `row:<id>:<kind>`. */
type RowKind = "test" | "reveal" | "role" | "toggle" | "retire" | "delete";

const GROUP_ORDER: readonly GroupId[] = [...KEY_ROLES, "other", "old"];

const GROUP_INFO: Record<GroupId, { name: string; blurb: string }> = {
  ...KEY_ROLE_INFO,
  other: { name: "Other", blurb: "Unknown role" },
  old: { name: "Old keys", blurb: "Not in use" },
};

const ROW_BUSY_TEXT: Record<RowKind, string> = {
  test: "Testing…",
  reveal: "Showing…",
  role: "Moving…",
  toggle: "Saving…",
  retire: "Retiring…",
  delete: "Deleting…",
};

const TONE_CLASS: Record<Tone, string> = {
  ok: "text-success",
  error: "text-destructive",
  info: "text-muted-foreground",
};

const PRECHECK_BADGE: Record<PrecheckStatus, Badge> = {
  ok: { label: "Working", tone: "success" },
  auth_fail: { label: "Rejected", tone: "danger" },
  rate_limit: { label: "Limit reached", tone: "warning" },
  timeout: { label: "No answer", tone: "warning" },
  error: { label: "Unreachable", tone: "warning" },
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
  if (isProbeMismatch(key)) return { label: "Check model", tone: "warning" };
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
      return { tone: "error", text: `${Who} rejected this key. Replace it with a new one.` };
    case "rate_limit":
      return { tone: "info", text: `${Who} says this key hit its limit. Try again later.` };
    case "timeout":
      return { tone: "info", text: `${Who} did not answer. Test again soon.` };
    case "error":
      return { tone: "error", text: `Could not reach ${who}. Check your connection, then test again.` };
    case "ok":
      return isProbeMismatch(key)
        ? { tone: "info", text: "The key works, but the test reply was unexpected." }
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
  // Every running action, so one row finishing never clears another's busy state.
  const [busyTags, setBusyTags] = useState<ReadonlySet<string>>(() => new Set());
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

  const startBusy = useCallback((tag: string) => {
    setBusyTags((s) => new Set(s).add(tag));
  }, []);

  const endBusy = useCallback((tag: string) => {
    setBusyTags((s) => {
      if (!s.has(tag)) return s;
      const next = new Set(s);
      next.delete(tag);
      return next;
    });
  }, []);

  const isBusy = (tag: string): boolean => busyTags.has(tag);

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
          text: "Could not load providers, so keys cannot be added. Reload the page.",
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
    const tag = `row:${key.id}:reveal`;
    startBusy(tag);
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
      noteFor(key.id, { tone: "error", text: failed(err, "Could not show this key. Try again.") });
    } finally {
      endBusy(tag);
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
        text: "The browser blocked copying. Select the key and copy it.",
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
    noteFor(id, { tone: "info", text: `${savedWord}. Testing…` });
    try {
      const result = await precheckKey(id);
      const word = (PRECHECK_BADGE[result.status] ?? PRECHECK_BADGE.unknown).label.toLowerCase();
      noteFor(id, {
        tone: result.status === "ok" ? "ok" : "error",
        text: result.status === "ok" ? `${savedWord} and working.` : `${savedWord}. Test result: ${word}.`,
      });
      await refreshList().catch(() => undefined);
      refreshHealth(id);
    } catch (err) {
      if (needsAdminToken(err)) {
        setAdminNeeded(true);
        noteFor(id, { tone: "info", text: `${savedWord}. Sign in to test it.` });
        return;
      }
      noteFor(id, {
        tone: "info",
        text: `${savedWord}, but the test did not run. ${vaultErrorText(err, "Try Test later.")}`,
      });
    }
  }

  async function onKeySaved(created: KeyRow) {
    setClipSecret(null);
    showToast({
      tone: "ok",
      text: `Saved ${created.label}.`,
      link: { href: "/freeroute", label: "Open FreeRoute" },
    });
    try {
      await refreshList();
    } catch (err) {
      setPageNotice({
        tone: "error",
        text: `Saved, but the list did not refresh. ${vaultErrorText(err, "Reload the page.")}`,
      });
    }
    await testAfterSave(created.id, "Saved");
  }

  async function testOne(key: KeyRow) {
    const tag = `row:${key.id}:test`;
    startBusy(tag);
    noteFor(key.id, null);
    try {
      const result = await precheckKey(key.id);
      const word = (PRECHECK_BADGE[result.status] ?? PRECHECK_BADGE.unknown).label.toLowerCase();
      noteFor(key.id, {
        tone: result.status === "ok" ? "ok" : "error",
        text: result.status === "ok" ? "Test passed." : `Test failed: ${word}.`,
      });
      await refreshList().catch(() => undefined);
      refreshHealth(key.id);
    } catch (err) {
      noteFor(key.id, { tone: "error", text: failed(err, "Could not test this key. Try again.") });
    } finally {
      endBusy(tag);
    }
  }

  async function testAll() {
    startBusy("all");
    setPageNotice({ tone: "info", text: "Testing all keys…" });
    try {
      await precheckAll();
      await refreshList();
      setPageNotice({ tone: "ok", text: "Tested all keys." });
    } catch (err) {
      setPageNotice({ tone: "error", text: failed(err, "Could not test the keys. Try again.") });
    } finally {
      endBusy("all");
    }
  }

  async function rowAction(
    key: KeyRow,
    kind: RowKind,
    action: () => Promise<unknown>,
    done: string,
    fallback: string,
  ) {
    const tag = `row:${key.id}:${kind}`;
    startBusy(tag);
    noteFor(key.id, null);
    hide(key.id);
    try {
      await action();
      showToast({ tone: "ok", text: done });
      await refreshList().catch(() => undefined);
    } catch (err) {
      noteFor(key.id, { tone: "error", text: failed(err, fallback) });
    } finally {
      endBusy(tag);
    }
  }

  async function confirmAction() {
    if (!confirm) return;
    const { kind, key } = confirm;
    setConfirm(null);
    if (kind === "delete") {
      await rowAction(
        key,
        "delete",
        () => deleteKey(key.id),
        `Deleted ${key.label}.`,
        "Could not delete this key. Try again.",
      );
    } else {
      await rowAction(
        key,
        "retire",
        () => revokeKey(key.id),
        `Retired ${key.label}.`,
        "Could not retire this key. Try again.",
      );
    }
  }

  async function submitRotate() {
    if (!rotateTarget || !rotateValue.trim()) return;
    const key = rotateTarget;
    startBusy("rotate");
    setRotateError("");
    try {
      const created = await rotateKey(key.id, rotateValue.trim());
      hide(key.id);
      setRotateTarget(null);
      setRotateValue("");
      showToast({ tone: "ok", text: `Replaced ${key.label}.` });
      await refreshList().catch(() => undefined);
      endBusy("rotate");
      await testAfterSave(created.id, "Replaced");
    } catch (err) {
      setRotateError(failed(err, "Could not replace the key. Check it and try again."));
      endBusy("rotate");
    }
  }

  async function importEnv() {
    startBusy("env");
    setPageNotice(null);
    try {
      const res = await ingestEnv(false);
      setEnvCandidates([]);
      await refreshList().catch(() => undefined);
      const n = res.imported ?? 0;
      const saved = `Saved ${plural(n, "key", "keys")}`;
      setPageNotice({ tone: "info", text: `${saved}. Testing…` });
      try {
        await precheckAll();
        await refreshList().catch(() => undefined);
        setPageNotice({ tone: "ok", text: `${saved} and tested them.` });
      } catch (err) {
        setPageNotice({
          tone: "info",
          text: needsAdminToken(err)
            ? `${saved}. Sign in to test them.`
            : `${saved}, but the test did not run. ${vaultErrorText(err, "Try Test all later.")}`,
        });
        if (needsAdminToken(err)) setAdminNeeded(true);
      }
    } catch (err) {
      setPageNotice({
        tone: "error",
        text: failed(err, "Could not save the keys found on this computer. Try again."),
      });
    } finally {
      endBusy("env");
    }
  }

  async function moveSitePasswords() {
    // Moving changes where the passwords live, so it always asks first.
    const ok = window.confirm(
      `Move ${plural(sitePasswordHops, "password", "passwords")} to Passwords? ` +
        "If a different password already has the same name, that one stays where it is.",
    );
    if (!ok) return;
    startBusy("site-passwords");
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
      endBusy("site-passwords");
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

  // Why adding or changing keys is off. ClipDropZone shows it in place.
  const lockedReason =
    sealState === null
      ? "Checking the vault…"
      : sealState
        ? "Unlock the vault to add or change keys."
        : undefined;

  // Key counts ride in the vault status row instead of a row of their own.
  const sealSummary =
    activeKeys.length > 0 ? (
      <>
        <span className="text-xs font-normal text-muted-foreground">
          {working.toLocaleString()} of {plural(activeKeys.length, "key", "keys")} working
        </span>
        {failing.length > 0 ? (
          <button
            type="button"
            onClick={() => scrollToKey(failing[0])}
            className="inline-flex items-center rounded-full focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
          >
            <StatusBadge tone="danger" className="hover:opacity-80">
              {failing.length.toLocaleString()} need attention
            </StatusBadge>
          </button>
        ) : null}
      </>
    ) : null;

  function busyKindFor(id: string): RowKind | null {
    const prefix = `row:${id}:`;
    for (const tag of busyTags) {
      if (tag.startsWith(prefix)) return tag.slice(prefix.length) as RowKind;
    }
    return null;
  }

  /* -- Render ------------------------------------------------------------- */

  return (
    <PageContainer>
      <PageHeader
        title="All details"
        className="mb-5"
        actions={
          keys !== null ? (
            <>
              {activeKeys.length > 0 ? (
                <Button
                  variant="outline"
                  onClick={() => void testAll()}
                  disabled={isBusy("all") || vaultSealed}
                >
                  {isBusy("all") ? "Testing…" : "Test all"}
                </Button>
              ) : null}
              <Button
                variant={vaultSealed ? "outline" : "default"}
                onClick={() => openAdd()}
                disabled={vaultSealed || providers.length === 0}
              >
                <Plus aria-hidden />
                Add key
              </Button>
            </>
          ) : null
        }
      />

      <VaultSealBar
        onStatus={(st) => {
          sealReported.current = true;
          setSealState(st.sealed);
        }}
        pageShowsSignIn={showSignIn}
        summary={sealSummary}
      />

      {showSignIn ? (
        <AdminRequiredNotice
          title="Sign in to see your keys"
          message="You sign in once on this browser. It lasts 30 days."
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

      {keysLocked ? null : loadError ? (
        <div
          role="alert"
          className="mb-5 flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-destructive/40 bg-destructive/10 p-4"
        >
          <p className="min-w-0 flex-1 text-sm text-destructive">{loadError}</p>
          <Button variant="outline" size="sm" onClick={() => setReloadTick((n) => n + 1)}>
            Try again
          </Button>
        </div>
      ) : keys === null ? (
        <p aria-busy className="mb-5 text-sm text-muted-foreground">
          Loading your keys…
        </p>
      ) : keys.length === 0 ? (
        <div className="mb-5 space-y-2">
          <ClipDropZone
            hero
            onSecret={openAdd}
            ignoreSecret={clipSecret}
            knownProviderIds={savableIds}
            providerNames={providerNames}
            disabled={vaultSealed}
            disabledHint={lockedReason}
          />
          {pendingRegister ? (
            <p className="text-center text-xs text-muted-foreground">
              Copy your new {pendingRegister.providerName} key, then paste it here.
            </p>
          ) : null}
        </div>
      ) : null}

      <div aria-live="polite">
        {pageNotice ? <NoticeLine notice={pageNotice} className="mb-4" /> : null}
      </div>

      {envCandidates.length > 0 ? (
        <div className="mb-4 flex flex-wrap items-center justify-between gap-x-3 gap-y-2 rounded-2xl border border-info-border bg-info-bg px-4 py-2.5">
          <p className="min-w-0 flex-1 text-sm text-foreground">
            <span className="font-medium">
              Found {plural(envCandidates.length, "key", "keys")} on this computer:
            </span>{" "}
            <span className="text-muted-foreground">{envNames.join(", ")}</span>
          </p>
          <Button
            variant="outline"
            size="sm"
            onClick={() => void importEnv()}
            disabled={isBusy("env") || vaultSealed}
          >
            {isBusy("env") ? "Saving…" : "Save keys"}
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
            disabled={isBusy("site-passwords") || vaultSealed}
            title={vaultSealed ? "Unlock the vault first" : undefined}
          >
            {isBusy("site-passwords") ? "Moving…" : "Move to Passwords"}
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
              <h2>
                <button
                  type="button"
                  onClick={() => setCollapsed((c) => ({ ...c, [group]: !isCollapsed }))}
                  className={`flex w-full flex-wrap items-center gap-x-3 gap-y-1 px-4 py-3 text-left hover:bg-accent/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 ${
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
                  <span className="hidden text-xs font-normal text-muted-foreground sm:inline">
                    {info.blurb}
                  </span>
                  <span className="ml-auto text-xs font-normal text-muted-foreground">
                    {group === "old"
                      ? plural(rows.length, "key", "keys")
                      : `${groupOk} of ${rows.length} working`}
                  </span>
                </button>
              </h2>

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
                      busyKind={busyKindFor(key.id)}
                      sealed={vaultSealed}
                      onTest={() => void testOne(key)}
                      onReveal={() => void toggleReveal(key)}
                      onCopy={() => void copyRevealed(key)}
                      onRole={(role) =>
                        void rowAction(
                          key,
                          "role",
                          () => updateKey(key.id, { role }),
                          `Moved ${key.label} to ${KEY_ROLE_INFO[role].name}.`,
                          "Could not move this key. Try again.",
                        )
                      }
                      onToggleEnabled={() =>
                        void rowAction(
                          key,
                          "toggle",
                          () => updateKey(key.id, { enabled: !key.enabled }),
                          key.enabled
                            ? `Turned off ${key.label}. It will not be used.`
                            : `Turned on ${key.label}.`,
                          key.enabled
                            ? "Could not turn this key off. Try again."
                            : "Could not turn this key on. Try again.",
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

      {keys !== null && keys.length > 0 ? (
        <div className="mt-3">
          <ClipDropZone
            onSecret={openAdd}
            ignoreSecret={clipSecret}
            knownProviderIds={savableIds}
            providerNames={providerNames}
            disabled={vaultSealed}
            disabledHint={lockedReason}
          />
        </div>
      ) : null}

      {keys !== null && !hasFreeFallback && freeSuggest ? (
        <div className="mt-4 flex flex-wrap items-center justify-between gap-x-3 gap-y-2 rounded-2xl border border-warning-border bg-warning-bg px-4 py-2.5">
          <p className="min-w-0 flex-1 text-sm text-foreground">
            <span className="font-medium">No free backup key.</span>{" "}
            <span className="text-muted-foreground">
              Add a free {freeSuggest.name} key so chat works if paid keys fail.
            </span>
          </p>
          {freeSuggest.register_url ? (
            <Button
              variant="outline"
              size="sm"
              onClick={() =>
                startRegister(freeSuggest.id, freeSuggest.name, freeSuggest.register_url as string)
              }
            >
              Get free key
            </Button>
          ) : null}
        </div>
      ) : null}

      <details data-glass className="group mt-4 rounded-2xl border border-border bg-card">
        <summary className="flex cursor-pointer list-none items-center gap-3 rounded-2xl px-4 py-3 hover:bg-accent/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 [&::-webkit-details-marker]:hidden">
          <span aria-hidden className="text-muted-foreground transition-transform group-open:rotate-90">
            ›
          </span>
          <span className="text-sm font-medium text-foreground">Import from a .env file</span>
        </summary>
        <div className="border-t border-border p-4">
          <EnvTextImport
            disabled={vaultSealed}
            disabledHint={lockedReason}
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
        onClose={() => {
          if (!isBusy("rotate")) setRotateTarget(null);
        }}
        maxWidth="30rem"
        minWidth="min(22rem, 92vw)"
      >
        {rotateTarget ? (
          <form
            className="space-y-4 p-1"
            onSubmit={(e) => {
              e.preventDefault();
              if (!isBusy("rotate")) void submitRotate();
            }}
          >
            <div>
              <h3 className="text-base font-semibold text-foreground">
                Replace {rotateTarget.label}
              </h3>
              <p className="mt-1 text-sm text-muted-foreground">
                Paste the new key from{" "}
                {providerInSentence(rotateTarget.provider, nameOf(rotateTarget.provider))}. The
                old one moves to Old keys.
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
              <Button
                type="button"
                variant="ghost"
                disabled={isBusy("rotate")}
                onClick={() => setRotateTarget(null)}
              >
                Cancel
              </Button>
              <Button type="submit" disabled={isBusy("rotate") || !rotateValue.trim()}>
                {isBusy("rotate") ? "Replacing…" : "Replace key"}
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
                ? "OpenVault removes it for good."
                : "OpenVault stops using it and moves it to Old keys."}{" "}
              You cannot undo this. The key still works at{" "}
              {providerInSentence(confirm.key.provider, nameOf(confirm.key.provider))} until you
              delete it there.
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
        <div className="pointer-events-none fixed inset-x-4 bottom-[calc(1rem+var(--ov-bottombar-h))] z-50 flex justify-center">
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
  busyKind,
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
  busyKind: RowKind | null;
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
  const [expanded, setExpanded] = useState(false);
  const active = isActive(row);
  const rowBusy = busyKind !== null;
  const off = sealed || rowBusy;
  const problem = problemText(row, providerName);
  const added = formatDate(row.created_at);
  const tested = formatDate(row.last_precheck_at);

  // One visible action, chosen from what the key needs next.
  const primary: { kind: "test" | "toggle" | "replace"; label: string; onClick: () => void } | null =
    !active
      ? null
      : !row.enabled
        ? { kind: "toggle", label: "Turn on", onClick: onToggleEnabled }
        : row.precheck_status === "auth_fail"
          ? { kind: "replace", label: "Replace", onClick: onReplace }
          : { kind: "test", label: "Test", onClick: onTest };

  const menu: MenuAction[] = [
    {
      id: "details",
      label: expanded ? "Hide details" : "Details",
      onClick: () => setExpanded((v) => !v),
      divider: true,
    },
  ];
  if (!revealedValue) {
    menu.push({ id: "reveal", label: "Show key", disabled: off, onClick: onReveal });
  }
  if (active) {
    if (row.enabled && primary?.kind !== "test") {
      menu.push({ id: "test", label: "Test", disabled: off, onClick: onTest });
    }
    if (menu.length > 0) menu[menu.length - 1].divider = true;
    const moves = KEY_ROLES.filter((r) => r !== row.role);
    moves.forEach((r, i) =>
      menu.push({
        id: `role-${r}`,
        label: `Move to ${KEY_ROLE_INFO[r].name}`,
        disabled: off,
        onClick: () => onRole(r),
        divider: i === moves.length - 1,
      }),
    );
    if (primary?.kind !== "replace") {
      menu.push({ id: "replace", label: "Replace…", disabled: off, onClick: onReplace });
    }
    if (primary?.kind !== "toggle") {
      menu.push({ id: "toggle", label: "Turn off", disabled: off, onClick: onToggleEnabled });
    }
    menu.push({ id: "retire", label: "Retire…", disabled: off, onClick: onRetire });
  } else if (menu.length > 0) {
    menu[menu.length - 1].divider = true;
  }
  menu.push({ id: "delete", label: "Delete…", variant: "danger", disabled: off, onClick: onDelete });

  const busyText = busyKind
    ? busyKind === "toggle"
      ? row.enabled
        ? "Turning off…"
        : "Turning on…"
      : ROW_BUSY_TEXT[busyKind]
    : null;
  const busyLine = busyKind && busyKind !== primary?.kind ? busyText : null;

  return (
    <li id={`vault-key-${row.id}`} className="border-t border-border px-4 py-2.5">
      {/* Line 1: name, one badge, one action, More. */}
      <div className="flex items-center gap-2">
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-0.5">
          <p className="min-w-0 break-words text-sm font-medium text-foreground">{row.label}</p>
          <StatusBadge tone={badgeFor(row).tone}>{badgeFor(row).label}</StatusBadge>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          {primary ? (
            <Button variant="outline" size="sm" disabled={off} onClick={primary.onClick}>
              {busyKind === primary.kind ? busyText : primary.label}
            </Button>
          ) : null}
          <DropdownMenu actions={menu} triggerAriaLabel={`More actions for ${row.label}`} />
        </div>
      </div>

      {/* Line 2: who the key is for and its masked value. */}
      <p className="mt-0.5 truncate text-xs text-muted-foreground">
        {providerName}
        {revealedValue ? null : (
          <span className="font-mono"> · {row.masked_secret || "••••••••"}</span>
        )}
      </p>

      {/* Only when something is happening or wrong. */}
      <div aria-live="polite">
        {busyLine || notice || problem ? (
          <p className="mt-0.5 text-xs">
            {busyLine ? (
              <span className="text-muted-foreground">{busyLine} </span>
            ) : notice ? (
              <span role="status" className={TONE_CLASS[notice.tone]}>
                {notice.text}
                {notice.link ? (
                  <>
                    {" "}
                    <Link
                      href={notice.link.href}
                      className="font-medium text-foreground underline underline-offset-2"
                    >
                      {notice.link.label}
                    </Link>
                  </>
                ) : null}{" "}
              </span>
            ) : null}
            {problem && problem.text !== notice?.text ? (
              <span className={TONE_CLASS[problem.tone]}>{problem.text}</span>
            ) : null}
          </p>
        ) : null}
      </div>

      {revealedValue ? (
        <div className="mt-2 rounded-lg border border-border bg-background px-2.5 py-1.5">
          <p className="break-all font-mono text-xs text-foreground">{revealedValue}</p>
          <div className="mt-1 flex flex-wrap items-center gap-1 text-[11px] text-muted-foreground">
            <Button variant="ghost" size="sm" className="h-7 px-2 text-xs" onClick={onCopy}>
              Copy
            </Button>
            <Button variant="ghost" size="sm" className="h-7 px-2 text-xs" onClick={onReveal}>
              Hide
            </Button>
            <span>Hides in 15 seconds.</span>
          </div>
        </div>
      ) : null}

      {/* Opened from More > Details: health history, dates, and wire values. */}
      {expanded ? (
        <div className="mt-2 space-y-1.5 rounded-lg border border-border bg-background/60 px-3 py-2 text-xs text-muted-foreground">
          {health && health.samples.length > 0 ? (
            <KeyHealthSpark
              samples={health.samples}
              uptimePct={health.uptime_pct}
              p95Ms={health.p95_latency_ms}
            />
          ) : null}
          {added || tested ? (
            <p>
              {[added ? `Added ${added}` : null, tested ? `Last test ${tested}` : null]
                .filter(Boolean)
                .join(" · ")}
            </p>
          ) : null}
          <TechnicalDetails
            rows={[
              ["Provider id", row.provider],
              ["Key id", row.id],
              ["Role", row.role],
              ["Address", row.base_url],
              [
                "Answer time",
                row.last_latency_ms != null ? `${Math.round(row.last_latency_ms)} ms` : null,
              ],
              ["Last message", row.last_error],
            ]}
          />
        </div>
      ) : null}
    </li>
  );
}
