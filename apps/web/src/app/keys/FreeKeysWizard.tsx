"use client";

/**
 * FreeRoute Get free keys onboard wizard (#60).
 *
 * Prefer Electron `openvault app` (STATUS: :3010 hang). Reuses POST /api/keys,
 * /api/keys/{id}/precheck, and seed-essentials. .env import is parsed here.
 * Site passwords are not this wizard — they live on /api/secrets*.
 * Retired inference APIs are not listed. Save never waits on CF /models 405.
 *
 * Layout: one row per provider. Name and Register on the first line, then the
 * paste field and Install on the second line.
 */

import { useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { Check, ExternalLink } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { apiGet, isApiError } from "@/lib/api/client";
import {
  createKey,
  listKeys,
  precheckKey,
  seedEssentials,
  type KeyRow,
} from "@/lib/api/keys";
import { EnvTextImport } from "@/components/vault/EnvTextImport";
import { rememberRegisterIntent } from "@/lib/vault/registerIntent";
import {
  FREE_KEYS_ONBOARD,
  composeCloudflareWorkersAiBase,
  isProbeMismatchWarn,
  type FreeKeyOnboardRow,
} from "@/lib/vault/freeKeysOnboard";

const CARD = "rounded-xl border border-border bg-card";
const PAD = "p-6";
const H2 = "text-base font-semibold tracking-tight text-foreground";
const LEAD = "mt-1 text-sm text-muted-foreground";
const STEP_N =
  "flex size-7 shrink-0 items-center justify-center rounded-full bg-primary/10 text-sm font-semibold text-primary";
const DONE_N =
  "flex size-7 shrink-0 items-center justify-center rounded-full bg-success/15 text-success";
const BADGE = "rounded-full px-2 py-0.5 text-[11px] font-medium";
const META = "font-mono text-[11px] break-all text-muted-foreground";

const ADMIN_RETRY = "Needs admin access. Paste the admin token above and it will retry.";

type OnboardResponse = {
  providers?: FreeKeyOnboardRow[];
  github_models?: string;
};

type Drafts = Record<string, { secret: string; accountId: string; msg: string; warn: string }>;

function emptyDraft(): { secret: string; accountId: string; msg: string; warn: string } {
  return { secret: "", accountId: "", msg: "", warn: "" };
}

export function FreeKeysWizard({
  focusProvider = "",
  sealed = true,
  onNeedsAdmin,
}: {
  focusProvider?: string;
  sealed?: boolean;
  /** Called on a 401 with the action to re-run once admin access is set. */
  onNeedsAdmin?: (retry?: () => void) => void;
}) {
  const [rows, setRows] = useState<FreeKeyOnboardRow[]>([...FREE_KEYS_ONBOARD]);
  const [keys, setKeys] = useState<KeyRow[]>([]);
  const [drafts, setDrafts] = useState<Drafts>({});
  const [busy, setBusy] = useState<string | null>(null);
  const [seedMsg, setSeedMsg] = useState("");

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

  const installedCount = rows.filter((row) => installed.has(row.id)).length;

  function patchDraft(id: string, patch: Partial<Drafts[string]>) {
    setDrafts((d) => ({ ...d, [id]: { ...emptyDraft(), ...d[id], ...patch } }));
  }

  async function installRow(row: FreeKeyOnboardRow) {
    const draft = drafts[row.id] ?? emptyDraft();
    const secret = draft.secret.trim();
    if (!secret) {
      patchDraft(row.id, { msg: "Paste the key you copied after register" });
      return;
    }
    let baseUrl = row.default_base_url;
    if (row.needs_account_id) {
      try {
        baseUrl = composeCloudflareWorkersAiBase(draft.accountId);
      } catch (err) {
        patchDraft(row.id, { msg: err instanceof Error ? err.message : "Need a Cloudflare Account ID" });
        return;
      }
    }
    setBusy(row.id);
    patchDraft(row.id, { msg: "", warn: "" });
    try {
      const created = await createKey({
        label: row.label,
        provider: row.add_key_provider,
        secret,
        role: "free",
        base_url: baseUrl,
        custody: "pooled",
      });
      patchDraft(row.id, { secret: "", msg: `Installed ${row.label} into the vault.` });
      await refreshKeys();
      // Fire-and-forget: 405 on CF /models is a warn, never un-saves the row.
      try {
        const probe = await precheckKey(created.id);
        const errText = probe.error || probe.detail || "";
        if (isProbeMismatchWarn(errText) || (probe.status === "ok" && errText.includes("405"))) {
          patchDraft(row.id, {
            warn: "Saved. GET /models returned 405 — probe mismatch, not a dead key.",
          });
        } else if (probe.status && probe.status !== "ok" && probe.status !== "unknown") {
          patchDraft(row.id, { warn: `Saved. Precheck: ${probe.status}${errText ? ` (${errText})` : ""}` });
        }
      } catch {
        patchDraft(row.id, { warn: "Saved. Precheck skipped (offline or sealed)." });
      }
    } catch (err) {
      if (isApiError(err) && err.status === 401) {
        patchDraft(row.id, { msg: ADMIN_RETRY });
        onNeedsAdmin?.(() => void installRow(row));
      } else {
        patchDraft(row.id, { msg: isApiError(err) ? err.message : "Could not install that key" });
      }
    } finally {
      setBusy(null);
    }
  }

  async function seedLocal() {
    setBusy("seed");
    setSeedMsg("");
    try {
      await seedEssentials();
      setSeedMsg("Local Ollama/Cortex placeholders seeded. No cloud keys invented.");
    } catch (err) {
      if (isApiError(err) && err.status === 401) {
        setSeedMsg(ADMIN_RETRY);
        onNeedsAdmin?.(() => void seedLocal());
      } else {
        setSeedMsg(isApiError(err) ? err.message : "Seed failed");
      }
    } finally {
      setBusy(null);
    }
  }

  return (
    <section id="keypath-free" data-testid="free-screen" className="space-y-4">
      <div className={`${CARD} ${PAD}`}>
        <h2 className={H2}>Get free keys</h2>
        <p className={LEAD}>
          Prefer <code className="text-foreground">openvault app</code>. Two steps per provider.
          Groq first. One OpenVault.
        </p>
        <ol className="mt-5 grid gap-3 sm:grid-cols-2">
          <li data-testid="free-step-1" className="flex gap-3 rounded-lg border border-border p-3">
            <span className={STEP_N}>1</span>
            <div>
              <p className="text-sm font-medium text-foreground">Register</p>
              <p className="mt-0.5 text-xs text-muted-foreground">
                Open the provider sign-up page and copy the key it shows you.
              </p>
            </div>
          </li>
          <li data-testid="free-step-2" className="flex gap-3 rounded-lg border border-border p-3">
            <span className={STEP_N}>2</span>
            <div>
              <p className="text-sm font-medium text-foreground">Install</p>
              <p className="mt-0.5 text-xs text-muted-foreground">
                Paste it below. OpenVault saves it as a free, pooled key and runs a quick check.
                A Cloudflare 405 does not fail the save.
              </p>
            </div>
          </li>
        </ol>
        <p className="mt-4 text-xs text-muted-foreground">
          GitHub Models is retired and not listed. Keyless hops are parked. Site logins are not
          this wizard — they live on{" "}
          <Link href="/vault" className="text-foreground underline-offset-2 hover:underline">
            /vault
          </Link>
          .
        </p>
        {sealed ? (
          <p className="mt-3 text-sm text-warning">Unseal the vault to install keys.</p>
        ) : null}
      </div>

      <div className={CARD}>
        <div className="flex items-center justify-between gap-3 border-b border-border px-6 py-4">
          <div className="min-w-0">
            <h2 className={H2}>Providers</h2>
            <p className="mt-0.5 text-xs text-muted-foreground">
              Locked order. Role free, custody pooled for FreeRoute.
            </p>
          </div>
          <span className="shrink-0 rounded-full bg-muted px-2.5 py-1 text-xs font-medium tabular-nums text-muted-foreground">
            {installedCount} of {rows.length} installed
          </span>
        </div>
        <ol className="divide-y divide-border" data-testid="free-keys-checklist">
          {rows.map((row, index) => {
            const draft = drafts[row.id] ?? emptyDraft();
            const done = installed.has(row.id);
            const focused = focusProvider === row.id || (index === 0 && !focusProvider);
            return (
              <li
                key={row.id}
                data-onboard-id={row.id}
                className={`px-6 py-4 ${focused && !done ? "bg-primary/[0.04]" : ""}`}
              >
                <div className="flex items-start gap-3">
                  <span className={done ? DONE_N : STEP_N}>
                    {done ? <Check className="size-4" /> : index + 1}
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <p className="text-sm font-semibold text-foreground">{row.label}</p>
                      {row.required_first ? (
                        <span className={`${BADGE} bg-primary/10 text-primary`}>Start here</span>
                      ) : null}
                      {done ? (
                        <span className={`${BADGE} bg-success/15 text-success`}>Installed</span>
                      ) : null}
                    </div>
                    {row.notes ? (
                      <p className="mt-0.5 text-xs text-muted-foreground">{row.notes}</p>
                    ) : null}
                  </div>
                  <Button asChild variant="outline" size="sm" className="shrink-0">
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
                      Register
                      <ExternalLink />
                    </a>
                  </Button>
                </div>

                <div className="mt-3 flex flex-col gap-2 sm:flex-row sm:items-center sm:pl-10">
                  {row.needs_account_id ? (
                    <>
                      <Label htmlFor={`cf-account-${row.id}`} className="sr-only">
                        Cloudflare Account ID (not a secret)
                      </Label>
                      <Input
                        id={`cf-account-${row.id}`}
                        autoComplete="off"
                        spellCheck={false}
                        placeholder="Cloudflare Account ID (not a secret)"
                        className="h-9 rounded-lg sm:w-64"
                        value={draft.accountId}
                        onChange={(e) => patchDraft(row.id, { accountId: e.target.value })}
                      />
                    </>
                  ) : null}
                  <Label htmlFor={`free-secret-${row.id}`} className="sr-only">
                    Paste key
                  </Label>
                  <Input
                    id={`free-secret-${row.id}`}
                    type="password"
                    autoComplete="off"
                    spellCheck={false}
                    placeholder={`Paste your ${row.label} key`}
                    className="h-9 flex-1 rounded-lg"
                    value={draft.secret}
                    onChange={(e) => patchDraft(row.id, { secret: e.target.value })}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") void installRow(row);
                    }}
                  />
                  <Button
                    className="h-9 shrink-0 rounded-lg"
                    onClick={() => void installRow(row)}
                    disabled={busy === row.id || sealed || !draft.secret.trim()}
                  >
                    {busy === row.id ? "Saving…" : "Install"}
                  </Button>
                </div>

                <details className="mt-2 text-xs text-muted-foreground sm:pl-10">
                  <summary className="w-fit cursor-pointer select-none hover:text-foreground">
                    Details
                  </summary>
                  <div className="mt-1 space-y-0.5">
                    <p className={META} data-testid={`free-meta-${row.id}`}>
                      provider={row.add_key_provider} · role=free · custody=pooled
                    </p>
                    <p className={META} data-testid={`free-base-${row.id}`}>
                      base {row.default_base_url}
                    </p>
                  </div>
                </details>
                {draft.msg ? (
                  <p role="status" className="mt-2 text-xs text-muted-foreground sm:pl-10">
                    {draft.msg}
                  </p>
                ) : null}
                {draft.warn ? (
                  <p className="mt-1 text-xs text-warning sm:pl-10">{draft.warn}</p>
                ) : null}
              </li>
            );
          })}
        </ol>
      </div>

      <div className={`${CARD} ${PAD}`}>
        <h2 className={H2}>Import a .env</h2>
        <p className={LEAD}>
          Parsed in this browser. Known provider names are masked, then added with{" "}
          <code className="text-foreground">POST /api/keys</code>. Provider cards stay on
          Providers.
        </p>
        <div className="mt-4">
          <EnvTextImport
            disabled={sealed}
            onImported={() => void refreshKeys()}
            onNeedsAdmin={onNeedsAdmin}
          />
        </div>
      </div>

      <div className={`${CARD} ${PAD}`}>
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <div className="min-w-0">
            <h2 className={H2}>Local slots</h2>
            <p className={LEAD}>
              seed-essentials only creates Ollama/Cortex placeholders. It does not invent cloud
              keys or ov_ tokens. Keyless hops stay parked.
            </p>
          </div>
          <Button
            variant="outline"
            className="shrink-0"
            onClick={() => void seedLocal()}
            disabled={busy === "seed" || sealed}
          >
            {busy === "seed" ? "Seeding..." : "Seed local placeholders"}
          </Button>
        </div>
        {seedMsg ? (
          <p role="status" className="mt-3 text-xs text-muted-foreground">
            {seedMsg}
          </p>
        ) : null}
      </div>
    </section>
  );
}
