"use client";

/**
 * Engine: which models Cortex uses, saved by OpenMW in the orchestration file.
 * The model list is Cortex's own catalog when it is online, plus the local
 * OpenMW registry either way.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Cpu, Layers, Plus, RefreshCw, Save, Server, X } from "lucide-react";
import { apiGet, apiPut, isApiError } from "@/lib/api/client";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { PageContainer } from "@/components/ui/PageContainer";
import { PageHeader } from "@/components/ui/PageHeader";
import {
  EmptyState,
  Notice,
  Panel,
  PanelRow,
  StatusBadge,
  StatusBar,
  type Tone,
} from "@/components/ui/Panel";

type CortexStatus = {
  online?: boolean;
  base_url?: string;
  detail?: string;
};

type OrchestrationSelection = {
  primary_model: string;
  fallback_models: string[];
  cortex_tier: string;
  engine_id: string;
  notes: string;
};

type ModelRow = {
  id: string;
  name: string;
  tier: string;
  params_B?: number;
  source: string;
  cortex_tier_hint?: string;
};

type ModelsPayload = { online?: boolean; models?: unknown[] };

type EngineRow = { id: string; name: string; note: string; status: string };

type EnginesPayload = { online?: boolean; source?: string; engines?: unknown };

const DEFAULT_SELECTION: OrchestrationSelection = {
  primary_model: "",
  fallback_models: [],
  cortex_tier: "T1",
  engine_id: "ollama",
  notes: "",
};

const TIERS: ReadonlyArray<{ value: string; label: string }> = [
  { value: "T0", label: "T0 · Nano (fastest)" },
  { value: "T1", label: "T1 · Small and mid" },
  { value: "T2", label: "T2 · Large" },
  { value: "T3", label: "T3 · Extra large" },
];

const SELECT =
  "h-9 w-full rounded-lg border border-input bg-background px-3 text-sm text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 disabled:cursor-not-allowed disabled:opacity-50";

function str(value: unknown): string {
  return typeof value === "string" ? value : typeof value === "number" ? String(value) : "";
}

function normalizeSelection(
  raw: Partial<OrchestrationSelection> | null | undefined,
): OrchestrationSelection {
  const fallbacks: unknown = raw?.fallback_models;
  return {
    primary_model: str(raw?.primary_model),
    fallback_models: Array.isArray(fallbacks)
      ? fallbacks.map((m: unknown) => str(m)).filter(Boolean)
      : [],
    cortex_tier: str(raw?.cortex_tier) || DEFAULT_SELECTION.cortex_tier,
    engine_id: str(raw?.engine_id) || DEFAULT_SELECTION.engine_id,
    notes: str(raw?.notes),
  };
}

function toModels(payload: ModelsPayload | null): ModelRow[] {
  const out: ModelRow[] = [];
  const seen = new Set<string>();
  for (const item of payload?.models ?? []) {
    if (!item || typeof item !== "object") continue;
    const row = item as Record<string, unknown>;
    const id = str(row.id);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push({
      id,
      name: str(row.name) || id,
      tier: str(row.tier),
      params_B: typeof row.params_B === "number" ? row.params_B : undefined,
      source: str(row.source),
      cortex_tier_hint: str(row.cortex_tier_hint) || undefined,
    });
  }
  return out;
}

/** Cortex returns its own registry shape when online; accept a list or a wrapped list. */
function toEngines(payload: EnginesPayload | null): EngineRow[] {
  let list: unknown = payload?.engines;
  if (list && !Array.isArray(list) && typeof list === "object") {
    const obj = list as Record<string, unknown>;
    list = obj.backends ?? obj.engines ?? obj.items ?? [];
  }
  if (!Array.isArray(list)) return [];
  const out: EngineRow[] = [];
  for (const item of list) {
    if (typeof item === "string") {
      out.push({ id: item, name: item, note: "", status: "" });
      continue;
    }
    if (!item || typeof item !== "object") continue;
    const row = item as Record<string, unknown>;
    const id = str(row.id) || str(row.name);
    if (!id) continue;
    out.push({
      id,
      name: str(row.name) || id,
      note: str(row.note) || str(row.description),
      status: str(row.status),
    });
  }
  return out;
}

function sourceLabel(source: string): string {
  if (source === "cortex") return "Cortex";
  if (source === "openmw_registry") return "Local catalog";
  return source || "Unknown";
}

function sameSelection(a: OrchestrationSelection, b: OrchestrationSelection): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

function RowsSkeleton({ rows = 3 }: { rows?: number }) {
  return (
    <div className="divide-y divide-border" aria-busy="true">
      {Array.from({ length: rows }, (_, i) => (
        <div key={i} className="flex items-center justify-between gap-3 px-6 py-4">
          <div className="h-4 w-40 animate-pulse rounded bg-muted" />
          <div className="h-8 w-40 animate-pulse rounded-lg bg-muted" />
        </div>
      ))}
    </div>
  );
}

export default function EnginePage() {
  const [status, setStatus] = useState<CortexStatus | null>(null);
  const [statusErr, setStatusErr] = useState("");
  const [saved, setSaved] = useState<OrchestrationSelection | null>(null);
  const [draft, setDraft] = useState<OrchestrationSelection>(DEFAULT_SELECTION);
  const [selectionErr, setSelectionErr] = useState("");
  const [models, setModels] = useState<ModelRow[] | null>(null);
  const [engines, setEngines] = useState<EngineRow[] | null>(null);
  const [engineSource, setEngineSource] = useState("");
  const [modelsOnline, setModelsOnline] = useState(false);
  const [catalogErr, setCatalogErr] = useState("");
  const [busy, setBusy] = useState(true);
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState<{ tone: Tone; text: string } | null>(null);
  const [addFallback, setAddFallback] = useState("");
  const savedRef = useRef<OrchestrationSelection | null>(null);

  const load = useCallback(async (signal?: AbortSignal) => {
    setBusy(true);
    const [st, sel, mo, en] = await Promise.allSettled([
      apiGet<CortexStatus>("/api/cortex/status", { signal }),
      apiGet<Partial<OrchestrationSelection>>("/api/orchestration/selection", { signal }),
      apiGet<ModelsPayload>("/api/cortex/models", { signal }),
      apiGet<EnginesPayload>("/api/cortex/engines", { signal }),
    ]);
    if (signal?.aborted) return;
    if (st.status === "fulfilled") {
      setStatus(st.value);
      setStatusErr("");
    } else {
      setStatus(null);
      setStatusErr(isApiError(st.reason) ? st.reason.message : String(st.reason));
    }
    if (sel.status === "fulfilled") {
      const next = normalizeSelection(sel.value);
      const before = savedRef.current;
      // A refresh must not throw away edits the user has not saved yet.
      setDraft((d) => (before === null || sameSelection(before, d) ? next : d));
      savedRef.current = next;
      setSaved(next);
      setSelectionErr("");
    } else {
      setSelectionErr("Could not load the saved selection. Press Refresh to try again.");
    }
    setModels(mo.status === "fulfilled" ? toModels(mo.value) : []);
    setModelsOnline(mo.status === "fulfilled" && mo.value.online === true);
    if (en.status === "fulfilled") {
      setEngines(toEngines(en.value));
      setEngineSource(en.value.source ?? "");
    } else {
      setEngines([]);
    }
    setCatalogErr(
      mo.status === "rejected" || en.status === "rejected"
        ? "Part of the catalog did not load. Press Refresh to try again."
        : "",
    );
    setBusy(false);
  }, []);

  useEffect(() => {
    const ac = new AbortController();
    void load(ac.signal);
    return () => ac.abort();
  }, [load]);

  const dirty = saved !== null && !sameSelection(saved, draft);

  function patch(next: Partial<OrchestrationSelection>) {
    setDraft((d) => ({ ...d, ...next }));
    setNotice(null);
  }

  async function save() {
    setSaving(true);
    setNotice(null);
    try {
      const out = await apiPut<Partial<OrchestrationSelection>>(
        "/api/orchestration/selection",
        draft,
      );
      const next = normalizeSelection(out);
      savedRef.current = next;
      setSaved(next);
      setDraft(next);
      setSelectionErr("");
      setNotice({
        tone: "ok",
        text: next.primary_model
          ? `Saved. Cortex will use ${next.primary_model} first.`
          : "Saved. Cortex picks its own primary model.",
      });
    } catch (e) {
      if (isApiError(e) && (e.status === 400 || e.status === 422)) {
        setNotice({
          tone: "error",
          text: `Not saved: ${e.message.replace(/[.!]+$/, "")}. Check the fields and save again.`,
        });
      } else if (isApiError(e) && (e.status === 401 || e.status === 403)) {
        setNotice({
          tone: "error",
          text: "Not saved. Engine changes are only allowed from the console on the machine that runs OpenVault.",
        });
      } else if (isApiError(e) && e.kind === "http") {
        setNotice({
          tone: "error",
          text: `Not saved. OpenVault answered HTTP ${e.status}. Press Save again; if it repeats, restart OpenVault.`,
        });
      } else {
        setNotice({
          tone: "error",
          text: "Not saved. Could not reach OpenVault. Check that it is running, then save again.",
        });
      }
    } finally {
      setSaving(false);
    }
  }

  const modelOptions = useMemo(() => {
    const list = [...(models ?? [])];
    const known = new Set(list.map((m) => m.id));
    for (const id of [draft.primary_model, ...draft.fallback_models]) {
      if (id && !known.has(id)) {
        known.add(id);
        list.push({ id, name: id, tier: "", source: "saved" });
      }
    }
    return list;
  }, [models, draft.primary_model, draft.fallback_models]);

  const engineOptions = useMemo(() => {
    const list = [...(engines ?? [])];
    if (draft.engine_id && !list.some((e) => e.id === draft.engine_id)) {
      list.push({ id: draft.engine_id, name: draft.engine_id, note: "", status: "" });
    }
    return list;
  }, [engines, draft.engine_id]);

  const tierOptions = useMemo(() => {
    if (TIERS.some((t) => t.value === draft.cortex_tier)) return TIERS;
    return [...TIERS, { value: draft.cortex_tier, label: draft.cortex_tier }];
  }, [draft.cortex_tier]);

  const fallbackChoices = modelOptions.filter(
    (m) => m.id !== draft.primary_model && !draft.fallback_models.includes(m.id),
  );
  // The pick goes stale if that model became the primary after it was chosen.
  const pendingFallback = fallbackChoices.some((m) => m.id === addFallback) ? addFallback : "";

  const online = status?.online === true;
  const cortexTone: Tone = status === null ? (statusErr ? "error" : "neutral") : online ? "ok" : "warn";
  const cortexTitle =
    status === null
      ? statusErr
        ? "Could not check Cortex"
        : "Checking Cortex..."
      : online
        ? "Cortex online"
        : "Cortex offline";
  const cortexDetail =
    status === null
      ? statusErr
        ? "OpenVault did not answer. Check that it is running, then press Refresh."
        : undefined
      : online
        ? "Cortex is answering."
        : "Start Cortex, then press Refresh. You can still pick from the local catalog.";
  const loadingSelection = busy && saved === null;

  return (
    <PageContainer>
      <PageHeader
        title="Engine"
        description="Choose the models Cortex uses and the order it falls back in. OpenVault saves the choice on this machine."
        actions={
          <Button size="sm" variant="outline" disabled={busy} onClick={() => void load()}>
            <RefreshCw className={busy ? "animate-spin" : undefined} />
            {busy ? "Refreshing..." : "Refresh"}
          </Button>
        }
      />

      <div className="max-w-4xl space-y-6">
        <StatusBar
          tone={cortexTone}
          icon={<Cpu />}
          title={cortexTitle}
          detail={
            cortexDetail || status?.base_url ? (
              <>
                {cortexDetail}
                {status?.base_url ? (
                  <span className="ml-1 font-mono text-[11px]">
                    · {status.base_url}
                    {status.detail && status.detail !== "healthy" ? ` · ${status.detail}` : ""}
                  </span>
                ) : null}
              </>
            ) : undefined
          }
        />

        <Panel
          flush
          title="Model selection"
          description="Cortex tries the primary model first, then each fallback in order."
          actions={
            <>
              {dirty ? (
                <Button
                  variant="outline"
                  disabled={saving}
                  onClick={() => {
                    if (saved) setDraft(saved);
                    setNotice(null);
                  }}
                >
                  Discard
                </Button>
              ) : null}
              <Button disabled={saving || !dirty} onClick={() => void save()}>
                <Save />
                {saving ? "Saving..." : "Save"}
              </Button>
            </>
          }
        >
          {selectionErr && saved !== null ? (
            <div className="px-6 py-3">
              <Notice tone="error">{selectionErr}</Notice>
            </div>
          ) : null}
          {loadingSelection ? (
            <RowsSkeleton rows={4} />
          ) : saved === null ? (
            <div className="p-6">
              <EmptyState
                icon={<Cpu />}
                title="Selection unavailable"
                description="The saved selection did not load, so it cannot be changed yet. Check that OpenVault is running, then press Refresh."
              />
            </div>
          ) : (
            <>
              <PanelRow label="Primary model" description="The model Cortex asks first.">
                <Label htmlFor="engine-primary" className="sr-only">
                  Primary model
                </Label>
                <select
                  id="engine-primary"
                  className={`${SELECT} sm:w-64`}
                  value={draft.primary_model}
                  disabled={saving}
                  onChange={(e) => {
                    const id = e.target.value;
                    patch({
                      primary_model: id,
                      fallback_models: draft.fallback_models.filter((m) => m !== id),
                    });
                  }}
                >
                  <option value="">Let Cortex decide</option>
                  {modelOptions.map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.name}
                    </option>
                  ))}
                </select>
              </PanelRow>

              <PanelRow
                label="Fallback models"
                description="Tried in this order when the primary model cannot answer."
              >
                <Label htmlFor="engine-fallback-add" className="sr-only">
                  Add a fallback model
                </Label>
                <select
                  id="engine-fallback-add"
                  className={`${SELECT} sm:w-52`}
                  value={pendingFallback}
                  disabled={saving || fallbackChoices.length === 0}
                  onChange={(e) => setAddFallback(e.target.value)}
                >
                  <option value="">
                    {fallbackChoices.length ? "Pick a model..." : "No more models"}
                  </option>
                  {fallbackChoices.map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.name}
                    </option>
                  ))}
                </select>
                <Button
                  size="sm"
                  variant="outline"
                  className="h-9"
                  disabled={saving || !pendingFallback}
                  onClick={() => {
                    if (!pendingFallback) return;
                    patch({ fallback_models: [...draft.fallback_models, pendingFallback] });
                    setAddFallback("");
                  }}
                >
                  <Plus />
                  Add
                </Button>
              </PanelRow>
              {draft.fallback_models.length ? (
                <ol className="flex flex-wrap gap-2 px-6 py-3">
                  {draft.fallback_models.map((id, i) => (
                    <li
                      key={id}
                      className="inline-flex items-center gap-1.5 rounded-full border border-border bg-muted/40 py-0.5 pl-2.5 pr-1 text-xs text-foreground"
                    >
                      <span className="tabular-nums text-muted-foreground">{i + 1}.</span>
                      <span className="font-mono text-[11px]">{id}</span>
                      <button
                        type="button"
                        aria-label={`Remove ${id}`}
                        className="flex size-5 items-center justify-center rounded-full text-muted-foreground hover:bg-accent hover:text-foreground"
                        disabled={saving}
                        onClick={() =>
                          patch({ fallback_models: draft.fallback_models.filter((m) => m !== id) })
                        }
                      >
                        <X className="size-3" />
                      </button>
                    </li>
                  ))}
                </ol>
              ) : null}

              <PanelRow label="Engine" description="The runtime Cortex serves models with.">
                <Label htmlFor="engine-runtime" className="sr-only">
                  Engine
                </Label>
                <select
                  id="engine-runtime"
                  className={`${SELECT} sm:w-64`}
                  value={draft.engine_id}
                  disabled={saving}
                  onChange={(e) => patch({ engine_id: e.target.value })}
                >
                  {engineOptions.map((en) => (
                    <option key={en.id} value={en.id}>
                      {en.name}
                    </option>
                  ))}
                </select>
              </PanelRow>

              <PanelRow label="Cortex tier" description="How large a model Cortex may load.">
                <Label htmlFor="engine-tier" className="sr-only">
                  Cortex tier
                </Label>
                <select
                  id="engine-tier"
                  className={`${SELECT} sm:w-64`}
                  value={draft.cortex_tier}
                  disabled={saving}
                  onChange={(e) => patch({ cortex_tier: e.target.value })}
                >
                  {tierOptions.map((t) => (
                    <option key={t.value} value={t.value}>
                      {t.label}
                    </option>
                  ))}
                </select>
              </PanelRow>

              <PanelRow label="Notes" description="Optional. Why this selection, for whoever reads it next.">
                <Label htmlFor="engine-notes" className="sr-only">
                  Notes
                </Label>
                <Input
                  id="engine-notes"
                  className="h-9 rounded-lg sm:w-64"
                  placeholder="Optional"
                  value={draft.notes}
                  disabled={saving}
                  onChange={(e) => patch({ notes: e.target.value })}
                />
              </PanelRow>
            </>
          )}
          {notice ? (
            <div className="px-6 py-3">
              <Notice tone={notice.tone}>{notice.text}</Notice>
            </div>
          ) : dirty ? (
            <div className="px-6 py-3">
              <Notice tone="warn">Unsaved changes.</Notice>
            </div>
          ) : null}
        </Panel>

        <Panel
          flush
          title="Available models"
          description={
            modelsOnline
              ? "From Cortex and the local OpenMW catalog."
              : "From the local OpenMW catalog. Cortex models appear when Cortex lists them."
          }
          actions={
            models && models.length ? (
              <StatusBadge>{models.length} models</StatusBadge>
            ) : undefined
          }
        >
          {catalogErr ? (
            <div className="px-6 py-3">
              <Notice tone="warn">{catalogErr}</Notice>
            </div>
          ) : null}
          {models === null ? (
            <RowsSkeleton />
          ) : models.length === 0 ? (
            <div className="p-6">
              <EmptyState
                icon={<Layers />}
                title="No models listed"
                description="Neither Cortex nor the local catalog returned a model. Start Cortex, then press Refresh."
              />
            </div>
          ) : (
            <ul className="max-h-[28rem] divide-y divide-border overflow-y-auto">
              {models.map((m) => {
                const inUse =
                  m.id === saved?.primary_model
                    ? "Primary"
                    : saved?.fallback_models.includes(m.id)
                      ? "Fallback"
                      : "";
                return (
                  <li
                    key={m.id}
                    className="flex flex-col gap-2 px-6 py-3 sm:flex-row sm:items-center sm:justify-between"
                  >
                    <div className="min-w-0">
                      <p className="truncate text-sm font-medium text-foreground">{m.name}</p>
                      <p className="truncate font-mono text-[11px] text-muted-foreground">
                        {m.id}
                        {typeof m.params_B === "number" ? ` · ${m.params_B}B params` : ""}
                      </p>
                    </div>
                    <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                      {inUse ? <StatusBadge tone="ok">{inUse}</StatusBadge> : null}
                      {m.cortex_tier_hint ? <StatusBadge>{m.cortex_tier_hint}</StatusBadge> : null}
                      <StatusBadge tone={m.source === "cortex" ? "info" : "neutral"}>
                        {sourceLabel(m.source)}
                      </StatusBadge>
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </Panel>

        <Panel
          flush
          title="Engines"
          description={
            engineSource === "cortex"
              ? "Runtimes Cortex reports."
              : "Known runtimes. Cortex did not send its own list, so these are local descriptions only."
          }
        >
          {engines === null ? (
            <RowsSkeleton rows={2} />
          ) : engines.length === 0 ? (
            <div className="p-6">
              <EmptyState
                icon={<Server />}
                title="No engines listed"
                description="Cortex did not report a runtime. Start Cortex, then press Refresh."
              />
            </div>
          ) : (
            <ul className="divide-y divide-border">
              {engines.map((en) => (
                <li
                  key={en.id}
                  className="flex flex-col gap-2 px-6 py-3 sm:flex-row sm:items-center sm:justify-between"
                >
                  <div className="min-w-0">
                    <p className="text-sm font-medium text-foreground">{en.name}</p>
                    {en.note ? (
                      <p className="truncate text-xs text-muted-foreground">{en.note}</p>
                    ) : null}
                  </div>
                  <div className="flex shrink-0 items-center gap-1.5">
                    {en.id === saved?.engine_id ? <StatusBadge tone="ok">Selected</StatusBadge> : null}
                    {en.status ? (
                      <StatusBadge tone={en.status === "descriptor" ? "neutral" : "info"}>
                        {en.status === "descriptor" ? "Description only" : en.status}
                      </StatusBadge>
                    ) : null}
                  </div>
                </li>
              ))}
            </ul>
          )}
        </Panel>
      </div>
    </PageContainer>
  );
}
