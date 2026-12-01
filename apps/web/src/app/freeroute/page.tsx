"use client";

/**
 * FreeRoute: which saved keys can answer AI requests, a test question, and the
 * public signing keys Cortex checks. The cost per answer is not set yet, so the
 * usage_unit_status field is not shown.
 */

import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import Link from "next/link";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { PageContainer } from "@/components/ui/PageContainer";
import { PageHeader } from "@/components/ui/PageHeader";
import { Textarea } from "@/components/ui/textarea";
import { WarningCallout } from "@/components/ui/WarningCallout";
import { LONG_TIMEOUT_MS, apiGet, apiPost, isApiError } from "@/lib/api/client";
import { adminRequiredMessage } from "@/keys/errors";
import { cn } from "@/lib/utils";
import { VaultSealBar } from "@/components/vault/VaultSealBar";

type Hop = {
  key_id?: string;
  label?: string;
  provider?: string;
  role?: string;
  circuit?: string;
  precheck_status?: string;
  park_until?: number | string | null;
  served_local?: boolean;
  local_reason?: string;
};

type Spendable = {
  id: string;
  name: string;
  tier: string;
  register_url?: string;
};

type Status = {
  sealed?: boolean;
  kid_count?: number;
  kids?: string[];
  jwks_uri?: string;
  pooled_key_count?: number;
  hops?: Hop[];
  spendable?: Spendable[];
};

type ChatChoice = { message?: { content?: string } };
type ChatResponse = {
  choices?: ChatChoice[];
  error?: { message?: string };
};

type ChatFailure = { text: string; details: string[] };

type Tone = "success" | "danger" | "warning" | "neutral";

const TONE: Record<Tone, { box: string; dot: string }> = {
  success: { box: "border-success-border bg-success-bg text-success", dot: "bg-success" },
  danger: { box: "border-danger-border bg-danger-bg text-danger", dot: "bg-danger" },
  warning: { box: "border-warning-border bg-warning-bg text-warning", dot: "bg-warning" },
  neutral: { box: "border-border bg-muted/40 text-muted-foreground", dot: "bg-muted-foreground/60" },
};

const ROLE_WORDS: Record<string, string> = {
  primary: "Main",
  backup: "Backup",
  free: "Free",
};

const TIER_WORDS: Record<string, string> = {
  freemium: "Free tier",
  paid: "Paid",
  local: "Runs on this computer",
};

/** Catalog names carry "(loopback)" or "(local)"; the row already says where it runs. */
const LOCAL_SUFFIX = /\s*\((?:loopback|local)\)\s*$/i;

const OPENVAULT_DOWN =
  "Could not reach OpenVault on this computer. Check that it is running, then press Refresh.";

type HopView = { tone: Tone; word: string; hint?: string; ready: boolean };

/**
 * One status word per hop. A hop whose provider is not in the spendable list
 * is not picked for a model=auto request, but role routing or the Anthropic
 * opt-in can still use it, so it is neutral unless its own checks failed.
 */
function hopView(h: Hop, spendIds: ReadonlySet<string>): HopView {
  const precheck = (h.precheck_status || "").toLowerCase();
  const unreachable =
    precheck === "error" || precheck === "local_unreachable" || Boolean(h.local_reason);
  if (precheck === "auth_fail") {
    return {
      tone: "danger",
      word: "Key rejected",
      hint: "The provider did not accept this key. Replace it on the Keys page.",
      ready: false,
    };
  }
  if (h.circuit && h.circuit !== "closed") {
    return {
      tone: "warning",
      word: "Paused after errors",
      hint: "FreeRoute will try it again shortly.",
      ready: false,
    };
  }
  if (h.park_until) {
    return {
      tone: "warning",
      word: "Resting",
      hint: "This key hit a usage limit. FreeRoute will try it again later.",
      ready: false,
    };
  }
  if (!unreachable && h.provider && !spendIds.has(h.provider)) {
    return {
      tone: "neutral",
      word: "Not used for free answers",
      hint: "FreeRoute does not pick this key on its own. It stays saved for other uses, such as routing rules.",
      ready: false,
    };
  }
  if (precheck === "ok") return { tone: "success", word: "Ready", ready: true };
  if (unreachable) {
    return {
      tone: "danger",
      word: "Not reachable",
      hint: h.served_local
        ? "Start the local model on this computer, then press Refresh."
        : "OpenVault could not reach this provider. Check your internet connection.",
      ready: false,
    };
  }
  return { tone: "neutral", word: "Not checked yet", ready: false };
}

function describeChatError(e: unknown): ChatFailure {
  if (!isApiError(e)) {
    return { text: "The test question failed. Try again in a moment.", details: [String(e)] };
  }
  if (e.kind === "timeout") {
    return {
      text: "No answer came back within 3 minutes. Try a shorter question, or check that a key above shows Ready.",
      details: [],
    };
  }
  if (e.kind === "network") {
    return { text: OPENVAULT_DOWN, details: [] };
  }
  const detail =
    e.detail && typeof e.detail === "object"
      ? (e.detail as { type?: unknown; details?: unknown })
      : {};
  const reasons = Array.isArray(detail.details)
    ? detail.details.filter((item): item is string => typeof item === "string" && item !== "")
    : [];
  const details = [...new Set([e.message, ...reasons].filter(Boolean))];
  if (detail.type === "openvault_fallback_exhausted") {
    return {
      text: "None of your saved keys could answer. Add a working free key on the Keys page, then try again.",
      details,
    };
  }
  if (e.status === 401) return { text: adminRequiredMessage(), details };
  if (e.status === 403) {
    return {
      text: "OpenVault did not allow this test from here. Open the console on the computer where OpenVault runs, then try again.",
      details,
    };
  }
  if (e.status === 429) {
    return { text: "Too many requests right now. Wait a minute, then try again.", details };
  }
  if (/sealed/i.test(e.message)) {
    return { text: "The vault is locked. Unlock it above, then try again.", details };
  }
  return { text: "The test question failed. Try again in a moment.", details };
}

function StatusBadge({ tone, children }: { tone: Tone; children: ReactNode }) {
  return (
    <span
      className={cn(
        "inline-flex shrink-0 items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-xs font-medium",
        TONE[tone].box,
      )}
    >
      <span aria-hidden className={cn("size-1.5 shrink-0 rounded-full", TONE[tone].dot)} />
      {children}
    </span>
  );
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-2xl border border-border bg-card p-4">
      <p className="text-xs text-muted-foreground">{label}</p>
      <p className="mt-1 text-lg font-semibold tabular-nums text-foreground">{value}</p>
    </div>
  );
}

function TechDetails({ children }: { children: ReactNode }) {
  return (
    <details className="mt-4 rounded-xl border border-border bg-background/40 px-4 py-3 text-xs text-muted-foreground">
      <summary className="cursor-pointer select-none font-medium text-foreground/80 hover:text-foreground">
        Technical details
      </summary>
      <div className="mt-3 space-y-1.5">{children}</div>
    </details>
  );
}

export default function FreeRoutePage() {
  const [status, setStatus] = useState<Status | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadErr, setLoadErr] = useState("");
  const [vaultSealed, setVaultSealed] = useState<boolean | null>(null);
  const [prompt, setPrompt] = useState("");
  const [reply, setReply] = useState("");
  const [chatErr, setChatErr] = useState<ChatFailure | null>(null);
  const [chatBusy, setChatBusy] = useState(false);
  const loadedSealed = useRef<boolean | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const st = await apiGet<Status>("/api/freeroute/status");
      loadedSealed.current = Boolean(st.sealed);
      setStatus(st);
      setLoadErr("");
    } catch {
      setLoadErr(OPENVAULT_DOWN);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  // The seal bar owns unlock. Reload hops only when its lock state differs
  // from what the last status load saw.
  const onVaultStatus = useCallback(
    (st: { sealed?: boolean }) => {
      const next = Boolean(st.sealed);
      setVaultSealed(next);
      if (loadedSealed.current !== null && loadedSealed.current !== next) void load();
    },
    [load],
  );

  const sendChat = useCallback(async () => {
    const text = prompt.trim();
    if (!text || chatBusy) return;
    setChatBusy(true);
    setReply("");
    setChatErr(null);
    try {
      const out = await apiPost<ChatResponse>(
        "/v1/chat/completions",
        {
          model: "auto",
          messages: [{ role: "user", content: text }],
          stream: false,
        },
        { timeoutMs: LONG_TIMEOUT_MS },
      );
      const content = out.choices?.[0]?.message?.content?.trim();
      if (content) {
        setReply(content);
      } else if (out.error?.message) {
        setChatErr({
          text: "The test question did not get an answer. Try again in a moment.",
          details: [out.error.message],
        });
      } else {
        setChatErr({
          text: "No answer came back. Check that at least one key above shows Ready, then try again.",
          details: [],
        });
      }
    } catch (e) {
      setChatErr(describeChatError(e));
    } finally {
      setChatBusy(false);
      void load();
    }
  }, [prompt, chatBusy, load]);

  const sealed = vaultSealed ?? status?.sealed ?? false;
  const kids = status?.kids ?? [];
  const hops = status?.hops ?? [];
  // A LiteLLM proxy only counts as spendable once one of its hops passed a check.
  const spendable = (status?.spendable ?? []).filter((p) => {
    if (p.id !== "litellm") return true;
    return hops.some((h) => h.provider === "litellm" && h.precheck_status === "ok");
  });
  const spendIds = new Set(spendable.map((p) => p.id));
  const views = hops.map((h) => hopView(h, spendIds));
  const readyCount = views.filter((v) => v.ready).length;
  const labelCounts = new Map<string, number>();
  for (const h of hops) {
    const name = h.label || h.provider || "Key";
    labelCounts.set(name, (labelCounts.get(name) ?? 0) + 1);
  }

  return (
    <PageContainer>
      <div className="mb-8 flex flex-wrap items-start justify-between gap-4">
        <div className="min-w-0 flex-1">
          <PageHeader
            title="FreeRoute"
            description="FreeRoute answers AI requests with your saved keys. It tries one key, and if that fails it moves on to the next. Check which keys are ready below, or send a test question."
          />
        </div>
        <Button variant="outline" size="sm" disabled={loading} onClick={() => void load()}>
          {loading && status ? "Refreshing..." : "Refresh"}
        </Button>
      </div>

      <VaultSealBar onStatus={onVaultStatus} />

      {status === null && loading ? (
        <p className="mb-6 text-sm text-muted-foreground">Loading...</p>
      ) : null}

      {loadErr && status === null ? (
        <WarningCallout
          tone="danger"
          className="mb-6"
          title="Could not load FreeRoute"
          description={loadErr}
          actions={
            <Button size="sm" variant="outline" onClick={() => void load()}>
              Try again
            </Button>
          }
        />
      ) : null}

      {loadErr && status !== null ? (
        <p className="mb-4 text-sm text-destructive">Could not refresh. {loadErr}</p>
      ) : null}

      {status !== null ? (
        <>
          {sealed ? (
            <WarningCallout
              className="mb-6"
              title="The vault is locked"
              description="Unlock it above so FreeRoute can use your keys."
            />
          ) : null}

          <div className="mb-6 grid grid-cols-2 gap-3">
            <Stat label="Keys ready to answer" value={`${readyCount} of ${hops.length}`} />
            <Stat label="Signing keys" value={String(status.kid_count ?? kids.length)} />
          </div>

          <Card className="mb-6 p-5">
            <h2 className="text-base font-semibold text-foreground">Your keys</h2>
            <p className="mt-1 text-sm text-muted-foreground">
              FreeRoute tries these one after another until one answers.
            </p>
            {hops.length === 0 ? (
              <p className="mt-4 text-sm text-muted-foreground">
                {sealed
                  ? "Unlock the vault to see your keys."
                  : "No keys are set up for routing yet. Add a free key on the Keys page."}
              </p>
            ) : (
              <ul className="mt-4 divide-y divide-border rounded-xl border border-border">
                {hops.map((h, i) => {
                  const view = views[i];
                  const label = h.label || h.provider || "Key";
                  const name = label.replace(LOCAL_SUFFIX, "");
                  const keyId = h.key_id ?? "";
                  const showEnding =
                    (labelCounts.get(label) ?? 0) > 1 && keyId.length >= 4 && !keyId.startsWith("local:");
                  const role = ROLE_WORDS[h.role ?? ""] ?? "";
                  const sub = h.served_local
                    ? "Runs on this computer"
                    : [role ? `${role} key` : "", showEnding ? `ID …${keyId.slice(-4)}` : ""]
                        .filter(Boolean)
                        .join(", ");
                  return (
                    <li
                      key={keyId || `${name}-${i}`}
                      className="flex flex-wrap items-start justify-between gap-x-4 gap-y-2 px-4 py-3"
                    >
                      <div className="min-w-0 flex-1 basis-48">
                        <p className="text-sm font-medium text-foreground">{name}</p>
                        {sub ? <p className="mt-0.5 text-xs text-muted-foreground">{sub}</p> : null}
                        {view.hint ? (
                          <p className="mt-1 text-xs text-muted-foreground">{view.hint}</p>
                        ) : null}
                      </div>
                      <StatusBadge tone={view.tone}>{view.word}</StatusBadge>
                    </li>
                  );
                })}
              </ul>
            )}
            <div className="mt-4 flex flex-wrap gap-2">
              <Button asChild size="sm">
                <Link href="/keys#free">Add a free key</Link>
              </Button>
              <Button asChild size="sm" variant="outline">
                <Link href="/tool/register?provider=groq">Get a free Groq key</Link>
              </Button>
              <Button asChild size="sm" variant="ghost">
                <Link href="/system">System settings</Link>
              </Button>
            </div>
          </Card>

          <Card className="mb-6 p-5">
            <h2 className="text-base font-semibold text-foreground">Send a test question</h2>
            <p className="mt-1 text-sm text-muted-foreground">
              Check that routing works by sending a short question through your saved keys. It runs
              on this computer only.
            </p>
            <Textarea
              className="mt-3 min-h-[96px]"
              value={prompt}
              onChange={(e) => setPrompt(e.target.value)}
              placeholder="Type a short question, for example: Say hello"
              disabled={chatBusy}
            />
            <div className="mt-3 flex flex-wrap gap-2">
              <Button size="sm" disabled={chatBusy || !prompt.trim()} onClick={() => void sendChat()}>
                {chatBusy ? "Sending..." : "Send test question"}
              </Button>
            </div>
            <div aria-live="polite">
              {reply ? (
                <div className="mt-4">
                  <StatusBadge tone="success">Answer received</StatusBadge>
                  <pre className="mt-2 max-h-64 overflow-auto whitespace-pre-wrap break-words rounded-xl border border-border bg-background p-3 font-sans text-sm text-foreground">
                    {reply}
                  </pre>
                </div>
              ) : null}
              {chatErr ? (
                <div className="mt-4 rounded-xl border border-danger-border bg-danger-bg p-3">
                  <p className="text-sm font-medium text-danger">{chatErr.text}</p>
                  <div className="mt-2 flex flex-wrap gap-2">
                    <Button asChild size="sm" variant="outline">
                      <Link href="/keys#free">Open Keys</Link>
                    </Button>
                  </div>
                  {chatErr.details.length ? (
                    <TechDetails>
                      <ul className="space-y-1 break-words font-mono">
                        {chatErr.details.map((line, i) => (
                          <li key={i}>{line}</li>
                        ))}
                      </ul>
                    </TechDetails>
                  ) : null}
                </div>
              ) : null}
            </div>
          </Card>

          <Card className="mb-6 p-5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h2 className="text-base font-semibold text-foreground">Signing keys for Cortex</h2>
              <StatusBadge tone={kids.length ? "success" : "warning"}>
                {kids.length ? "Ready" : "None yet"}
              </StatusBadge>
            </div>
            <p className="mt-1 text-sm text-muted-foreground">
              Cortex checks these public signing keys before it trusts this vault. Keep your
              OpenVault tokens private and never paste one into a chat or support ticket.
            </p>
            {kids.length === 0 ? (
              <p className="mt-3 text-sm text-warning">
                No signing key yet, so Cortex cannot connect. Unlock the vault, then press Refresh.
                OpenVault creates one for you.
              </p>
            ) : null}
            <TechDetails>
              <p>
                Public address:{" "}
                <span className="break-all font-mono text-foreground">
                  {status.jwks_uri || "/.well-known/jwks.json"}
                </span>
              </p>
              {kids.length ? (
                <ul className="space-y-1 break-all font-mono text-foreground">
                  {kids.map((kid) => (
                    <li key={kid}>{kid}</li>
                  ))}
                </ul>
              ) : null}
            </TechDetails>
          </Card>

          {spendable.length ? (
            <details className="rounded-2xl border border-border bg-card p-5">
              <summary className="cursor-pointer select-none text-base font-semibold text-foreground">
                All providers FreeRoute can use ({spendable.length})
              </summary>
              <p className="mt-2 text-sm text-muted-foreground">
                Save a key for any of these and FreeRoute can use it.
              </p>
              <ul className="mt-3 divide-y divide-border">
                {spendable.map((p) => {
                  const tier = TIER_WORDS[p.tier] ?? "";
                  return (
                    <li key={p.id} className="flex flex-wrap items-center justify-between gap-2 py-2.5">
                      <div className="flex min-w-0 flex-wrap items-center gap-2">
                        <span className="text-sm text-foreground">{p.name.replace(LOCAL_SUFFIX, "")}</span>
                        {tier ? (
                          <span className="rounded-full border border-border bg-muted/40 px-2 py-0.5 text-xs text-muted-foreground">
                            {tier}
                          </span>
                        ) : null}
                      </div>
                      <Button asChild size="sm" variant="outline">
                        <Link href={`/tool/register?provider=${encodeURIComponent(p.id)}`}>
                          {p.tier === "local" ? "Set up" : "Get key"}
                        </Link>
                      </Button>
                    </li>
                  );
                })}
              </ul>
            </details>
          ) : null}
        </>
      ) : null}
    </PageContainer>
  );
}
