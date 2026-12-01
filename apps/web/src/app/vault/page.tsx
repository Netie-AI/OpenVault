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
 */

import { useCallback, useEffect, useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/button";
import { PageContainer } from "@/components/ui/PageContainer";
import { PageHeader } from "@/components/ui/PageHeader";
import { ClipDropZone } from "@/components/vault/ClipDropZone";
import { apiGet, isApiError } from "@/lib/api/client";
import {
  deleteKey,
  ingestEnv,
  listKeys,
  listProviders,
  listSitePasswordHops,
  migrateSitePasswords,
  precheckKey,
  revealSecret,
  revokeKey,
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
import { KeyHealthSpark } from "@/components/vault/KeyHealthSpark";
import { SecretsPanel } from "@/components/vault/SecretsPanel";
import { EnvTextImport } from "@/components/vault/EnvTextImport";
import { VaultSealBar } from "@/components/vault/VaultSealBar";
import { looksLikeSitePasswordKey } from "@/lib/vault/inferProvider";
import { AddKeyDialog } from "./AddKeyDialog";

const ROLE_BLURB: Record<KeyRole, string> = {
  primary: "Tried first",
  backup: "Used when primary fails",
  cheap: "Preferred for bulk work",
  free: "Free tiers, tried last",
};

const STATUS_STYLE: Record<PrecheckStatus, { label: string; className: string }> = {
  ok: { label: "Working", className: "border-success-border bg-success-bg text-success" },
  auth_fail: { label: "Rejected", className: "border-destructive/40 bg-destructive/10 text-destructive" },
  rate_limit: { label: "Rate limited", className: "border-warning-border bg-warning-bg text-warning" },
  error: { label: "Unreachable", className: "border-warning-border bg-warning-bg text-warning" },
  unknown: { label: "Not tested", className: "border-border text-muted-foreground" },
};

function statusOf(key: KeyRow) {
  if (!key.enabled) {
    return { label: "Off", className: "border-border text-muted-foreground" };
  }
  if (
    key.precheck_status === "ok" &&
    (key.last_error || "").toLowerCase().includes("probe mismatch")
  ) {
    return { label: "Probe warn", className: "border-warning-border bg-warning-bg text-warning" };
  }
  return STATUS_STYLE[key.precheck_status] ?? STATUS_STYLE.unknown;
}

function skipHopPrecheck(key: KeyRow): boolean {
  if (key.provider === "litellm" && !key.enabled) return true;
  return looksLikeSitePasswordKey(key.label, key.provider, key.base_url || "");
}

function hopErrorText(key: KeyRow): string | null {
  const last = key.last_error ?? null;
  if (key.provider === "litellm") {
    if (!key.enabled) {
      return "LiteLLM proxy not running on :4000";
    }
    if (last && /all connection attempts failed/i.test(last)) {
      return "LiteLLM proxy not running on :4000";
    }
  }
  if (!key.enabled) {
    return null;
  }
  if (
    key.precheck_status === "auth_fail" ||
    key.precheck_status === "error" ||
    key.precheck_status === "rate_limit"
  ) {
    return key.last_error ?? null;
  }
  if (
    key.precheck_status === "ok" &&
    (key.last_error || "").toLowerCase().includes("probe mismatch")
  ) {
    return key.last_error ?? null;
  }
  return null;
}

export default function VaultPage() {
  const router = useRouter();
  const [keys, setKeys] = useState<KeyRow[]>([]);
  const [providers, setProviders] = useState<ProviderSpec[]>([]);
  const [envCandidates, setEnvCandidates] = useState<EnvCandidate[]>([]);
  const [sitePasswordHops, setSitePasswordHops] = useState(0);
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});
  const [revealed, setRevealed] = useState<Record<string, string>>({});
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [addOpen, setAddOpen] = useState(false);
  const [clipSecret, setClipSecret] = useState<string | null>(null);
  const [pendingRegister, setPendingRegister] = useState<RegisterIntent | null>(null);
  const [coverage, setCoverage] = useState<CoverageReport | null>(null);
  const [budget, setBudget] = useState<OpenFreeBudget | null>(null);
  const [healthById, setHealthById] = useState<Record<string, KeyHealth>>({});
  const [vaultSealed, setVaultSealed] = useState<boolean | null>(null);

  const refresh = useCallback(async () => {
    setKeys(await listKeys());
  }, []);

  useEffect(() => {
    const ac = new AbortController();
    void (async () => {
      // Count only. Moving site passwords changes custody, so it waits for an
      // explicit click with a confirm; opening this page never moves anything.
      try {
        const found = await listSitePasswordHops(ac.signal);
        if (!ac.signal.aborted) setSitePasswordHops(found.count);
      } catch {
        // Older API: the hop list still filters SITE_* client-side.
      }
      try {
        const [keyRows, catalog] = await Promise.all([
          listKeys(ac.signal),
          listProviders(ac.signal),
        ]);
        setKeys(keyRows);
        setProviders(catalog);
      } catch (err) {
        if (!ac.signal.aborted) {
          setNotice(isApiError(err) ? err.message : "Could not reach the vault");
        }
      }
      // Environment scanning is read-only and returns masked values only, so
      // it is safe to run unprompted. Nothing is imported without a click.
      try {
        setEnvCandidates((await scanEnv(ac.signal)).filter((c) => c.known));
      } catch {
        // A failed scan just means no banner; never block the page on it.
      }
      try {
        const [cov, bud] = await Promise.all([
          fetchCoverage(ac.signal),
          fetchOpenFreeBudget(ac.signal),
        ]);
        if (!ac.signal.aborted) {
          setCoverage(cov);
          setBudget(bud);
        }
      } catch {
        /* optional strips */
      }
    })();
    return () => ac.abort();
  }, []);

  useEffect(() => {
    setPendingRegister(readRegisterIntent());
  }, [addOpen]);

  const hopKeys = useMemo(
    () =>
      keys.filter(
        (key) =>
          !looksLikeSitePasswordKey(key.label, key.provider, key.base_url || ""),
      ),
    [keys],
  );

  useEffect(() => {
    if (hopKeys.length === 0) {
      setHealthById({});
      return;
    }
    const ac = new AbortController();
    void (async () => {
      const entries = await Promise.all(
        hopKeys.slice(0, 40).map(async (k) => {
          try {
            const h = await fetchKeyHealth(k.id, "24h", ac.signal);
            return [k.id, h] as const;
          } catch {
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
    })();
    return () => ac.abort();
  }, [hopKeys]);

  function openAdd(secret?: string) {
    setClipSecret(secret ?? null);
    setPendingRegister(readRegisterIntent());
    setAddOpen(true);
  }

  function onClipSecret(secret: string) {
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

  const grouped = useMemo(() => {
    const groups: Record<string, KeyRow[]> = {};
    for (const key of hopKeys) {
      const role = (KEY_ROLES as readonly string[]).includes(key.role) ? key.role : "other";
      (groups[role] ||= []).push(key);
    }
    for (const rows of Object.values(groups)) {
      rows.sort((a, b) => a.priority - b.priority || a.label.localeCompare(b.label));
    }
    return groups;
  }, [hopKeys]);

  const working = hopKeys.filter((k) => k.enabled && k.precheck_status === "ok").length;
  const failing = hopKeys.filter(
    (k) =>
      k.enabled &&
      (k.precheck_status === "auth_fail" || k.precheck_status === "error"),
  ).length;
  const hasFreeFallback = hopKeys.some(
    (k) =>
      k.enabled &&
      (k.role === "free" ||
        k.role === "cheap" ||
        ["groq", "google", "openrouter", "ollama"].includes(k.provider)),
  );
  const freeSuggest =
    coverage?.free_or_local_catalog?.find((p) => p.tier === "free" || p.tier === "freemium") ??
    null;
  const remaining =
    budget?.remaining_tokens ?? budget?.remaining ?? null;

  async function run(id: string, action: () => Promise<unknown>, done: string) {
    setBusy(id);
    setNotice("");
    try {
      await action();
      await refresh();
      setNotice(done);
    } catch (err) {
      setNotice(isApiError(err) ? err.message : "That did not work");
    } finally {
      setBusy(null);
    }
  }

  async function moveSitePasswords() {
    const n = sitePasswordHops;
    const ok = window.confirm(
      `Move ${n} site password${n === 1 ? "" : "s"} out of the key list into Secrets? ` +
        "A password that differs from one already in Secrets is kept where it is.",
    );
    if (!ok) return;
    setBusy("site-passwords");
    try {
      const result = await migrateSitePasswords();
      const found = await listSitePasswordHops();
      setSitePasswordHops(found.count);
      await refresh();
      setNotice(
        result.conflicts
          ? `Moved ${result.migrated ?? 0}. ${result.conflicts} kept: a different password already has that name.`
          : `Moved ${result.migrated ?? 0} to Secrets.`,
      );
    } catch (err) {
      setNotice(isApiError(err) ? err.message : "That did not work");
    } finally {
      setBusy(null);
    }
  }

  async function importEnv() {
    setBusy("env");
    try {
      await ingestEnv(false);
      setEnvCandidates([]);
      await refresh();
      setNotice("Imported. Testing them now…");
      const hops = (await listKeys()).filter((k) => !skipHopPrecheck(k));
      for (const key of hops) {
        await precheckKey(key.id);
      }
      await refresh();
    } catch (err) {
      setNotice(isApiError(err) ? err.message : "Import failed");
    } finally {
      setBusy(null);
    }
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
    try {
      const { secret } = await revealSecret(key.id);
      setRevealed((r) => ({ ...r, [key.id]: secret }));
    } catch (err) {
      setNotice(isApiError(err) ? err.message : "Could not reveal that key");
    }
  }

  return (
    <PageContainer>
      <PageHeader
        title="Vault"
        description="Every key, encrypted at rest and tested against its provider."
      />

      <VaultSealBar onStatus={(st) => setVaultSealed(st.sealed)} />

      <div className="mb-5 rounded-2xl border border-border bg-card p-4">
        <p className="text-sm font-medium text-foreground">Import a .env</p>
        <p className="mt-1 mb-3 text-xs text-muted-foreground">
          Parsed in this browser. Masked preview, then one add per known key.
        </p>
        <EnvTextImport
          disabled={vaultSealed !== false}
          onImported={() => {
            void refresh().catch(() => undefined);
          }}
        />
      </div>

      {budget ? (
        <div
          data-glass
          className="mb-4 rounded-2xl border border-border bg-card px-4 py-3 text-sm text-muted-foreground"
        >
          OpenFree budget ({budget.tier || "free"}):{" "}
          <span className="font-medium text-foreground">
            {remaining != null ? `${Number(remaining).toLocaleString()} tokens left` : "—"}
          </span>
          {budget.tokens_per_min != null
            ? ` · ${Number(budget.tokens_per_min).toLocaleString()} tok/min`
            : ""}
        </div>
      ) : null}

      {!hasFreeFallback && freeSuggest ? (
        <div
          data-glass
          className="mb-5 flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-warning-border bg-warning-bg p-4"
        >
          <div className="min-w-0">
            <p className="text-sm font-medium text-foreground">
              No free fallback key yet
            </p>
            <p className="mt-0.5 text-sm text-muted-foreground">
              Add {freeSuggest.name} so chat still works when paid providers fail.
            </p>
          </div>
          {freeSuggest.register_url ? (
            <Button
              variant="outline"
              size="sm"
              onClick={() =>
                startRegister(
                  freeSuggest.id,
                  freeSuggest.name,
                  freeSuggest.register_url as string,
                )
              }
            >
              Get free key
            </Button>
          ) : null}
        </div>
      ) : null}

      {failing > 0 ? (
        <div
          data-glass
          className="mb-5 rounded-2xl border border-destructive/40 bg-destructive/10 p-4"
        >
          <p className="text-sm font-medium text-destructive">
            {failing} key{failing === 1 ? "" : "s"} need attention
          </p>
          <ul className="mt-2 space-y-1.5 text-sm text-foreground">
            {hopKeys
              .filter(
                (k) =>
                  k.enabled &&
                  (k.precheck_status === "auth_fail" || k.precheck_status === "error"),
              )
              .map((k) => (
                <li key={k.id} className="flex flex-wrap gap-x-2 gap-y-0.5">
                  <span className="font-medium">{k.label}</span>
                  <span className="text-muted-foreground">({k.provider})</span>
                  <span className="font-mono text-xs text-muted-foreground">
                    {k.id.slice(0, 8)}…
                  </span>
                  {k.last_error ? (
                    <span className="w-full text-xs text-destructive sm:w-auto">
                      {k.last_error}
                    </span>
                  ) : null}
                </li>
              ))}
          </ul>
        </div>
      ) : null}

      {sitePasswordHops > 0 ? (
        <div
          data-glass
          className="mb-5 flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-info-border bg-info-bg p-4"
        >
          <p className="min-w-0 text-sm font-medium text-foreground">
            {sitePasswordHops} site password{sitePasswordHops === 1 ? " is" : "s are"} in the key
            list
          </p>
          <Button
            onClick={() => void moveSitePasswords()}
            disabled={busy === "site-passwords" || vaultSealed !== false}
            title={vaultSealed !== false ? "Unlock the vault first" : undefined}
          >
            {busy === "site-passwords" ? "Moving…" : "Move to Secrets"}
          </Button>
        </div>
      ) : null}

      {/* The single highest-value action on the page: keys the user already
          has, imported without them hunting for them. */}
      {envCandidates.length > 0 ? (
        <div
          data-glass
          className="mb-5 flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-info-border bg-info-bg p-4"
        >
          <div className="min-w-0">
            <p className="text-sm font-medium text-foreground">
              {envCandidates.length} provider key
              {envCandidates.length === 1 ? "" : "s"} found on this machine
            </p>
            <p className="truncate text-xs text-muted-foreground">
              {envCandidates.map((c) => c.env_key).join(" · ")}
            </p>
          </div>
          <Button onClick={() => void importEnv()} disabled={busy === "env"}>
            {busy === "env" ? "Importing…" : "Import them"}
          </Button>
        </div>
      ) : null}

      {hopKeys.length === 0 ? (
        <div className="mb-5 space-y-4">
          <ClipDropZone
            hero
            onSecret={onClipSecret}
            ignoreSecret={clipSecret}
            knownProviderIds={knownProviderIds}
            providerNames={providerNames}
          />
          <div className="flex flex-wrap items-center justify-center gap-2">
            <Button variant="outline" onClick={() => openAdd()} disabled={vaultSealed !== false}>
              Type a key instead
            </Button>
          </div>
          {pendingRegister ? (
            <p className="text-center text-xs text-muted-foreground">
              {pendingRegister.providerName} — copy the key from the signup tab and return.
            </p>
          ) : null}
        </div>
      ) : (
        <div className="mb-5 space-y-3">
          <ClipDropZone
            onSecret={onClipSecret}
            ignoreSecret={clipSecret}
            knownProviderIds={knownProviderIds}
            providerNames={providerNames}
          />
          <div className="flex flex-wrap items-center gap-2">
            <Button onClick={() => openAdd()} disabled={vaultSealed !== false}>Add key</Button>
            <Button
              variant="outline"
              onClick={() =>
                void run(
                  "all",
                  async () => {
                    for (const key of hopKeys) {
                      if (skipHopPrecheck(key)) continue;
                      await precheckKey(key.id);
                    }
                  },
                  "All keys tested",
                )
              }
              disabled={busy === "all"}
            >
              {busy === "all" ? "Testing…" : "Test all"}
            </Button>
            <Button
              variant="outline"
              disabled={busy === "sync"}
              onClick={() => {
                void (async () => {
                  setBusy("sync");
                  setNotice("");
                  try {
                    const snap = await apiGet<{
                      providers?: Array<{
                        id?: string;
                        label?: string;
                        configured?: boolean;
                      }>;
                      source?: string;
                      source_of_truth?: string;
                    }>("/api/keyvault/snapshot");
                    const configured = (snap.providers ?? []).filter((p) => p.configured);
                    const names = configured
                      .map((p) => p.label || p.id || "?")
                      .slice(0, 8)
                      .join(", ");
                    const sot = snap.source_of_truth || snap.source || "openvault";
                    setNotice(
                      `Keyvault snapshot OK (${sot}): ${configured.length} configured` +
                        (names ? ` — ${names}` : ""),
                    );
                    await refresh();
                  } catch (err) {
                    setNotice(isApiError(err) ? err.message : "Sync preview failed");
                  } finally {
                    setBusy(null);
                  }
                })();
              }}
            >
              {busy === "sync" ? "Syncing…" : "Sync preview"}
            </Button>
            <div className="ml-auto flex flex-wrap gap-2 text-xs">
              <span className="rounded-full border border-border px-2.5 py-1 text-muted-foreground">
                {hopKeys.length} hops
              </span>
              {working > 0 ? (
                <span className="rounded-full border border-success-border bg-success-bg px-2.5 py-1 text-success">
                  {working} working
                </span>
              ) : null}
              {failing > 0 ? (
                <span className="rounded-full border border-destructive/40 bg-destructive/10 px-2.5 py-1 text-destructive">
                  {failing} need attention
                </span>
              ) : null}
            </div>
          </div>
        </div>
      )}

      {notice ? <p className="mb-4 text-sm text-muted-foreground">{notice}</p> : null}

      <div className="space-y-3">
        {([...KEY_ROLES, "other"] as const)
          .filter((role) => (grouped[role] ?? []).length > 0)
          .map((role) => {
            const rows = grouped[role] ?? [];
            const isCollapsed = collapsed[role] ?? false;
            const groupOk = rows.filter((r) => r.precheck_status === "ok").length;
            return (
              <section
                key={role}
                data-glass
                className="overflow-hidden rounded-2xl border border-border bg-card"
              >
                <button
                  type="button"
                  onClick={() => setCollapsed((c) => ({ ...c, [role]: !isCollapsed }))}
                  className="flex w-full items-center gap-3 px-4 py-3 text-left hover:bg-accent/40"
                  aria-expanded={!isCollapsed}
                >
                  <span
                    aria-hidden
                    className={`text-muted-foreground transition-transform ${isCollapsed ? "" : "rotate-90"}`}
                  >
                    ›
                  </span>
                  <span className="text-sm font-semibold capitalize text-foreground">{role}</span>
                  <span className="text-xs text-muted-foreground">
                    {ROLE_BLURB[role as KeyRole] ?? "Uncategorised"}
                  </span>
                  <span className="ml-auto text-xs text-muted-foreground">
                    {groupOk}/{rows.length} working
                  </span>
                </button>

                {!isCollapsed ? (
                  <ul>
                    {rows.map((key) => {
                      const status = statusOf(key);
                      const hopErr = hopErrorText(key);
                      const hopWarn =
                        Boolean(hopErr) &&
                        key.enabled &&
                        key.precheck_status === "ok" &&
                        (hopErr ?? "").toLowerCase().includes("probe mismatch");
                      return (
                        <li
                          key={key.id}
                          className="flex flex-wrap items-center gap-x-3 gap-y-2 border-t border-border px-4 py-3"
                        >
                          <div className="min-w-0 flex-1">
                            <p className="truncate text-sm font-medium text-foreground">
                              {key.label}
                            </p>
                            <p className="truncate text-xs text-muted-foreground">
                              {key.provider}
                              {" · "}
                              <span className="font-mono">{key.id.slice(0, 8)}…</span>
                              {key.last_latency_ms != null
                                ? ` · ${Math.round(key.last_latency_ms)} ms`
                                : ""}
                              {" · "}
                              <span className="font-mono">
                                {revealed[key.id] ?? key.masked_secret ?? "••••"}
                              </span>
                            </p>
            {hopErr ? (
              <p
                className={`mt-1 break-words text-xs ${hopWarn ? "text-warning" : key.enabled ? "text-destructive" : "text-muted-foreground"}`}
              >
                {hopErr}
              </p>
            ) : null}
                            {healthById[key.id] ? (
                              <KeyHealthSpark
                                samples={healthById[key.id].samples}
                                uptimePct={healthById[key.id].uptime_pct}
                                p95Ms={healthById[key.id].p95_latency_ms}
                              />
                            ) : null}
                          </div>

                          <span
                            className={`rounded-full border px-2 py-0.5 text-xs ${status.className}`}
                          >
                            {status.label}
                          </span>

                          {/* Changing a key's role is a one-step choice. Drag
                              between groups is deliberately not used: without a
                              bulk reorder endpoint it would be optimistic-only
                              and silently revert on reload. */}
                          <select
                            aria-label={`Role for ${key.label}`}
                            className="h-8 rounded-md border border-input bg-background px-2 text-xs capitalize text-foreground"
                            value={KEY_ROLES.includes(key.role as KeyRole) ? key.role : "backup"}
                            onChange={(e) =>
                              void run(
                                key.id,
                                () => updateKey(key.id, { role: e.target.value as KeyRole }),
                                `Moved to ${e.target.value}`,
                              )
                            }
                            disabled={busy === key.id}
                          >
                            {KEY_ROLES.map((r) => (
                              <option key={r} value={r}>
                                {r}
                              </option>
                            ))}
                          </select>

                          <div className="flex gap-1">
                            <Button
                              variant="ghost"
                              size="sm"
                              disabled={busy === key.id}
                              onClick={() => {
                                if (skipHopPrecheck(key)) {
                                  setNotice(
                                    key.provider === "litellm"
                                      ? "LiteLLM proxy not running on :4000"
                                      : "Site passwords are not hops",
                                  );
                                  return;
                                }
                                void run(key.id, () => precheckKey(key.id), "Tested");
                              }}
                            >
                              Test
                            </Button>
                            <Button
                              variant="ghost"
                              size="sm"
                              onClick={() => void toggleReveal(key)}
                            >
                              {revealed[key.id] ? "Hide" : "Reveal"}
                            </Button>
                            <Button
                              variant="ghost"
                              size="sm"
                              disabled={busy === key.id}
                              onClick={() =>
                                void run(key.id, () => revokeKey(key.id), "Revoked")
                              }
                            >
                              Revoke
                            </Button>
                            <Button
                              variant="ghost"
                              size="sm"
                              disabled={busy === key.id}
                              onClick={() =>
                                void run(key.id, () => deleteKey(key.id), "Deleted")
                              }
                            >
                              Delete
                            </Button>
                          </div>
                        </li>
                      );
                    })}
                  </ul>
                ) : null}
              </section>
            );
          })}
      </div>

      <SecretsPanel sealed={vaultSealed === true} mutateLocked={vaultSealed !== false} />

      <AddKeyDialog
        isOpen={addOpen}
        onClose={() => {
          setAddOpen(false);
          setClipSecret(null);
        }}
        providers={providers}
        initialSecret={clipSecret}
        pendingRegister={pendingRegister}
        onStored={async () => {
          await refresh();
          setClipSecret(null);
        }}
        onWireToProxy={() => {
          router.push("/freeroute");
        }}
      />
    </PageContainer>
  );
}
