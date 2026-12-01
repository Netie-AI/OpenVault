"use client";

import Link from "next/link";
import { useCallback, useEffect, useState, type ReactNode } from "react";
import { RefreshCw } from "lucide-react";
import { apiGet, apiPut, isApiError } from "@/lib/api/client";
import { adminRequiredMessage } from "@/keys/errors";
import { Button } from "@/components/ui/button";
import { PageContainer } from "@/components/ui/PageContainer";
import { PageHeader } from "@/components/ui/PageHeader";
import { WarningCallout } from "@/components/ui/WarningCallout";
import { cn } from "@/lib/utils";

type CortexStatus = {
  online?: boolean;
  base_url?: string;
  detail?: string;
};

type Selection = {
  primary_model?: string;
  fallback_models?: string[];
  cortex_tier?: string;
  engine_id?: string;
  notes?: string;
};

type Model = {
  id: string;
  name?: string;
  tier?: string;
  params_B?: number | null;
  source?: string;
  cortex_tier_hint?: string;
};

type ModelsPayload = {
  online?: boolean;
  base_url?: string;
  models?: Model[];
  cortex_count?: number;
};

type Engine = { id?: string; name?: string; note?: string };

type EnginesPayload = {
  source?: string;
  online?: boolean;
  engines?: unknown;
};

type Settled<T> =
  | { state: "loading" }
  | { state: "ok"; value: T }
  | { state: "error"; error: unknown };

function settle<T>(result: PromiseSettledResult<T>, empty: T): Settled<T> {
  return result.status === "fulfilled"
    ? { state: "ok", value: result.value ?? empty }
    : { state: "error", error: result.reason };
}

type Tone = "success" | "warning" | "danger" | "neutral";

const TONE: Record<Tone, { box: string; dot: string }> = {
  success: { box: "border-success-border bg-success-bg text-success", dot: "bg-success" },
  warning: { box: "border-warning-border bg-warning-bg text-warning", dot: "bg-warning" },
  danger: { box: "border-danger-border bg-danger-bg text-danger", dot: "bg-danger" },
  neutral: { box: "border-border bg-muted/40 text-muted-foreground", dot: "bg-muted-foreground/60" },
};

function StatusBadge({ tone, children }: { tone: Tone; children: ReactNode }) {
  return (
    <span
      className={cn(
        "inline-flex shrink-0 items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-xs font-medium",
        TONE[tone].box,
      )}
    >
      <span aria-hidden className={cn("size-1.5 rounded-full", TONE[tone].dot)} />
      {children}
    </span>
  );
}

function TechnicalDetails({ rows }: { rows: Array<[string, string | null | undefined]> }) {
  const shown = rows.filter((row): row is [string, string] => Boolean(row[1]));
  if (shown.length === 0) return null;
  return (
    <details className="mt-4 text-xs text-muted-foreground">
      <summary className="cursor-pointer select-none font-medium text-foreground/80 hover:text-foreground">
        Technical details
      </summary>
      <dl className="mt-2 space-y-1.5">
        {shown.map(([k, v]) => (
          <div key={k} className="min-w-0">
            <dt className="inline text-muted-foreground">{k}: </dt>
            <dd className="inline break-all font-mono text-foreground">{v}</dd>
          </div>
        ))}
      </dl>
    </details>
  );
}

function Field({ label, value }: { label: string; value: string }) {
  return (
    <div className="min-w-0">
      <p className="mb-1 text-xs text-muted-foreground">{label}</p>
      <p className="break-words text-sm font-medium text-foreground">{value}</p>
    </div>
  );
}

/** Size groups from the built-in model list, smallest first. */
const GROUPS: ReadonlyArray<{ tier: string; title: string; hint: string }> = [
  { tier: "NANO", title: "Smallest", hint: "Fastest. Runs on almost any computer." },
  { tier: "SMALL", title: "Small", hint: "Quick, and fine on most laptops." },
  { tier: "MID", title: "Medium", hint: "Needs a good graphics card." },
  { tier: "LARGE", title: "Large", hint: "Needs a lot of graphics memory." },
  { tier: "XLARGE", title: "Largest", hint: "Needs a powerful workstation or server." },
];

function groupModels(models: Model[]): Array<{ key: string; title: string; hint: string; models: Model[] }> {
  const out: Array<{ key: string; title: string; hint: string; models: Model[] }> = [];
  const fromCortex = models.filter((m) => m.source === "cortex");
  if (fromCortex.length) {
    out.push({ key: "cortex", title: "From Cortex", hint: "Models Cortex has ready.", models: fromCortex });
  }
  const local = models.filter((m) => m.source !== "cortex");
  for (const g of GROUPS) {
    const list = local.filter((m) => (m.tier || "").toUpperCase() === g.tier);
    if (list.length) out.push({ key: g.tier, title: g.title, hint: g.hint, models: list });
  }
  const known = new Set(GROUPS.map((g) => g.tier));
  const other = local.filter((m) => !known.has((m.tier || "").toUpperCase()));
  if (other.length) out.push({ key: "other", title: "Other", hint: "", models: other });
  return out;
}

function engineList(payload: EnginesPayload | undefined): Engine[] {
  const raw = payload?.engines;
  if (!Array.isArray(raw)) return [];
  return raw.filter((e): e is Engine => Boolean(e) && typeof e === "object");
}

function errorText(err: unknown, fallback: string): string {
  if (isApiError(err)) {
    if (err.kind === "network" || err.kind === "timeout") {
      return "Could not reach OpenVault. Check that it is running, then click Refresh.";
    }
    if (err.status === 401) return adminRequiredMessage();
    if (err.status === 403) {
      return "OpenVault only allows this on the computer it runs on. Open the console there.";
    }
  }
  return fallback;
}

function wasCancelled(err: unknown): boolean {
  return isApiError(err) && err.kind === "aborted";
}

export default function EnginePage() {
  const [status, setStatus] = useState<Settled<CortexStatus>>({ state: "loading" });
  const [selection, setSelection] = useState<Settled<Selection>>({ state: "loading" });
  const [models, setModels] = useState<Settled<ModelsPayload>>({ state: "loading" });
  const [engines, setEngines] = useState<Settled<EnginesPayload>>({ state: "loading" });
  const [busy, setBusy] = useState(true);
  const [round, setRound] = useState(0);
  const [saving, setSaving] = useState<string | null>(null);
  const [saveNote, setSaveNote] = useState<{ ok: boolean; text: string } | null>(null);

  const load = useCallback(async (signal: AbortSignal) => {
    const [st, sel, mod, eng] = await Promise.allSettled([
      apiGet<CortexStatus>("/api/cortex/status", { signal }),
      apiGet<Selection>("/api/orchestration/selection", { signal }),
      apiGet<ModelsPayload>("/api/cortex/models", { signal }),
      apiGet<EnginesPayload>("/api/cortex/engines", { signal }),
    ]);
    if (signal.aborted) return;
    const results = [st, sel, mod, eng];
    if (results.some((r) => r.status === "rejected" && wasCancelled(r.reason))) return;
    setStatus(settle(st, {}));
    setSelection(settle(sel, {}));
    setModels(settle(mod, {}));
    setEngines(settle(eng, {}));
    setBusy(false);
  }, []);

  useEffect(() => {
    const ctrl = new AbortController();
    void load(ctrl.signal);
    return () => ctrl.abort();
  }, [load, round]);

  function refresh() {
    setBusy(true);
    setSaveNote(null);
    setRound((n) => n + 1);
  }

  const modelList = models.state === "ok" ? models.value.models ?? [] : [];
  const engineRows = engineList(engines.state === "ok" ? engines.value : undefined);
  const current = selection.state === "ok" ? selection.value : null;
  const nameOf = (id: string) => modelList.find((m) => m.id === id)?.name || id;

  async function chooseModel(model: Model) {
    if (!current) return;
    setSaving(model.id);
    setSaveNote(null);
    try {
      const saved = await apiPut<Selection>("/api/orchestration/selection", {
        primary_model: model.id,
        fallback_models: (current.fallback_models ?? []).filter((id) => id !== model.id),
        cortex_tier: model.cortex_tier_hint || current.cortex_tier || "T1",
        engine_id: current.engine_id || "ollama",
        notes: current.notes ?? "",
      });
      setSelection({ state: "ok", value: saved ?? {} });
      setSaveNote({ ok: true, text: `${model.name || model.id} is now the main model.` });
    } catch (err) {
      setSaveNote({
        ok: false,
        text: errorText(err, "Could not change the model. Click Refresh, then try again."),
      });
    } finally {
      setSaving(null);
    }
  }

  // Cortex is only "connected" when it answers and also shares its models.
  let cortex: { tone: Tone; label: string; text: string };
  if (status.state === "loading" || busy) {
    cortex = { tone: "neutral", label: "Checking...", text: "Checking whether Cortex is running..." };
  } else if (status.state === "error") {
    cortex = {
      tone: "neutral",
      label: "Could not check",
      text: errorText(status.error, "Could not check Cortex. Click Refresh to try again."),
    };
  } else if (status.value.online && models.state === "ok" && models.value.online !== false) {
    cortex = { tone: "success", label: "Connected", text: "Cortex is running and shared its models." };
  } else if (status.value.online) {
    cortex = {
      tone: "warning",
      label: "Partly connected",
      text: "Cortex answers, but did not share its models. The list below is the one built into OpenVault.",
    };
  } else {
    cortex = {
      tone: "danger",
      label: "Not connected",
      text: "Cortex is not running. You can still pick a model now. It is used once Cortex starts.",
    };
  }

  const engineName = (id: string | undefined) => {
    if (!id) return "Not chosen yet";
    const hit = engineRows.find((e) => e.id === id);
    return hit?.name || id.charAt(0).toUpperCase() + id.slice(1);
  };
  const fallbacks = current?.fallback_models ?? [];
  const groups = groupModels(modelList);

  return (
    <PageContainer>
      <PageHeader
        title="Engine"
        description="Choose the AI model your apps use. Cortex, the AI engine on this computer, runs it."
      />

      <div className="space-y-6">
        <section data-glass aria-labelledby="cortex-title" className="rounded-2xl border border-border bg-card p-5">
          <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <h2 id="cortex-title" className="text-sm font-semibold text-foreground">
                  Cortex
                </h2>
                <StatusBadge tone={cortex.tone}>{cortex.label}</StatusBadge>
              </div>
              <p className="mt-1 text-sm text-muted-foreground">{cortex.text}</p>
              {engineRows.length > 0 ? (
                <p className="mt-1 text-sm text-muted-foreground">
                  Engines it can use: {engineRows.map((e) => e.name || e.id).join(", ")}.
                </p>
              ) : null}
            </div>
            <Button size="sm" variant="outline" disabled={busy} onClick={refresh} className="shrink-0 self-start">
              <RefreshCw className={cn("size-3.5", busy && "animate-spin")} />
              {busy ? "Checking..." : "Refresh"}
            </Button>
          </div>
          <TechnicalDetails
            rows={[
              ["Address", status.state === "ok" ? status.value.base_url : null],
              ["Health check", status.state === "ok" ? status.value.detail : null],
              ["Model list online", models.state === "ok" ? String(models.value.online ?? false) : null],
              ["Engine list source", engines.state === "ok" ? engines.value.source : null],
            ]}
          />
        </section>

        <section data-glass aria-labelledby="in-use-title" className="rounded-2xl border border-border bg-card p-5">
          <h2 id="in-use-title" className="mb-4 text-sm font-semibold text-foreground">
            Model in use
          </h2>
          {selection.state === "loading" ? (
            <p className="text-sm text-muted-foreground">Checking...</p>
          ) : selection.state === "error" ? (
            <p className="text-sm text-muted-foreground">
              {errorText(selection.error, "Could not load the model in use. Click Refresh to try again.")}
            </p>
          ) : (
            <>
              <div className="grid gap-4 sm:grid-cols-3">
                <Field
                  label="Main model"
                  value={current?.primary_model ? nameOf(current.primary_model) : "None chosen yet"}
                />
                <Field label="Runs on" value={engineName(current?.engine_id)} />
                <Field
                  label="Backup models"
                  value={fallbacks.length > 0 ? fallbacks.map(nameOf).join(", ") : "None"}
                />
              </div>
              {current?.notes ? <p className="mt-4 text-sm text-muted-foreground">{current.notes}</p> : null}
              <TechnicalDetails
                rows={[
                  ["Model id", current?.primary_model],
                  ["Engine id", current?.engine_id],
                  ["Cortex tier", current?.cortex_tier],
                ]}
              />
            </>
          )}
        </section>

        <section data-glass aria-labelledby="choose-title" className="rounded-2xl border border-border bg-card p-5">
          <h2 id="choose-title" className="text-sm font-semibold text-foreground">
            Choose a model
          </h2>
          <p className="mt-1 text-sm text-muted-foreground">
            Bigger models give better answers but need a stronger computer.
          </p>

          {saveNote ? (
            <p
              role="status"
              className={cn("mt-3 text-sm", saveNote.ok ? "text-success" : "text-danger")}
            >
              {saveNote.text}
            </p>
          ) : null}

          {models.state === "loading" ? (
            <p className="mt-4 text-sm text-muted-foreground">Loading models...</p>
          ) : models.state === "error" ? (
            <WarningCallout
              tone="danger"
              className="mt-4"
              title="Could not load the model list"
              description={errorText(models.error, "Click Refresh to try again.")}
            />
          ) : groups.length === 0 ? (
            <WarningCallout
              tone="info"
              className="mt-4"
              title="No models yet"
              description="Start Cortex to see the models it has, or add a key so your apps can use a hosted model."
              actions={
                <Button asChild size="sm" variant="outline">
                  <Link href="/keys">Add a key</Link>
                </Button>
              }
            />
          ) : (
            <div className="mt-4 grid gap-4 lg:grid-cols-2">
              {groups.map((group) => (
                <div key={group.key} className="rounded-xl border border-border bg-background/40 p-4">
                  <h3 className="text-sm font-medium text-foreground">{group.title}</h3>
                  {group.hint ? <p className="mt-0.5 text-xs text-muted-foreground">{group.hint}</p> : null}
                  <ul className="mt-3 divide-y divide-border">
                    {group.models.map((m) => {
                      const inUse = current?.primary_model === m.id;
                      return (
                        <li key={m.id} className="flex items-center justify-between gap-3 py-2">
                          <div className="min-w-0">
                            <p className="truncate text-sm text-foreground" title={m.name || m.id}>
                              {m.name || m.id}
                            </p>
                            {typeof m.params_B === "number" ? (
                              <p className="text-xs text-muted-foreground">Size {m.params_B}B</p>
                            ) : null}
                          </div>
                          {inUse ? (
                            <StatusBadge tone="success">In use</StatusBadge>
                          ) : (
                            <Button
                              size="sm"
                              variant="outline"
                              className="shrink-0"
                              disabled={saving !== null || !current}
                              onClick={() => void chooseModel(m)}
                              aria-label={`Use ${m.name || m.id}`}
                            >
                              {saving === m.id ? "Saving..." : "Use this model"}
                            </Button>
                          )}
                        </li>
                      );
                    })}
                  </ul>
                </div>
              ))}
            </div>
          )}
        </section>
      </div>
    </PageContainer>
  );
}
