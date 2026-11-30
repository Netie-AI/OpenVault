"use client";

/**
 * FreeRoute dashboard: routing state, today's usage and limits, fallback hops,
 * a test request, Cortex bind (JWKS kids) and the spendable catalog.
 * Cortex+safety story, not a fake OpenAI clone. Usage $/unit stays NEEDS-YOU,
 * so the page never shows a price it cannot measure.
 */

import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import Link from "next/link";
import {
  Activity,
  ArrowRight,
  Gauge,
  KeyRound,
  Network,
  RefreshCw,
  Route as RouteIcon,
  Send,
} from "lucide-react";
import { Button } from "@/components/ui/button";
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
import { Textarea } from "@/components/ui/textarea";
import { LONG_TIMEOUT_MS, apiGet, apiPost, isApiError } from "@/lib/api/client";
import type { VaultStatus } from "@/lib/api/secrets";
import { VaultSealBar } from "@/components/vault/VaultSealBar";
import { AdminAccessBar } from "@/app/keys/AdminAccessBar";

type Hop = {
  key_id?: string;
  label?: string;
  provider?: string;
  role?: string;
  circuit?: string;
  precheck_status?: string;
  last_error?: string | null;
  last_latency_ms?: number | null;
  park_until?: number | null;
  park_reason?: string | null;
  served_local?: boolean;
  local_reason?: string;
  model?: string;
};

type Spendable = {
  id: string;
  name: string;
  tier: string;
  chat_models?: string[];
  register_url?: string;
  free_notes?: string;
};

type Status = {
  sealed?: boolean;
  kid_count?: number;
  kids?: string[];
  jwks_uri?: string;
  pooled_key_count?: number;
  hops?: Hop[];
  spendable?: Spendable[];
  usable_provider_count?: number;
  usage_unit_status?: string;
};

type UsageSummary = {
  requests?: number;
  prompt_tokens?: number;
  completion_tokens?: number;
  total_tokens?: number;
  estimated_tokens?: number;
  failed_requests?: number;
  priced?: boolean;
  usage_unit_status?: string;
};

type UsageEvent = {
  event_id: string;
  created_at: number;
  model_requested?: string;
  model_served?: string;
  provider?: string;
  total_tokens?: number;
  status?: number;
  error_type?: string;
  latency_ms?: number;
  estimated?: boolean;
};

type UsagePayload = { events?: UsageEvent[]; summary?: UsageSummary };

type RateLimit = {
  tier?: string;
  requests_per_min?: number;
  tokens_per_min?: number;
  request_remaining?: number;
  token_remaining?: number;
};

type RouteRole = "" | "sql" | "tool" | "reason" | "summarize";

const ROLES: ReadonlyArray<{ value: RouteRole; label: string }> = [
  { value: "", label: "Auto" },
  { value: "summarize", label: "Summarize" },
  { value: "reason", label: "Reasoning" },
  { value: "tool", label: "Tool use" },
  { value: "sql", label: "SQL" },
];

type ChatError = { message?: string; type?: string; details?: unknown };
type ChatChoice = { message?: { content?: string } };
type ChatResponse = {
  choices?: ChatChoice[];
  error?: ChatError;
  model?: string | null;
  provider?: string | null;
  tokens_in?: number | null;
  tokens_out?: number | null;
  est_cost_usd?: number | null;
  served_local?: boolean;
};

type Reply = {
  tone: Tone;
  text: string;
  content?: string;
  meta?: string[];
  details?: string[];
  /** Offer the free-keys link: nothing could serve the request. */
  addKeys?: boolean;
};

/** At most this many recent requests on the dashboard. */
const RECENT_LIMIT = 6;

const NUMBER = new Intl.NumberFormat();
const COMPACT = new Intl.NumberFormat(undefined, { notation: "compact", maximumFractionDigits: 1 });

function n(value: number | null | undefined): string {
  return NUMBER.format(value ?? 0);
}

function compact(value: number | null | undefined): string {
  return COMPACT.format(value ?? 0);
}

function startOfToday(): number {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  return Math.floor(d.getTime() / 1000);
}

function timeOf(epochSeconds: number): string {
  return new Date(epochSeconds * 1000).toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit",
  });
}

function hopState(hop: Hop): { tone: Tone; label: string } {
  if (hop.circuit === "open") return { tone: "error", label: "Paused after failures" };
  if (hop.park_until) return { tone: "warn", label: "Parked" };
  switch (hop.precheck_status) {
    case "ok":
      return { tone: "ok", label: "Ready" };
    case "auth_fail":
      return { tone: "error", label: "Key rejected" };
    case "rate_limit":
      return { tone: "warn", label: "Rate limited" };
    case "error":
      return hop.served_local
        ? { tone: "neutral", label: "Not running" }
        : { tone: "error", label: "Unreachable" };
    default:
      return { tone: "neutral", label: "Not checked" };
  }
}

function tierBadge(tier: string): { tone: Tone; label: string } {
  switch (tier) {
    case "paid":
      return { tone: "neutral", label: "Paid" };
    case "free":
      return { tone: "info", label: "Free" };
    case "freemium":
      return { tone: "info", label: "Free tier" };
    case "local":
      return { tone: "neutral", label: "This machine" };
    default:
      return { tone: "neutral", label: tier || "Unknown" };
  }
}

function hopReady(hop: Hop): boolean {
  return hopState(hop).tone === "ok";
}

function asStrings(value: unknown): string[] {
  return Array.isArray(value) ? value.map((item) => String(item)).filter(Boolean) : [];
}

/** Human message plus what to do next, for a refused or failed test request. */
function chatFailure(status: number, kind: string, error: ChatError | undefined): Reply {
  // The next step is appended as its own sentence, so drop the server's full stop.
  const raw = (error?.message ?? "").trim().replace(/[.!]+$/, "");
  const details = asStrings(error?.details);
  const type = error?.type ?? "";
  if (type) details.unshift(type);
  if (kind === "timeout") {
    return {
      tone: "error",
      text: "No answer after 3 minutes. Try a shorter message, or check your providers below.",
      details,
    };
  }
  if (kind === "network" || status === 0) {
    return {
      tone: "error",
      text: "Could not reach OpenVault. Check that it is running on this machine, then try again.",
      details,
    };
  }
  if (status === 402) {
    return {
      tone: "warn",
      text: `A spend cap stopped this request${raw ? `: ${raw}` : ""}. Wait for the cap to reset or raise it in the route policy.`,
      details,
    };
  }
  if (status === 429) {
    return {
      tone: "warn",
      text: "Rate limit reached for this minute. Wait a moment, then send again.",
      details,
    };
  }
  if (status === 401 || status === 403) {
    return {
      tone: "error",
      text: "FreeRoute refused this request. Open the console on the machine that runs OpenVault and try again.",
      details,
    };
  }
  if (status === 422) {
    return {
      tone: "error",
      text: `${raw || "The request was not valid"}. Pick Auto and send again.`,
      details,
    };
  }
  if (type === "openvault_fallback_exhausted" || status === 502 || status === 503) {
    return {
      tone: "error",
      text: "No provider could answer. Add a free key (Groq is quickest) or unlock the vault, then try again.",
      details,
      addKeys: true,
    };
  }
  return {
    tone: "error",
    text: `${raw || `Request failed (HTTP ${status})`}. Check the hops below, then try again.`,
    details,
  };
}

function servedMeta(out: ChatResponse): string[] {
  const meta: string[] = [];
  const who = [out.provider, out.model].filter(Boolean).join(" · ");
  if (who) meta.push(out.served_local ? `${who} (this machine)` : who);
  if (typeof out.tokens_in === "number" || typeof out.tokens_out === "number") {
    meta.push(`${n(out.tokens_in)} in / ${n(out.tokens_out)} out tokens`);
  }
  if (typeof out.est_cost_usd === "number") {
    meta.push(out.est_cost_usd === 0 ? "Free" : `~$${out.est_cost_usd.toFixed(4)}`);
  }
  return meta;
}

function routingSummary(
  status: Status | null,
  sealed: boolean,
  ready: number,
  total: number,
): { value: string; detail: string; tone: Tone } {
  if (!status) return { value: "—", detail: "Status unavailable", tone: "neutral" };
  if (sealed) return { value: "Paused", detail: "Vault is locked", tone: "warn" };
  if (ready > 0) {
    return { value: `${ready} ready`, detail: `of ${total} hop${total === 1 ? "" : "s"}`, tone: "ok" };
  }
  return { value: "No hops ready", detail: "Add a free key to start", tone: "warn" };
}

function Stat({
  icon,
  label,
  value,
  detail,
  tone = "neutral",
  loading = false,
}: {
  icon: ReactNode;
  label: string;
  value: string;
  detail?: string;
  tone?: Tone;
  loading?: boolean;
}) {
  const valueTone =
    tone === "ok"
      ? "text-success"
      : tone === "warn"
        ? "text-warning"
        : tone === "error"
          ? "text-destructive"
          : "text-foreground";
  return (
    <div className="rounded-xl border border-border bg-card p-4">
      <div className="flex items-center gap-2 text-xs text-muted-foreground [&_svg]:size-3.5">
        {icon}
        <span>{label}</span>
      </div>
      {loading ? (
        <div className="mt-2 h-6 w-24 animate-pulse rounded bg-muted" />
      ) : (
        <p className={`mt-1.5 text-lg font-semibold tracking-tight ${valueTone}`}>{value}</p>
      )}
      {detail && !loading ? (
        <p className="mt-0.5 truncate text-xs text-muted-foreground">{detail}</p>
      ) : null}
    </div>
  );
}

function ListSkeleton({ rows = 3 }: { rows?: number }) {
  return (
    <div className="divide-y divide-border" aria-busy="true">
      {Array.from({ length: rows }, (_, i) => (
        <div key={i} className="flex items-center justify-between gap-3 px-6 py-4">
          <div className="h-4 w-40 animate-pulse rounded bg-muted" />
          <div className="h-5 w-16 animate-pulse rounded-full bg-muted" />
        </div>
      ))}
    </div>
  );
}

export default function FreeRoutePage() {
  const [status, setStatus] = useState<Status | null>(null);
  const [usage, setUsage] = useState<UsagePayload | null>(null);
  const [limit, setLimit] = useState<RateLimit | null>(null);
  const [statusErr, setStatusErr] = useState("");
  const [usageErr, setUsageErr] = useState("");
  const [loading, setLoading] = useState(true);
  const [sealed, setSealed] = useState<boolean | null>(null);
  const [needsAdmin, setNeedsAdmin] = useState(false);

  const [prompt, setPrompt] = useState("");
  const [role, setRole] = useState<RouteRole>("");
  const [reply, setReply] = useState<Reply | null>(null);
  const [chatBusy, setChatBusy] = useState(false);

  /** Seal state we already reloaded for, so a failed reload cannot loop. */
  const resyncedFor = useRef<boolean | null>(null);

  const load = useCallback(async (signal?: AbortSignal) => {
    setLoading(true);
    const [st, us, rl] = await Promise.allSettled([
      apiGet<Status>("/api/freeroute/status", { signal }),
      apiGet<UsagePayload>("/api/usage", { signal, query: { since: startOfToday(), limit: 200 } }),
      apiGet<RateLimit>("/api/freeroute/ratelimit", { signal }),
    ]);
    if (signal?.aborted) return;
    if (st.status === "fulfilled") {
      setStatus(st.value);
      setStatusErr("");
    } else {
      const e = st.reason;
      setStatusErr(isApiError(e) ? e.message : String(e));
    }
    if (us.status === "fulfilled") {
      setUsage(us.value);
      setUsageErr("");
    } else {
      const e = us.reason;
      setUsageErr(
        isApiError(e) && e.status === 403
          ? "Usage is only shown on the machine that runs OpenVault."
          : "Could not load today's usage. Press Refresh to try again.",
      );
    }
    setLimit(rl.status === "fulfilled" ? rl.value : null);
    setLoading(false);
  }, []);

  useEffect(() => {
    const ac = new AbortController();
    void load(ac.signal);
    return () => ac.abort();
  }, [load]);

  const onVault = useCallback((st: VaultStatus) => setSealed(st.sealed), []);

  // Pooled keys and hops change when the vault opens or locks. The seal bar can
  // also reopen the vault after the first status load (cached passphrase or
  // passkey), so reload whenever the seal bar and the loaded status disagree.
  useEffect(() => {
    const loadedSealed = status?.sealed;
    if (sealed === null || typeof loadedSealed !== "boolean" || loading) return;
    if (loadedSealed === sealed) {
      resyncedFor.current = null;
      return;
    }
    if (resyncedFor.current === sealed) return;
    resyncedFor.current = sealed;
    void load();
  }, [sealed, status, loading, load]);

  const sendChat = useCallback(async () => {
    const text = prompt.trim();
    if (!text || chatBusy) return;
    setChatBusy(true);
    setReply(null);
    try {
      const out = await apiPost<ChatResponse>(
        "/v1/chat/completions",
        {
          model: "auto",
          messages: [{ role: "user", content: text }],
          stream: false,
          ...(role ? { role } : {}),
        },
        { timeoutMs: LONG_TIMEOUT_MS },
      );
      const content = out.choices?.[0]?.message?.content?.trim();
      if (content) {
        setReply({ tone: "ok", text: "", content, meta: servedMeta(out) });
      } else if (out.error) {
        setReply(chatFailure(200, "http", out.error));
      } else {
        setReply({
          tone: "warn",
          text: "The provider answered but sent no text. Try again or pick another route.",
          meta: servedMeta(out),
        });
      }
    } catch (e) {
      if (isApiError(e)) {
        const detail =
          e.detail && typeof e.detail === "object" && !Array.isArray(e.detail)
            ? (e.detail as ChatError)
            : { message: e.message };
        setReply(chatFailure(e.status, e.kind, detail));
      } else {
        setReply(chatFailure(0, "network", undefined));
      }
    } finally {
      setChatBusy(false);
      void load();
    }
  }, [prompt, role, chatBusy, load]);

  const isSealed = sealed ?? status?.sealed ?? false;
  const kids = status?.kids ?? [];
  const hops = status?.hops ?? [];
  const spendable = status?.spendable ?? [];
  const readyCount = hops.filter(hopReady).length;
  const summary = usage?.summary;
  const recent = (usage?.events ?? []).slice(-RECENT_LIMIT).reverse();
  const firstLoad = loading && status === null;
  const statusMissing = !loading && status === null && Boolean(statusErr);

  const routing = routingSummary(status, isSealed, readyCount, hops.length);

  return (
    <PageContainer>
      <PageHeader
        title="FreeRoute"
        description="Pooled gateway for Cortex. It spends OpenVault keys, tries hops in order, and shows what ran. Hop vendors stay off the Subscribe screen."
        actions={
          <Button variant="outline" size="sm" disabled={loading} onClick={() => void load()}>
            <RefreshCw className={loading ? "animate-spin" : undefined} />
            {loading ? "Refreshing..." : "Refresh"}
          </Button>
        }
      />

      <VaultSealBar onStatus={onVault} onNeedsAdmin={() => setNeedsAdmin(true)} />

      {needsAdmin ? (
        <AdminAccessBar onSaved={() => setNeedsAdmin(false)} onDismiss={() => setNeedsAdmin(false)} />
      ) : null}

      {statusErr ? (
        <StatusBar
          tone="error"
          icon={<RouteIcon />}
          className="mb-6"
          title="Could not load FreeRoute status"
          detail="Check that OpenVault is running on this machine, then press Try again."
          actions={
            <Button size="sm" variant="outline" disabled={loading} onClick={() => void load()}>
              Try again
            </Button>
          }
        />
      ) : null}

      <div className="mb-6 grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-4">
        <Stat
          icon={<RouteIcon />}
          label="Routing"
          loading={firstLoad}
          value={routing.value}
          detail={routing.detail}
          tone={routing.tone}
        />
        <Stat
          icon={<KeyRound />}
          label="Pooled keys"
          loading={firstLoad}
          value={n(status?.pooled_key_count)}
          detail={isSealed ? "Unlock to count keys" : "Keys FreeRoute may spend"}
        />
        <Stat
          icon={<Activity />}
          label="Requests today"
          loading={loading && usage === null}
          value={usage ? n(summary?.requests) : "—"}
          detail={
            usage
              ? `${n(summary?.failed_requests)} failed · ${compact(summary?.total_tokens)} tokens`
              : usageErr || undefined
          }
          tone={(summary?.failed_requests ?? 0) > 0 ? "warn" : "neutral"}
        />
        <Stat
          icon={<Gauge />}
          label="Rate limit"
          loading={loading && limit === null}
          value={limit ? `${compact(limit.tokens_per_min)} tokens/min` : "—"}
          detail={
            limit
              ? `${n(limit.requests_per_min)} requests/min${limit.tier ? ` · ${limit.tier} tier` : ""}`
              : "Not available"
          }
        />
      </div>

      <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
        <Panel
          title="Test a request"
          description="Sends one message through FreeRoute on this machine. A refusal shows as a message, never as an empty success."
        >
          <Label htmlFor="freeroute-prompt" className="sr-only">
            Message
          </Label>
          <Textarea
            id="freeroute-prompt"
            className="min-h-[96px] text-sm"
            value={prompt}
            onChange={(e) => setPrompt(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) void sendChat();
            }}
            placeholder="Ask anything. Ctrl+Enter sends."
            disabled={chatBusy}
          />
          <div className="mt-3 flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
            <div className="flex items-center gap-2">
              <Label htmlFor="freeroute-role" className="text-xs font-normal text-muted-foreground">
                Route by
              </Label>
              <select
                id="freeroute-role"
                className="h-10 rounded-xl border border-input bg-background px-3 text-sm text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 disabled:opacity-50"
                value={role}
                disabled={chatBusy}
                onChange={(e) => setRole(e.target.value as RouteRole)}
              >
                {ROLES.map((r) => (
                  <option key={r.value || "auto"} value={r.value}>
                    {r.label}
                  </option>
                ))}
              </select>
            </div>
            <Button disabled={chatBusy || !prompt.trim()} onClick={() => void sendChat()}>
              <Send />
              {chatBusy ? "Routing..." : "Send"}
            </Button>
          </div>
          {chatBusy ? (
            <Notice className="mt-3">Waiting for the first hop that answers...</Notice>
          ) : null}
          {reply?.content ? (
            <div className="mt-4 space-y-2">
              <pre className="max-h-64 overflow-auto whitespace-pre-wrap break-words rounded-lg border border-border bg-muted/40 p-3 font-sans text-sm text-foreground">
                {reply.content}
              </pre>
              {reply.meta?.length ? (
                <div className="flex flex-wrap gap-1.5">
                  {reply.meta.map((m) => (
                    <StatusBadge key={m}>{m}</StatusBadge>
                  ))}
                </div>
              ) : null}
            </div>
          ) : null}
          {reply && !reply.content ? (
            <div className="mt-3 space-y-1.5">
              <Notice tone={reply.tone}>{reply.text}</Notice>
              {reply.addKeys ? (
                <Link
                  href="/keys#free"
                  className="inline-flex items-center gap-1 text-xs font-medium text-primary hover:underline"
                >
                  Add free keys
                  <ArrowRight className="size-3" />
                </Link>
              ) : null}
              {reply.details?.length ? (
                <details className="text-xs text-muted-foreground">
                  <summary className="w-fit cursor-pointer select-none hover:text-foreground">
                    Details
                  </summary>
                  <ul className="mt-1 space-y-0.5 font-mono text-[11px] break-all">
                    {reply.details.map((d, i) => (
                      <li key={`${i}-${d}`}>{d}</li>
                    ))}
                  </ul>
                </details>
              ) : null}
            </div>
          ) : null}
        </Panel>

        <Panel
          flush
          title="Fallback hops"
          description="Where FreeRoute sends a request, tried in order until one answers."
          actions={
            <Button asChild size="sm">
              <Link href="/keys#free">Add free keys</Link>
            </Button>
          }
        >
          {firstLoad ? (
            <ListSkeleton />
          ) : hops.length === 0 ? (
            <div className="p-6">
              <EmptyState
                icon={<Network />}
                title={statusMissing ? "Hops unavailable" : isSealed ? "Vault is locked" : "No hops yet"}
                description={
                  statusMissing
                    ? "FreeRoute status did not load. Press Try again above."
                    : isSealed
                      ? "Unlock the vault above to see the keys FreeRoute can use."
                      : "Add a free key (Groq first) so FreeRoute has somewhere to send requests."
                }
              />
            </div>
          ) : (
            <ul className="divide-y divide-border">
              {hops.map((h) => {
                const state = hopState(h);
                const note = h.park_reason || h.last_error || h.local_reason || "";
                return (
                  <li
                    key={String(h.key_id || h.label || h.provider)}
                    className="flex flex-col gap-2 px-6 py-3.5 sm:flex-row sm:items-center sm:justify-between"
                  >
                    <div className="min-w-0">
                      <p className="truncate text-sm font-medium text-foreground">
                        {h.label || h.provider}
                      </p>
                      <p className="truncate text-xs text-muted-foreground">
                        {[
                          h.provider,
                          h.role ? `${h.role} role` : "",
                          typeof h.last_latency_ms === "number" ? `${h.last_latency_ms} ms` : "",
                        ]
                          .filter(Boolean)
                          .join(" · ")}
                        {note ? (
                          <span className="ml-1 font-mono text-[11px]" title={note}>
                            · {note}
                          </span>
                        ) : null}
                      </p>
                    </div>
                    <StatusBadge tone={state.tone} className="self-start sm:self-auto">
                      {state.label}
                    </StatusBadge>
                  </li>
                );
              })}
            </ul>
          )}
        </Panel>

        <Panel
          flush
          title="Usage and limits"
          description="Today on this machine. Measured tokens only; estimates are labelled."
        >
          {usageErr && !usage ? (
            <div className="px-6 py-4">
              <Notice tone="warn">{usageErr}</Notice>
            </div>
          ) : null}
          <PanelRow
            label="Requests"
            description={usage ? `${n(summary?.failed_requests)} failed` : undefined}
          >
            <span className="text-sm tabular-nums text-foreground">
              {usage ? n(summary?.requests) : "—"}
            </span>
          </PanelRow>
          <PanelRow
            label="Tokens"
            description={
              usage
                ? `${n(summary?.prompt_tokens)} in / ${n(summary?.completion_tokens)} out${
                    (summary?.estimated_tokens ?? 0) > 0
                      ? ` · ${n(summary?.estimated_tokens)} estimated`
                      : ""
                  }`
                : undefined
            }
          >
            <span className="text-sm tabular-nums text-foreground">
              {usage ? n(summary?.total_tokens) : "—"}
            </span>
          </PanelRow>
          <PanelRow
            label="Cost"
            description={
              summary?.priced
                ? "Priced from the unit cost set for this machine."
                : "A price per unit is not set yet, so no dollar figure is shown."
            }
          >
            <StatusBadge>{summary?.priced ? "Priced" : "Not priced yet"}</StatusBadge>
          </PanelRow>
          <PanelRow
            label="Rate limit"
            description={
              limit
                ? `${n(limit.request_remaining)} requests and ${compact(limit.token_remaining)} tokens left this minute`
                : "Not available"
            }
          >
            <span className="text-sm tabular-nums text-foreground">
              {limit ? `${n(limit.requests_per_min)}/min` : "—"}
            </span>
          </PanelRow>
          <PanelRow
            label="Spend caps"
            description="Daily and monthly caps come from the route policy. A request over a cap is refused, never moved to a paid model."
          >
            <StatusBadge tone="info">Set in policy</StatusBadge>
          </PanelRow>
          <details className="px-6 py-3 text-xs text-muted-foreground">
            <summary className="w-fit cursor-pointer select-none hover:text-foreground">
              Details
            </summary>
            <p className="mt-1 font-mono text-[11px] break-all">
              usage $/unit: {summary?.usage_unit_status ?? status?.usage_unit_status ?? "NEEDS-YOU"} ·
              policy: OPENVAULT_ROUTE_POLICY or vault/route_policy.json
            </p>
          </details>
        </Panel>

        <Panel
          flush
          title="Recent requests"
          description="The last few requests through FreeRoute today."
        >
          {loading && usage === null ? (
            <ListSkeleton />
          ) : recent.length === 0 ? (
            <div className="p-6">
              <EmptyState
                icon={<Activity />}
                title={usageErr ? "Usage unavailable" : "No requests today"}
                description={usageErr || "Send a test request to see it here."}
              />
            </div>
          ) : (
            <ul className="divide-y divide-border">
              {recent.map((ev) => {
                const ok = (ev.status ?? 0) >= 200 && (ev.status ?? 0) < 400;
                const model = ev.model_served || ev.model_requested || "auto";
                return (
                  <li
                    key={ev.event_id}
                    className="flex flex-col gap-2 px-6 py-3.5 sm:flex-row sm:items-center sm:justify-between"
                  >
                    <div className="min-w-0">
                      <p className="truncate text-sm font-medium text-foreground">
                        {ev.provider ? `${ev.provider} · ${model}` : model}
                      </p>
                      <p className="truncate text-xs text-muted-foreground">
                        {timeOf(ev.created_at)} · {n(ev.total_tokens)} tokens
                        {ev.estimated ? " (estimated)" : ""}
                        {typeof ev.latency_ms === "number" ? ` · ${n(ev.latency_ms)} ms` : ""}
                        {!ok && ev.error_type ? (
                          <span className="ml-1 font-mono text-[11px]">· {ev.error_type}</span>
                        ) : null}
                      </p>
                    </div>
                    <StatusBadge tone={ok ? "ok" : "error"} className="self-start sm:self-auto">
                      {ok ? "Served" : `Failed${ev.status ? ` (${ev.status})` : ""}`}
                    </StatusBadge>
                  </li>
                );
              })}
            </ul>
          )}
        </Panel>

        <Panel
          title="Cortex bind"
          description="Cortex checks OpenVault's public signing keys before it trusts a token. Minting stays on this machine. Never paste an ov_ token into chat, PRs, or logs."
          actions={
            <Button asChild variant="outline" size="sm">
              <Link href="/system">Control plane</Link>
            </Button>
          }
          className="lg:col-span-2"
        >
          {firstLoad ? (
            <div className="h-10 animate-pulse rounded-lg bg-muted" />
          ) : kids.length ? (
            <div className="space-y-2">
              <div className="flex flex-wrap items-center gap-2">
                <StatusBadge tone="ok">
                  {kids.length} signing key{kids.length === 1 ? "" : "s"} published
                </StatusBadge>
              </div>
              <ul className="flex flex-wrap gap-1.5">
                {kids.map((kid) => (
                  <li
                    key={kid}
                    className="rounded-md border border-border bg-muted/40 px-2 py-0.5 font-mono text-[11px] text-muted-foreground"
                  >
                    {kid}
                  </li>
                ))}
              </ul>
              <p className="font-mono text-[11px] text-muted-foreground">
                {status?.jwks_uri || "/.well-known/jwks.json"}
              </p>
            </div>
          ) : statusMissing ? (
            <EmptyState
              icon={<KeyRound />}
              title="Signing keys unavailable"
              description="FreeRoute status did not load. Press Try again above."
            />
          ) : (
            <EmptyState
              icon={<KeyRound />}
              title="No signing keys yet"
              description="Cortex cannot bind until OpenVault publishes a signing key. Open the control plane to set one up."
            />
          )}
        </Panel>

        <Panel
          title="Providers FreeRoute can spend"
          description="OpenAI-compatible providers with a catalogued chat model. Register, then install the key on Keys."
          className="lg:col-span-2"
        >
          {firstLoad ? (
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-3">
              {Array.from({ length: 3 }, (_, i) => (
                <div key={i} className="h-20 animate-pulse rounded-lg bg-muted" />
              ))}
            </div>
          ) : spendable.length === 0 ? (
            <EmptyState
              icon={<Network />}
              title="No providers listed"
              description={
                statusErr
                  ? "The catalog did not load. Press Refresh to try again."
                  : "The provider catalog is empty on this build."
              }
            />
          ) : (
            <ul className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-3">
              {spendable.map((p) => (
                <li
                  key={p.id}
                  className="flex items-start justify-between gap-3 rounded-lg border border-border p-4"
                >
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <p className="text-sm font-semibold text-foreground">{p.name}</p>
                      <StatusBadge tone={tierBadge(p.tier).tone}>{tierBadge(p.tier).label}</StatusBadge>
                    </div>
                    <p className="mt-1 truncate font-mono text-[11px] text-muted-foreground">
                      {p.chat_models?.[0] || p.id}
                    </p>
                  </div>
                  <Button asChild size="sm" variant="outline" className="shrink-0">
                    <Link href={`/tool/register?provider=${encodeURIComponent(p.id)}`}>
                      Register
                      <ArrowRight />
                    </Link>
                  </Button>
                </li>
              ))}
            </ul>
          )}
        </Panel>
      </div>
    </PageContainer>
  );
}
