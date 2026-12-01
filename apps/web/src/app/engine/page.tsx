"use client";

import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { RefreshCw } from "lucide-react";
import { apiGet, apiPut, isApiError } from "@/lib/api/client";
import { adminRequiredMessage } from "@/keys/errors";
import { AdminRequiredNotice } from "@/components/shared/AdminRequiredNotice";
import { TechnicalDetails } from "@/components/shared/TechnicalDetails";
import { Button } from "@/components/ui/button";
import { PageContainer } from "@/components/ui/PageContainer";
import { PageHeader } from "@/components/ui/PageHeader";
import { StatusBadge, type StatusTone } from "@/components/ui/StatusBadge";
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

function Field({ label, value }: { label: string; value: string }) {
  return (
    <div className="min-w-0">
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className="mt-0.5 break-words text-sm font-medium text-foreground">{value}</dd>
    </div>
  );
}

/** Size groups from the built-in model list, smallest first. */
const GROUPS: ReadonlyArray<{ tier: string; title: string; hint: string }> = [
  { tier: "NANO", title: "Smallest", hint: "Runs on almost any computer." },
  { tier: "SMALL", title: "Small", hint: "Fine on most laptops." },
  { tier: "MID", title: "Medium", hint: "Needs a good graphics card." },
  { tier: "LARGE", title: "Large", hint: "Needs a lot of graphics memory." },
  { tier: "XLARGE", title: "Largest", hint: "Needs a workstation or server." },
];

function groupModels(models: Model[]): Array<{ key: string; title: string; hint: string; models: Model[] }> {
  const out: Array<{ key: string; title: string; hint: string; models: Model[] }> = [];
  const fromCortex = models.filter((m) => m.source === "cortex");
  if (fromCortex.length) {
    out.push({ key: "cortex", title: "Ready in Cortex", hint: "", models: fromCortex });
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

function needsSignIn(err: unknown): boolean {
  return isApiError(err) && err.status === 401;
}

function errorText(err: unknown, fallback: string): string {
  if (isApiError(err)) {
    if (err.kind === "network" || err.kind === "timeout") {
      return "OpenVault is not answering. Make sure it is running, then press Refresh.";
    }
    if (err.status === 401) return adminRequiredMessage();
    if (err.status === 403) {
      return "This only works on the computer OpenVault runs on. Open the console there.";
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
  const [saveNeedsSignIn, setSaveNeedsSignIn] = useState(false);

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

  // A success note is a short confirmation; it clears itself.
  useEffect(() => {
    if (!saveNote?.ok) return;
    const t = window.setTimeout(() => setSaveNote(null), 5000);
    return () => window.clearTimeout(t);
  }, [saveNote]);

  function refresh() {
    setBusy(true);
    setSaveNote(null);
    setSaveNeedsSignIn(false);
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
    setSaveNeedsSignIn(false);
    try {
      const saved = await apiPut<Selection>("/api/orchestration/selection", {
        primary_model: model.id,
        fallback_models: (current.fallback_models ?? []).filter((id) => id !== model.id),
        cortex_tier: model.cortex_tier_hint || current.cortex_tier || "T1",
        engine_id: current.engine_id || "ollama",
        notes: current.notes ?? "",
      });
      setSelection({ state: "ok", value: saved ?? {} });
      setSaveNote({ ok: true, text: `Now using ${model.name || model.id}.` });
    } catch (err) {
      setSaveNeedsSignIn(needsSignIn(err));
      setSaveNote({
        ok: false,
        text: errorText(err, "Could not switch the model. Press Refresh, then try again."),
      });
    } finally {
      setSaving(null);
    }
  }

  // Cortex only counts as working when it answers and also shares its models.
  let cortex: { tone: StatusTone; label: string; text: string | null };
  if (status.state === "loading" || busy) {
    cortex = { tone: "neutral", label: "Checking...", text: null };
  } else if (status.state === "error") {
    cortex = {
      tone: "neutral",
      label: "Can't check",
      text: needsSignIn(status.error)
        ? null
        : errorText(status.error, "Could not reach Cortex. Press Refresh to try again."),
    };
  } else if (status.value.online && models.state === "ok" && models.value.online !== false) {
    cortex = { tone: "success", label: "Working", text: null };
  } else if (status.value.online) {
    // A failed model list says so in its own card; the built-in list is not shown then.
    cortex = {
      tone: "warning",
      label: "Needs attention",
      text:
        models.state === "error"
          ? null
          : "Cortex answered but sent no model list. Showing the built-in list.",
    };
  } else {
    cortex = {
      tone: "danger",
      label: "Not running",
      text: "Start Cortex to run models. You can still pick one now.",
    };
  }

  const engineName = (id: string | undefined) => {
    if (!id) return "Not chosen";
    const hit = engineRows.find((e) => e.id === id);
    return hit?.name || id.charAt(0).toUpperCase() + id.slice(1);
  };
  const fallbacks = current?.fallback_models ?? [];
  const groups = groupModels(modelList);
  const loadNeedsSignIn =
    (status.state === "error" && needsSignIn(status.error)) ||
    (selection.state === "error" && needsSignIn(selection.error)) ||
    (models.state === "error" && needsSignIn(models.error));

  return (
    <PageContainer>
      <PageHeader
        title="Engine"
        description="Pick the AI model your apps use."
        actions={
          <Button size="sm" variant="outline" disabled={busy || saving !== null} onClick={refresh}>
            <RefreshCw aria-hidden="true" className={cn("size-3.5", busy && "animate-spin")} />
            {busy ? "Checking..." : "Refresh"}
          </Button>
        }
      />

      {loadNeedsSignIn || saveNeedsSignIn ? (
        <AdminRequiredNotice
          title="Sign in to change the model"
          message="Only a signed-in browser can switch models."
          className="mb-6"
          onSignedIn={refresh}
        />
      ) : null}

      <div className="space-y-6">
        <section
          data-glass
          aria-labelledby="in-use-title"
          className="rounded-2xl border border-border bg-card p-5"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 id="in-use-title" className="text-sm font-semibold text-foreground">
              In use
            </h2>
            <p aria-live="polite" className="flex items-center gap-2 text-xs text-muted-foreground">
              Cortex
              <StatusBadge tone={cortex.tone}>{cortex.label}</StatusBadge>
            </p>
          </div>
          {cortex.text ? <p className="mt-1 text-sm text-muted-foreground">{cortex.text}</p> : null}

          {selection.state === "loading" ? (
            <p className="mt-4 text-sm text-muted-foreground">Loading...</p>
          ) : selection.state === "error" ? (
            <p className="mt-4 text-sm text-muted-foreground">
              {needsSignIn(selection.error)
                ? "Sign in to see this."
                : errorText(selection.error, "Could not load the model in use. Press Refresh to try again.")}
            </p>
          ) : (
            <>
              <dl className="mt-4 grid gap-4 sm:grid-cols-3">
                <Field
                  label="Main model"
                  value={current?.primary_model ? nameOf(current.primary_model) : "None yet"}
                />
                <Field label="Runs on" value={engineName(current?.engine_id)} />
                <Field
                  label="Backups"
                  value={fallbacks.length > 0 ? fallbacks.map(nameOf).join(", ") : "None"}
                />
              </dl>
              {current?.notes ? <p className="mt-4 text-sm text-muted-foreground">{current.notes}</p> : null}
            </>
          )}

          <TechnicalDetails
            className="mt-4"
            rows={[
              ["Model id", current?.primary_model],
              ["Engine id", current?.engine_id],
              ["Cortex tier", current?.cortex_tier],
              ["Engines available", engineRows.map((e) => e.name || e.id).filter(Boolean).join(", ")],
              ["Address", status.state === "ok" ? status.value.base_url : null],
              ["Health check", status.state === "ok" ? status.value.detail : null],
              ["Model list online", models.state === "ok" ? String(models.value.online ?? false) : null],
              ["Engine list source", engines.state === "ok" ? engines.value.source : null],
            ]}
          />
        </section>

        <section
          data-glass
          aria-labelledby="choose-title"
          className="rounded-2xl border border-border bg-card p-5"
        >
          <h2 id="choose-title" className="text-sm font-semibold text-foreground">
            Choose a model
          </h2>
          <p className="mt-1 text-sm text-muted-foreground">Bigger models answer better but need a stronger computer.</p>

          <div aria-live="polite">
            {saveNote ? (
              <p className={cn("mt-3 text-sm", saveNote.ok ? "text-success" : "text-danger")}>
                {saveNote.text}
              </p>
            ) : null}
            {!current && selection.state === "error" && !needsSignIn(selection.error) ? (
              <p className="mt-3 text-sm text-muted-foreground">
                Switching is off until the current model loads. Press Refresh.
              </p>
            ) : null}
          </div>

          {models.state === "loading" ? (
            <p className="mt-4 text-sm text-muted-foreground">Loading...</p>
          ) : models.state === "error" ? (
            <p className="mt-4 text-sm text-danger">
              {needsSignIn(models.error)
                ? "Sign in to see this."
                : errorText(models.error, "Could not load the model list. Press Refresh to try again.")}
            </p>
          ) : groups.length === 0 ? (
            <div className="mt-4 flex flex-wrap items-center gap-3">
              <p className="text-sm text-muted-foreground">No models yet. Start Cortex or add a key.</p>
              <Button asChild size="sm">
                <Link href="/keys">Add key</Link>
              </Button>
            </div>
          ) : (
            <div className="mt-5 grid gap-x-8 gap-y-6 lg:grid-cols-2">
              {groups.map((group) => (
                <div key={group.key} className="min-w-0">
                  <h3 className="text-sm font-medium text-foreground">
                    {group.title}
                    {group.hint ? (
                      <span className="ml-2 text-xs font-normal text-muted-foreground">{group.hint}</span>
                    ) : null}
                  </h3>
                  <ul className="mt-2 divide-y divide-border">
                    {group.models.map((m) => {
                      const label = m.name || m.id;
                      const inUse = current?.primary_model === m.id;
                      return (
                        <li key={m.id} className="flex items-center justify-between gap-3 py-2">
                          <div className="min-w-0">
                            <p className="truncate text-sm text-foreground" title={label}>
                              {label}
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
                              disabled={busy || saving !== null || !current}
                              onClick={() => void chooseModel(m)}
                              aria-label={`Use ${label}`}
                            >
                              {saving === m.id ? "Saving..." : "Use"}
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
