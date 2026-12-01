"use client";

/**
 * Free keys tab: connect free AI providers one row at a time.
 *
 * One row per provider in the locked order: name and status first, the two
 * steps (Register, Install) only when the row is open, wire details folded
 * away. The first provider not yet connected opens by default.
 *
 * Reuses POST /api/keys, /api/keys/{id}/precheck, and seed-essentials. .env
 * import is parsed here. Site passwords are not this wizard; they live on
 * /api/secrets*. Retired inference APIs are not listed. The quick test runs
 * after the save finishes, so Save never waits on it.
 */

import { useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { Check, ChevronDown, ExternalLink, Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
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

const CARD = "rounded-2xl border border-border bg-card p-5 sm:p-6";
const H2 = "text-lg font-semibold tracking-tight text-foreground";
const LEAD = "mt-1 text-sm text-muted-foreground";
const STEP_N =
  "flex size-6 shrink-0 items-center justify-center rounded-full bg-primary/10 text-xs font-semibold text-primary";
const META = "font-mono text-[11px] break-all text-muted-foreground";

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
    return {
      ok: "Saved to the vault.",
      info: `${label} does not support our quick test, so this key was not checked. That is normal.`,
    };
  }
  switch (probe.status) {
    case "ok":
      return { ok: "Saved and tested. The key works." };
    case "auth_fail":
      return {
        ok: "Saved to the vault.",
        warn: `${label} rejected the key. Check that you copied all of it, or make a new key.`,
      };
    case "rate_limit":
      return {
        ok: "Saved to the vault.",
        info: `${label} says you hit its limit for now. The key should work again later.`,
      };
    case "error":
      return {
        ok: "Saved to the vault.",
        warn: "The quick test failed. You can test the key again on the Vault page.",
      };
    default:
      return { ok: "Saved to the vault." };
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
  const [rows, setRows] = useState<FreeKeyOnboardRow[]>([...FREE_KEYS_ONBOARD]);
  const [keys, setKeys] = useState<KeyRow[]>([]);
  const [drafts, setDrafts] = useState<Drafts>({});
  const [busy, setBusy] = useState<string | null>(null);
  const [seedMsg, setSeedMsg] = useState<{ ok: boolean; text: string } | null>(null);

  const refreshKeys = useCallback(async () => {
    try {
      setKeys(await listKeys());
    } catch {
      /* sealed or unreachable — checklist still works */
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
          ok: "Saved to the vault.",
          info:
            isApiError(err) && err.status === 401
              ? "Not tested yet. This browser is not signed in, so the quick test did not run."
              : "Not tested yet. The quick test could not run, so this key was not checked.",
        });
      });
  }

  async function installRow(row: FreeKeyOnboardRow) {
    const draft = drafts[row.id] ?? emptyDraft();
    const secret = draft.secret.trim();
    const cleared = { msg: "", ok: "", warn: "", info: "" };
    if (!secret) {
      patchDraft(row.id, { ...cleared, msg: `Paste the key you created on ${row.label} first.` });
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
    setBusy(row.id);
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
      patchDraft(row.id, { secret: "", ok: "Saved to the vault. Running a quick test…" });
    } catch (err) {
      if (isApiError(err) && err.status === 401) onAdminNeeded?.();
      patchDraft(row.id, { msg: keyActionError(err, "Could not save that key. Try again.") });
    } finally {
      setBusy(null);
    }
    if (!createdId) return;
    void refreshKeys();
    runQuickTest(row, createdId);
  }

  async function seedLocal() {
    setBusy("seed");
    setSeedMsg(null);
    try {
      await seedEssentials();
      setSeedMsg({
        ok: true,
        text: "Added Ollama and Cortex. OpenVault uses them when they are running on this computer.",
      });
      void refreshKeys();
    } catch (err) {
      if (isApiError(err) && err.status === 401) onAdminNeeded?.();
      setSeedMsg({ ok: false, text: keyActionError(err, "Could not add local models. Try again.") });
    } finally {
      setBusy(null);
    }
  }

  return (
    <section id="keypath-free" data-testid="free-screen" className="max-w-3xl space-y-4">
      <div className={CARD}>
        <div className="flex items-start justify-between gap-4">
          <div className="min-w-0">
            <h2 className={H2}>Free AI keys</h2>
            <p className={LEAD}>
              Connect free AI providers so your requests always have somewhere to go. Each one
              takes about a minute.
            </p>
          </div>
          <div className="shrink-0 text-right" data-testid="free-progress">
            <p className="text-2xl font-semibold tabular-nums text-foreground">
              {connected}
              <span className="text-base font-normal text-muted-foreground">/{rows.length}</span>
            </p>
            <p className="text-xs text-muted-foreground">connected</p>
          </div>
        </div>
        <div
          className="mt-4 h-1.5 overflow-hidden rounded-full bg-muted"
          role="progressbar"
          aria-label="Free providers connected"
          aria-valuemin={0}
          aria-valuemax={rows.length}
          aria-valuenow={connected}
        >
          <div
            className="h-full rounded-full bg-success-solid transition-[width] duration-300"
            style={{ width: `${rows.length ? (connected / rows.length) * 100 : 0}%` }}
          />
        </div>
        <ol className="mt-5 grid gap-3 sm:grid-cols-2">
          <li data-testid="free-step-1" className="flex gap-3">
            <span className={STEP_N}>1</span>
            <div>
              <p className="text-sm font-medium text-foreground">Register</p>
              <p className="text-sm text-muted-foreground">
                Open the provider&apos;s site and create a free key.
              </p>
            </div>
          </li>
          <li data-testid="free-step-2" className="flex gap-3">
            <span className={STEP_N}>2</span>
            <div>
              <p className="text-sm font-medium text-foreground">Install</p>
              <p className="text-sm text-muted-foreground">
                Paste it here. OpenVault encrypts it and runs a quick test.
              </p>
            </div>
          </li>
        </ol>
        {sealed ? (
          <p className="mt-4 rounded-lg border border-warning-border bg-warning-bg px-3 py-2 text-sm text-warning">
            The vault is locked. Unlock it at the top of the page to save keys.
          </p>
        ) : null}
      </div>

      <ol className="space-y-2" data-testid="free-keys-checklist">
        {rows.map((row) => {
          const draft = drafts[row.id] ?? emptyDraft();
          const done = installed.has(row.id);
          const open = activeId === row.id;
          const panelId = `free-panel-${row.id}`;
          const next = rows.find((other) => other.id !== row.id && !installed.has(other.id));
          const hint = freeKeyHint(row.id);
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
                className="flex w-full items-center gap-3 rounded-2xl px-4 py-3 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
                aria-expanded={open}
                aria-controls={panelId}
                onClick={() => setOpenId(open ? null : row.id)}
              >
                <span
                  aria-hidden
                  className={cn(
                    "flex size-9 shrink-0 items-center justify-center rounded-xl text-sm font-semibold",
                    done ? "bg-success-bg text-success" : "bg-primary/10 text-primary",
                  )}
                >
                  {done ? <Check className="size-4" /> : row.label.slice(0, 1)}
                </span>
                <span className="min-w-0 flex-1">
                  <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
                    <span className="font-medium text-foreground">{row.label}</span>
                    {row.required_first && !done ? (
                      <span className="rounded-full bg-primary/10 px-2 py-0.5 text-[11px] font-medium text-primary">
                        Start here
                      </span>
                    ) : null}
                    <span
                      className={cn(
                        "inline-flex items-center gap-1 text-[11px] sm:hidden",
                        done ? "text-success" : "text-muted-foreground",
                      )}
                    >
                      <span
                        aria-hidden
                        className={cn(
                          "size-1.5 rounded-full",
                          done ? "bg-success-solid" : "bg-muted-foreground/40",
                        )}
                      />
                      {done ? "Connected" : "Not connected"}
                    </span>
                  </span>
                  {!open && hint ? (
                    <span className="mt-0.5 line-clamp-1 text-xs text-muted-foreground">
                      {hint}
                    </span>
                  ) : null}
                </span>
                {done ? (
                  <span className="hidden shrink-0 rounded-full border border-success-border bg-success-bg px-2 py-0.5 text-xs font-medium text-success sm:inline">
                    Connected
                  </span>
                ) : (
                  <span className="hidden shrink-0 rounded-full border border-border px-2 py-0.5 text-xs text-muted-foreground sm:inline">
                    Not connected
                  </span>
                )}
                <ChevronDown
                  aria-hidden
                  className={cn(
                    "size-4 shrink-0 text-muted-foreground transition-transform",
                    open && "rotate-180",
                  )}
                />
              </button>

              {open ? (
                <div id={panelId} className="space-y-4 border-t border-border px-4 pb-4 pt-4">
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
                            placeholder="32 letters and numbers from your Cloudflare dashboard"
                            value={draft.accountId}
                            onChange={(e) =>
                              patchDraft(row.id, { accountId: e.target.value, msg: "" })
                            }
                          />
                          <p className="text-xs text-muted-foreground">
                            This ID is not secret. You also need an API token, pasted below.
                          </p>
                        </div>
                      ) : null}
                      <div className="space-y-1.5">
                        <Label htmlFor={`free-secret-${row.id}`}>
                          {row.needs_account_id ? "Paste the API token" : "Paste the key"}
                        </Label>
                        <div className="flex flex-col gap-2 sm:flex-row">
                          <Input
                            id={`free-secret-${row.id}`}
                            type="password"
                            autoComplete="off"
                            spellCheck={false}
                            placeholder={`The key from ${row.label}`}
                            className="sm:flex-1"
                            value={draft.secret}
                            onChange={(e) => patchDraft(row.id, { secret: e.target.value, msg: "" })}
                            onKeyDown={(e) => {
                              if (e.key === "Enter" && busy !== row.id && !writesOff) {
                                void installRow(row);
                              }
                            }}
                          />
                          <Button
                            onClick={() => void installRow(row)}
                            disabled={busy === row.id || writesOff}
                          >
                            {busy === row.id ? (
                              <>
                                <Loader2 aria-hidden className="animate-spin" />
                                Saving…
                              </>
                            ) : done ? (
                              "Save another key"
                            ) : (
                              "Save key"
                            )}
                          </Button>
                        </div>
                      </div>
                      <div aria-live="polite" className="space-y-1 empty:hidden">
                        {draft.ok ? (
                          <p className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm text-success">
                            <span>{draft.ok}</span>
                            {next ? (
                              <button
                                type="button"
                                className="font-medium text-foreground underline-offset-2 hover:underline"
                                onClick={() => setOpenId(next.id)}
                              >
                                Next: {next.label} →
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

                  <details className="group text-xs text-muted-foreground">
                    <summary className="cursor-pointer select-none hover:text-foreground">
                      Technical details
                    </summary>
                    <div className="mt-2 space-y-1 rounded-lg bg-muted/50 p-3">
                      <p className={META} data-testid={`free-meta-${row.id}`}>
                        provider={row.add_key_provider} · role=free · custody=pooled
                      </p>
                      <p className={META} data-testid={`free-base-${row.id}`}>
                        base {row.default_base_url}
                      </p>
                      {row.notes ? <p className={META}>{row.notes}</p> : null}
                    </div>
                  </details>
                </div>
              ) : null}
            </li>
          );
        })}
      </ol>

      <div className={CARD}>
        <h2 className={H2}>Already have keys?</h2>
        <p className={LEAD}>
          Paste the contents of a .env file and OpenVault saves the AI keys it recognises. The
          file is read in this browser, and the list never shows a full key.
        </p>
        <div className="mt-4">
          <EnvTextImport disabled={writesOff} onImported={() => void refreshKeys()} />
        </div>
        <div className="mt-5 border-t border-border pt-4">
          <p className="text-sm font-medium text-foreground">Models on this computer</p>
          <p className="mt-1 text-sm text-muted-foreground">
            Let OpenVault use AI models that run on this computer (Ollama and Cortex). No online
            account or key is needed.
          </p>
          <Button
            className="mt-3"
            variant="outline"
            size="sm"
            onClick={() => void seedLocal()}
            disabled={busy === "seed" || writesOff}
          >
            {busy === "seed" ? "Adding…" : "Add local models"}
          </Button>
          {seedMsg ? (
            <p
              role="status"
              className={cn("mt-2 text-sm", seedMsg.ok ? "text-success" : "text-destructive")}
            >
              {seedMsg.text}
            </p>
          ) : null}
        </div>
      </div>

      <div className="space-y-2 px-1 text-xs text-muted-foreground">
        <p>
          Tip: the desktop app (run <code className="text-foreground">openvault app</code>) is the
          most reliable way to use this page. Website passwords are on the{" "}
          <Link href="/vault" className="text-foreground underline-offset-2 hover:underline">
            Vault page
          </Link>
          .
        </p>
        <TechnicalDetails>
          <p className="rounded-lg bg-muted/50 p-3">
            GitHub Models is retired, so it is not listed. Keyless providers (ones that need no
            key) are paused for now, so they are not listed either.
          </p>
        </TechnicalDetails>
      </div>
    </section>
  );
}
