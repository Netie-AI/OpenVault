"use client";

/**
 * Free keys: connect free AI providers one row at a time.
 *
 * Rendered inside the Free keys row on /keys, which carries the title. One row
 * per provider in the locked order: name and one status first, the two steps
 * (Register, Install) only when the row is open, wire details folded away. The
 * first provider not yet connected opens by default. The .env import, local
 * models and notes are rarely needed, so they sit in one collapsed section.
 *
 * Reuses POST /api/keys, /api/keys/{id}/precheck, and seed-essentials. .env
 * import is parsed here. Site passwords are not this tab; they live on
 * /api/secrets*. Retired inference APIs are not listed. The quick test runs
 * after the save finishes, so Save never waits on it.
 */

import { useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { Check, ChevronDown, ExternalLink, Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { StatusBadge } from "@/components/ui/StatusBadge";
import { cn } from "@/lib/utils";
import { apiGet, isApiError } from "@/lib/api/client";
import {
  createKey,
  listKeys,
  precheckKey,
  seedEssentials,
  type KeyRow,
} from "@/lib/api/keys";
import { EnvTextImport } from "@/components/vault/EnvTextImport";
import { TechnicalDetails } from "@/components/shared/TechnicalDetails";
import { keyActionError } from "@/keys/errors";
import { rememberRegisterIntent } from "@/lib/vault/registerIntent";
import {
  FREE_KEYS_ONBOARD,
  composeCloudflareWorkersAiBase,
  freeKeyHint,
  isProbeMismatchWarn,
  type FreeKeyOnboardRow,
} from "@/lib/vault/freeKeysOnboard";

const H3 = "text-sm font-medium text-foreground";
const STEP_N =
  "flex size-6 shrink-0 items-center justify-center rounded-full bg-primary/10 text-xs font-semibold text-primary";
const LINK = "font-medium text-foreground underline underline-offset-2 hover:no-underline";

type OnboardResponse = {
  providers?: FreeKeyOnboardRow[];
  github_models?: string;
};

/**
 * `msg` is a problem to fix, `ok` is a save that worked, `warn` is a save with
 * a caveat, `info` is a neutral note (for example, not tested yet).
 */
type Draft = {
  secret: string;
  accountId: string;
  msg: string;
  warn: string;
  ok: string;
  info: string;
};

type Drafts = Record<string, Draft>;

function emptyDraft(): Draft {
  return { secret: "", accountId: "", msg: "", warn: "", ok: "", info: "" };
}

type ProbeResult = { status?: string; error?: string | null; detail?: string };

/** Plain outcome of the quick test that runs after a save. */
function probeOutcome(
  probe: ProbeResult,
  label: string,
): Partial<Pick<Draft, "ok" | "warn" | "info">> {
  const errText = probe.error || probe.detail || "";
  if (isProbeMismatchWarn(errText) || (probe.status === "ok" && errText.includes("405"))) {
    return { ok: "Saved.", info: `${label} cannot be tested from here. That is normal.` };
  }
  switch (probe.status) {
    case "ok":
      return { ok: "Saved and tested. It works." };
    case "auth_fail":
      return { ok: "Saved.", warn: `${label} rejected the key. Check you copied all of it.` };
    case "rate_limit":
      return { ok: "Saved.", info: `${label} limit reached for now. It should work later.` };
    case "error":
      return { ok: "Saved.", warn: "The test failed. Test it again on the Vault page." };
    default:
      return { ok: "Saved." };
  }
}

export function FreeKeysWizard({
  focusProvider = "",
  sealed = false,
  checking = false,
  onAdminNeeded,
}: {
  focusProvider?: string;
  /** The vault is locked: saves are off and a warning shows. */
  sealed?: boolean;
  /** The vault state is still loading: saves wait, no warning. */
  checking?: boolean;
  /** A save answered 401: the page shows its sign-in box. */
  onAdminNeeded?: () => void;
}) {
  const writesOff = sealed || checking;
  const lockedReason = sealed ? "Unlock the vault to save keys." : "Checking the vault…";
  const [rows, setRows] = useState<FreeKeyOnboardRow[]>([...FREE_KEYS_ONBOARD]);
  const [keys, setKeys] = useState<KeyRow[]>([]);
  const [drafts, setDrafts] = useState<Drafts>({});
  // Row ids (and "seed") with a save in flight. A set, so one finishing never re-enables another.
  const [busy, setBusy] = useState<ReadonlySet<string>>(() => new Set());
  const startBusy = (id: string) => setBusy((s) => new Set(s).add(id));
  const endBusy = (id: string) =>
    setBusy((s) => {
      const nextSet = new Set(s);
      nextSet.delete(id);
      return nextSet;
    });
  const [seedMsg, setSeedMsg] = useState<{ ok: boolean; text: string } | null>(null);

  const refreshKeys = useCallback(async () => {
    try {
      setKeys(await listKeys());
    } catch {
      /* sealed or unreachable: the list still works */
    }
  }, []);

  useEffect(() => {
    const ac = new AbortController();
    apiGet<OnboardResponse>("/api/freeroute/onboard", { signal: ac.signal })
      .then((data) => {
        if (data.providers?.length) setRows(data.providers);
      })
      .catch(() => undefined);
    void refreshKeys();
    return () => ac.abort();
  }, [refreshKeys]);

  const installed = useMemo(() => {
    const have = new Set<string>();
    for (const key of keys) {
      if (!key.enabled) continue;
      if (key.provider !== "custom") have.add(key.provider);
      if (
        (key.base_url || "").includes("api.cloudflare.com/client/v4/accounts/") &&
        (key.base_url || "").includes("/ai")
      ) {
        have.add("cloudflare");
      }
    }
    for (const row of rows) {
      if (row.installed) have.add(row.id);
    }
    return have;
  }, [keys, rows]);

  // undefined = not chosen yet: open the ?provider= row, else the first one missing.
  const [openId, setOpenId] = useState<string | null | undefined>(undefined);
  const connected = rows.filter((row) => installed.has(row.id)).length;
  const activeId =
    openId !== undefined
      ? openId
      : rows.some((row) => row.id === focusProvider)
        ? focusProvider
        : (rows.find((row) => !installed.has(row.id))?.id ?? null);

  function patchDraft(id: string, patch: Partial<Drafts[string]>) {
    setDrafts((d) => ({ ...d, [id]: { ...emptyDraft(), ...d[id], ...patch } }));
  }

  /** Runs after the save has finished, so the Save button is free again. Never un-saves. */
  function runQuickTest(row: FreeKeyOnboardRow, keyId: string) {
    precheckKey(keyId)
      .then((probe) => patchDraft(row.id, probeOutcome(probe, row.label)))
      .catch((err: unknown) => {
        patchDraft(row.id, {
          ok: "Saved.",
          info:
            isApiError(err) && err.status === 401
              ? "Not tested: this browser is not signed in."
              : "Not tested: the test could not run.",
        });
      });
  }

  async function installRow(row: FreeKeyOnboardRow) {
    if (busy.has(row.id)) return;
    const draft = drafts[row.id] ?? emptyDraft();
    const secret = draft.secret.trim();
    const cleared = { msg: "", ok: "", warn: "", info: "" };
    if (!secret) {
      patchDraft(row.id, { ...cleared, msg: `Paste the key from ${row.label} first.` });
      return;
    }
    let baseUrl = row.default_base_url;
    if (row.needs_account_id) {
      try {
        baseUrl = composeCloudflareWorkersAiBase(draft.accountId);
      } catch (err) {
        patchDraft(row.id, {
          ...cleared,
          msg: err instanceof Error ? err.message : "Enter your Cloudflare account ID first.",
        });
        return;
      }
    }
    startBusy(row.id);
    patchDraft(row.id, cleared);
    let createdId = "";
    try {
      const created = await createKey({
        label: row.label,
        provider: row.add_key_provider,
        secret,
        role: "free",
        base_url: baseUrl,
        custody: "pooled",
      });
      createdId = created.id;
      // Keep this row open so the save and quick-test result stay in view.
      setOpenId(row.id);
      patchDraft(row.id, { secret: "", ok: "Saved. Testing…" });
    } catch (err) {
      if (isApiError(err) && err.status === 401) onAdminNeeded?.();
      patchDraft(row.id, { msg: keyActionError(err, "Could not save the key. Try again.") });
    } finally {
      endBusy(row.id);
    }
    if (!createdId) return;
    void refreshKeys();
    runQuickTest(row, createdId);
  }

  async function seedLocal() {
    if (busy.has("seed")) return;
    startBusy("seed");
    setSeedMsg(null);
    try {
      await seedEssentials();
      setSeedMsg({ ok: true, text: "Added. Used when they run on this computer." });
      void refreshKeys();
    } catch (err) {
      if (isApiError(err) && err.status === 401) onAdminNeeded?.();
      setSeedMsg({ ok: false, text: keyActionError(err, "Could not add local models. Try again.") });
    } finally {
      endBusy("seed");
    }
  }

  return (
    <section data-testid="free-screen" className="space-y-3">
      <p
        className="px-1 text-sm tabular-nums text-muted-foreground"
        data-testid="free-progress"
        aria-live="polite"
      >
        <span className="font-semibold text-foreground">{connected}</span> of {rows.length}{" "}
        connected
      </p>
      <ol className="space-y-2" data-testid="free-keys-checklist">
        {rows.map((row) => {
          const draft = drafts[row.id] ?? emptyDraft();
          const done = installed.has(row.id);
          const open = activeId === row.id;
          const panelId = `free-panel-${row.id}`;
          const next = rows.find((other) => other.id !== row.id && !installed.has(other.id));
          const hint = freeKeyHint(row.id);
          const rowBusy = busy.has(row.id);
          return (
            <li
              key={row.id}
              data-onboard-id={row.id}
              className={cn(
                "rounded-2xl border bg-card transition-colors",
                open ? "border-primary/40 shadow-sm" : "border-border",
              )}
            >
              <button
                type="button"
                className="flex w-full items-center gap-3 rounded-2xl px-3 py-2.5 text-left sm:px-4 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
                aria-expanded={open}
                aria-controls={panelId}
                onClick={() => setOpenId(open ? null : row.id)}
              >
                <span
                  aria-hidden
                  className={cn(
                    "flex size-8 shrink-0 items-center justify-center rounded-lg text-sm font-semibold",
                    done ? "bg-success-bg text-success" : "bg-primary/10 text-primary",
                  )}
                >
                  {done ? <Check className="size-4" /> : row.label.slice(0, 1)}
                </span>
                <span className="min-w-0 flex-1 truncate font-medium text-foreground">
                  {row.label}
                </span>
                {done ? (
                  <StatusBadge tone="success">Connected</StatusBadge>
                ) : row.required_first ? (
                  <StatusBadge tone="info" dot={false}>
                    Start here
                  </StatusBadge>
                ) : null}
                {done ? null : <span className="sr-only">Not connected</span>}
                <ChevronDown
                  aria-hidden
                  className={cn(
                    "size-4 shrink-0 text-muted-foreground transition-transform",
                    open && "rotate-180",
                  )}
                />
              </button>

              {open ? (
                <div id={panelId} className="space-y-4 border-t border-border px-3 pb-4 pt-4 sm:px-4">
                  {hint ? <p className="text-sm text-muted-foreground">{hint}</p> : null}

                  <div className="flex flex-wrap items-center gap-3">
                    <span className={STEP_N}>1</span>
                    <p className="min-w-0 flex-1 text-sm text-foreground">
                      Create a free key on {row.label}.
                    </p>
                    <Button asChild variant="outline" size="sm">
                      <a
                        href={row.register_url}
                        target="_blank"
                        rel="noopener noreferrer"
                        data-testid={`free-register-${row.id}`}
                        onClick={() =>
                          rememberRegisterIntent({
                            providerId: row.add_key_provider,
                            providerName: row.label,
                            registerUrl: row.register_url,
                          })
                        }
                      >
                        Open site
                        <ExternalLink aria-hidden />
                        <span className="sr-only">(opens in a new tab)</span>
                      </a>
                    </Button>
                  </div>

                  <div className="flex gap-3">
                    <span className={STEP_N}>2</span>
                    <div className="min-w-0 flex-1 space-y-3">
                      {row.needs_account_id ? (
                        <div className="space-y-1.5">
                          <Label htmlFor={`cf-account-${row.id}`}>Cloudflare account ID</Label>
                          <Input
                            id={`cf-account-${row.id}`}
                            autoComplete="off"
                            spellCheck={false}
                            placeholder="32 letters and numbers"
                            aria-describedby={`cf-account-hint-${row.id}`}
                            value={draft.accountId}
                            onChange={(e) =>
                              patchDraft(row.id, { accountId: e.target.value, msg: "" })
                            }
                          />
                          <p
                            id={`cf-account-hint-${row.id}`}
                            className="text-xs text-muted-foreground"
                          >
                            Not secret. It is on your Cloudflare dashboard.
                          </p>
                        </div>
                      ) : null}
                      <div className="space-y-1.5">
                        <Label htmlFor={`free-secret-${row.id}`}>
                          {row.needs_account_id ? "API token" : "Key"}
                        </Label>
                        <div className="flex flex-col gap-2 sm:flex-row">
                          <Input
                            id={`free-secret-${row.id}`}
                            type="password"
                            autoComplete="off"
                            spellCheck={false}
                            placeholder={`Paste the key from ${row.label}`}
                            className="sm:flex-1"
                            value={draft.secret}
                            onChange={(e) => patchDraft(row.id, { secret: e.target.value, msg: "" })}
                            onKeyDown={(e) => {
                              if (e.key === "Enter" && !rowBusy && !writesOff) {
                                void installRow(row);
                              }
                            }}
                          />
                          <Button
                            variant={done ? "outline" : "default"}
                            onClick={() => void installRow(row)}
                            disabled={rowBusy || writesOff}
                          >
                            {rowBusy ? (
                              <>
                                <Loader2 aria-hidden className="animate-spin" />
                                Saving…
                              </>
                            ) : done ? (
                              "Add another"
                            ) : (
                              "Save key"
                            )}
                          </Button>
                        </div>
                        {writesOff ? (
                          <p
                            className={cn(
                              "text-xs",
                              sealed ? "text-warning" : "text-muted-foreground",
                            )}
                          >
                            {lockedReason}
                          </p>
                        ) : null}
                      </div>
                      <div aria-live="polite" className="space-y-1">
                        {draft.ok ? (
                          <p className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm text-success">
                            <span>{draft.ok}</span>
                            {next ? (
                              <button
                                type="button"
                                className={cn(
                                  LINK,
                                  "rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40",
                                )}
                                onClick={() => setOpenId(next.id)}
                              >
                                Next: {next.label}
                              </button>
                            ) : null}
                          </p>
                        ) : null}
                        {draft.msg ? <p className="text-sm text-destructive">{draft.msg}</p> : null}
                        {draft.warn ? <p className="text-sm text-warning">{draft.warn}</p> : null}
                        {draft.info ? (
                          <p className="text-sm text-muted-foreground">{draft.info}</p>
                        ) : null}
                      </div>
                    </div>
                  </div>

                  <TechnicalDetails
                    rows={[
                      ["Provider", row.add_key_provider],
                      ["Role", "free"],
                      ["Custody", "pooled"],
                      ["Address", row.default_base_url],
                      ["Notes", row.notes],
                    ]}
                  />
                </div>
              ) : null}
            </li>
          );
        })}
      </ol>

      <details className="group rounded-2xl border border-border">
        <summary className="flex cursor-pointer list-none items-center gap-2 rounded-2xl px-3 py-2.5 text-sm font-medium text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 sm:px-4 [&::-webkit-details-marker]:hidden">
          <span className="min-w-0 flex-1">Import a .env file or add local models</span>
          <ChevronDown
            aria-hidden
            className="size-4 shrink-0 text-muted-foreground transition-transform group-open:rotate-180"
          />
        </summary>
        <div className="space-y-5 border-t border-border px-3 pb-4 pt-4 sm:px-4">
          <div>
            <h3 className={H3}>Import a .env file</h3>
            <p className="mt-1 text-sm text-muted-foreground">
              We save the AI keys we recognise. The file stays in this browser.
            </p>
            <div className="mt-3">
              <EnvTextImport
                disabled={writesOff}
                disabledHint={lockedReason}
                existingKeys={keys}
                onImported={() => void refreshKeys()}
              />
            </div>
          </div>
          <div className="border-t border-border pt-4">
            <h3 className={H3}>Local models</h3>
            <p className="mt-1 text-sm text-muted-foreground">
              Use Ollama and Cortex on this computer. No key needed.
            </p>
            <div className="mt-3 flex flex-wrap items-center gap-3">
              <Button
                variant="outline"
                size="sm"
                onClick={() => void seedLocal()}
                disabled={busy.has("seed") || writesOff}
              >
                {busy.has("seed") ? "Adding…" : "Add local models"}
              </Button>
              {writesOff ? (
                <p className={cn("text-xs", sealed ? "text-warning" : "text-muted-foreground")}>
                  {lockedReason}
                </p>
              ) : null}
            </div>
            <p
              role="status"
              aria-live="polite"
              className={cn(
                "text-sm",
                seedMsg ? ["mt-2", seedMsg.ok ? "text-success" : "text-destructive"] : "sr-only",
              )}
            >
              {seedMsg?.text}
            </p>
          </div>
          <div className="space-y-2 border-t border-border pt-4 text-xs text-muted-foreground">
            <p>
              This page works best in the desktop app: run{" "}
              <code className="text-foreground">openvault app</code>.
            </p>
            <p>
              Website passwords are on the{" "}
              <Link href="/vault" className={LINK}>
                Vault page
              </Link>
              .
            </p>
            <p>
              GitHub Models is retired, so it is not listed. Keyless providers (ones that need no
              key) are paused, so they are not listed either.
            </p>
          </div>
        </div>
      </details>
    </section>
  );
}
