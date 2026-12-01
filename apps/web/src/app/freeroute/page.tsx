"use client";

/**
 * FreeRoute: which saved keys can answer AI requests, a test question, and the
 * public signing keys Cortex checks. The cost per answer is not set yet, so the
 * usage_unit_status field is not shown.
 */

import { useCallback, useEffect, useId, useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { ChevronRight } from "lucide-react";
import { AdminRequiredNotice } from "@/components/shared/AdminRequiredNotice";
import { TechnicalDetails } from "@/components/shared/TechnicalDetails";
import { Button, buttonVariants } from "@/components/ui/button";
import DropdownMenu from "@/components/ui/DropdownMenu";
import { PageContainer } from "@/components/ui/PageContainer";
import { PageHeader } from "@/components/ui/PageHeader";
import { StatusBadge, type StatusTone } from "@/components/ui/StatusBadge";
import { Textarea } from "@/components/ui/textarea";
import { WarningCallout } from "@/components/ui/WarningCallout";
import { LONG_TIMEOUT_MS, apiGet, apiPost, isApiError } from "@/lib/api/client";
import { adminRequiredMessage, isSignInRefusal } from "@/keys/errors";
import { VaultSealBar } from "@/components/vault/VaultSealBar";
import { cn } from "@/lib/utils";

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

/** `signIn` is set when the admin guard refused: the page shows the sign-in box. */
type ChatFailure = { text: string; details: string[]; signIn?: boolean };

const ROLE_WORDS: Record<string, string> = {
  primary: "Main",
  backup: "Backup",
  free: "Free",
};

const TIER_WORDS: Record<string, string> = {
  freemium: "Free",
  paid: "Paid",
  local: "On this computer",
};

/** Kept as a "More keys" row even when the catalog does not list it. */
const GROQ: Spendable = { id: "groq", name: "Groq", tier: "freemium" };

/** Catalog names carry "(loopback)" or "(local)"; the row already says where it runs. */
const LOCAL_SUFFIX = /\s*\((?:loopback|local)\)\s*$/i;

const OPENVAULT_DOWN = "Could not reach OpenVault. Check that it is running, then press Refresh.";

/** What the page shows when the status load fails. `signIn`: show the sign-in box. */
type LoadFailure = { text: string; signIn: boolean };

function describeLoadError(e: unknown): LoadFailure {
  if (isApiError(e) && e.status === 401) {
    return { text: adminRequiredMessage(), signIn: isSignInRefusal(e) };
  }
  if (isApiError(e) && e.kind === "http") {
    return { text: "OpenVault could not load this page. Press Refresh to try again.", signIn: false };
  }
  return { text: OPENVAULT_DOWN, signIn: false };
}

type HopView = { tone: StatusTone; word: string; hint?: string; ready: boolean };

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
    return { tone: "danger", word: "Key rejected", hint: "Replace it on the Keys page.", ready: false };
  }
  if (h.circuit && h.circuit !== "closed") {
    return { tone: "warning", word: "Paused", hint: "Too many errors. Retrying soon.", ready: false };
  }
  if (h.park_until) {
    return { tone: "warning", word: "Limit reached", hint: "Retrying later.", ready: false };
  }
  if (!unreachable && h.provider && !spendIds.has(h.provider)) {
    return { tone: "neutral", word: "Manual only", hint: "Not picked automatically.", ready: false };
  }
  if (precheck === "ok") return { tone: "success", word: "Ready", ready: true };
  if (unreachable) {
    return {
      tone: "danger",
      word: "Not reachable",
      hint: h.served_local
        ? "Start the local model, then press Refresh."
        : "Check your internet connection.",
      ready: false,
    };
  }
  return { tone: "neutral", word: "Not tested", ready: false };
}

function describeChatError(e: unknown): ChatFailure {
  if (!isApiError(e)) {
    return { text: "The test failed. Try again in a moment.", details: [String(e)] };
  }
  if (e.kind === "timeout") {
    return { text: "No answer within 3 minutes. Try a shorter question.", details: [] };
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
    return { text: "None of your keys could answer. Add a working key, then try again.", details };
  }
  if (e.status === 401) {
    return { text: adminRequiredMessage(), details, signIn: isSignInRefusal(e) };
  }
  if (e.status === 403) {
    return {
      text: "Not allowed from here. Open the console on the computer running OpenVault.",
      details,
    };
  }
  if (e.status === 429) {
    return { text: "Too many requests. Wait a minute, then try again.", details };
  }
  if (/sealed/i.test(e.message)) {
    return { text: "The vault is locked. Unlock it above, then try again.", details };
  }
  return { text: "The test failed. Try again in a moment.", details };
}

export default function FreeRoutePage() {
  const router = useRouter();
  const promptId = useId();
  const [status, setStatus] = useState<Status | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadErr, setLoadErr] = useState<LoadFailure | null>(null);
  const [vaultSealed, setVaultSealed] = useState<boolean | null>(null);
  const [prompt, setPrompt] = useState("");
  const [asked, setAsked] = useState("");
  const [reply, setReply] = useState("");
  const [chatErr, setChatErr] = useState<ChatFailure | null>(null);
  const [chatBusy, setChatBusy] = useState(false);
  const loadedSealed = useRef<boolean | null>(null);
  // State updates land after a render, so two fast clicks could both start a send.
  const sending = useRef(false);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const st = await apiGet<Status>("/api/freeroute/status");
      loadedSealed.current = Boolean(st.sealed);
      setStatus(st);
      setLoadErr(null);
    } catch (e) {
      setLoadErr(describeLoadError(e));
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
    if (!text || sending.current) return;
    sending.current = true;
    setChatBusy(true);
    setReply("");
    setAsked("");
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
        setAsked(text);
        setReply(content);
        setPrompt("");
      } else if (out.error?.message) {
        setChatErr({
          text: "No answer came back. Try again in a moment.",
          details: [out.error.message],
        });
      } else {
        setChatErr({
          text: "No answer came back. Check that a key shows Ready, then try again.",
          details: [],
        });
      }
    } catch (e) {
      setChatErr(describeChatError(e));
    } finally {
      sending.current = false;
      setChatBusy(false);
      void load();
    }
  }, [prompt, load]);

  const onSubmit = (e: FormEvent) => {
    e.preventDefault();
    void sendChat();
  };

  // Enter alone adds a line; Ctrl+Enter or Cmd+Enter sends.
  const onPromptKey = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      void sendChat();
    }
  };

  const sealed = vaultSealed ?? status?.sealed ?? false;
  const kids = status?.kids ?? [];
  const kidCount = status?.kid_count ?? kids.length;
  const hops = status?.hops ?? [];
  // A LiteLLM proxy only counts as spendable once one of its hops passed a check.
  const spendable = (status?.spendable ?? []).filter((p) => {
    if (p.id !== "litellm") return true;
    return hops.some((h) => h.provider === "litellm" && h.precheck_status === "ok");
  });
  const spendIds = new Set(spendable.map((p) => p.id));
  const moreProviders = spendIds.has(GROQ.id) ? spendable : [GROQ, ...spendable];
  const views = hops.map((h) => hopView(h, spendIds));
  const readyCount = views.filter((v) => v.ready).length;
  const labelCounts = new Map<string, number>();
  for (const h of hops) {
    const name = h.label || h.provider || "Key";
    labelCounts.set(name, (labelCounts.get(name) ?? 0) + 1);
  }

  return (
    <PageContainer>
      <PageHeader
        title="FreeRoute"
        description="Sends AI requests through your keys, trying each in turn."
        actions={
          <>
            <Button variant="outline" size="sm" disabled={loading} onClick={() => void load()}>
              {loading ? "Refreshing..." : "Refresh"}
            </Button>
            <DropdownMenu
              triggerAriaLabel="More FreeRoute actions"
              triggerClassName={cn(buttonVariants({ variant: "outline", size: "sm" }), "w-8 px-0")}
              actions={[
                { id: "add-key", label: "Add key", onClick: () => router.push("/keys#free") },
                { id: "settings", label: "Open settings", onClick: () => router.push("/system") },
              ]}
            />
          </>
        }
      />

      <VaultSealBar onStatus={onVaultStatus} onlyWhenLocked />

      <div aria-live="polite">
        {status === null && loading ? (
          <p className="mt-6 text-sm text-muted-foreground">Loading...</p>
        ) : null}
        {loadErr?.signIn && !loading ? (
          <AdminRequiredNotice
            className="mt-6"
            message={loadErr.text}
            onSignedIn={() => void load()}
          />
        ) : null}
        {loadErr && !loadErr.signIn && status === null && !loading ? (
          <WarningCallout
            tone="danger"
            className="mt-6"
            title="Could not load FreeRoute"
            description={loadErr.text}
          />
        ) : null}
        {loadErr && !loadErr.signIn && status !== null ? (
          <p className="mt-6 text-sm text-destructive">{loadErr.text}</p>
        ) : null}
      </div>

      {status !== null ? (
        <div className="mt-8 space-y-8">
          <section aria-labelledby="fr-keys">
            <div className="flex flex-wrap items-center gap-2">
              <h2 id="fr-keys" className="text-base font-semibold text-foreground">
                Your keys
              </h2>
              {hops.length ? (
                <StatusBadge tone={readyCount ? "success" : "warning"}>
                  {readyCount} of {hops.length} ready
                </StatusBadge>
              ) : null}
            </div>

            {hops.length === 0 ? (
              <div className="mt-3 flex flex-wrap items-center gap-3">
                <p className="text-sm text-muted-foreground">
                  {sealed ? "Unlock the vault to see your keys." : "No keys yet."}
                </p>
                {sealed ? null : (
                  <Button asChild size="sm" variant="outline">
                    <Link href="/keys#free">Add key</Link>
                  </Button>
                )}
              </div>
            ) : (
              <ul className="mt-3 divide-y divide-border rounded-xl border border-border">
                {hops.map((h, i) => {
                  const view = views[i];
                  const label = h.label || h.provider || "Key";
                  const name = label.replace(LOCAL_SUFFIX, "");
                  const keyId = h.key_id ?? "";
                  const showEnding =
                    (labelCounts.get(label) ?? 0) > 1 && keyId.length >= 4 && !keyId.startsWith("local:");
                  const role = ROLE_WORDS[h.role ?? ""] ?? "";
                  const sub = h.served_local
                    ? "On this computer"
                    : [role ? `${role} key` : "", showEnding ? `ending ${keyId.slice(-4)}` : ""]
                        .filter(Boolean)
                        .join(", ");
                  const detail = [sub, view.hint].filter(Boolean).join(". ");
                  return (
                    <li key={keyId || `${name}-${i}`} className="px-3 py-2.5 sm:px-4">
                      <div className="flex items-center justify-between gap-3">
                        <p className="min-w-0 break-words text-sm font-medium text-foreground">{name}</p>
                        <StatusBadge tone={view.tone} className="shrink-0">
                          {view.word}
                        </StatusBadge>
                      </div>
                      {detail ? <p className="mt-0.5 text-xs text-muted-foreground">{detail}</p> : null}
                    </li>
                  );
                })}
              </ul>
            )}

            <details className="mt-3">
              <summary className="w-fit cursor-pointer select-none rounded text-sm font-medium text-foreground/80 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40">
                Get more keys
              </summary>
              <ul className="mt-2 divide-y divide-border rounded-xl border border-border">
                {moreProviders.map((p) => {
                  const tier = TIER_WORDS[p.tier] ?? "";
                  const name = p.name.replace(LOCAL_SUFFIX, "");
                  return (
                    <li key={p.id}>
                      <Link
                        href={`/tool/register?provider=${encodeURIComponent(p.id)}`}
                        aria-label={`${p.tier === "local" ? "Set up" : "Get key for"} ${name}`}
                        className="flex min-h-11 items-center gap-2 px-3 py-2 hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40 sm:px-4"
                      >
                        <span className="min-w-0 flex-1 break-words text-sm text-foreground">{name}</span>
                        {tier ? (
                          <StatusBadge tone="neutral" dot={false}>
                            {tier}
                          </StatusBadge>
                        ) : null}
                        <span className="flex shrink-0 items-center text-xs font-medium text-muted-foreground">
                          {p.tier === "local" ? "Set up" : "Get key"}
                          <ChevronRight aria-hidden className="size-4" />
                        </span>
                      </Link>
                    </li>
                  );
                })}
              </ul>
            </details>
          </section>

          <section aria-labelledby="fr-test">
            <h2 id="fr-test" className="text-base font-semibold text-foreground">
              Test
            </h2>
            <form onSubmit={onSubmit} className="mt-3 max-w-2xl">
              <label htmlFor={promptId} className="sr-only">
                Question
              </label>
              <Textarea
                id={promptId}
                className="min-h-[96px]"
                value={prompt}
                onChange={(e) => setPrompt(e.target.value)}
                onKeyDown={onPromptKey}
                placeholder="Send a short question through your keys"
                disabled={chatBusy}
              />
              <Button
                type="submit"
                size="sm"
                variant={sealed || loadErr?.signIn || chatErr?.signIn ? "outline" : "default"}
                className="mt-2 max-sm:w-full"
                disabled={chatBusy || !prompt.trim()}
              >
                {chatBusy ? "Sending..." : "Send"}
              </Button>
            </form>
            <div aria-live="polite" className="max-w-2xl">
              {reply ? (
                <div className="mt-4">
                  {asked ? (
                    <p className="break-words text-xs text-muted-foreground">You asked: {asked}</p>
                  ) : null}
                  <pre className="mt-2 max-h-64 overflow-auto whitespace-pre-wrap break-words rounded-xl border border-border bg-background p-3 font-sans text-sm text-foreground">
                    {reply}
                  </pre>
                </div>
              ) : null}
              {chatErr?.signIn ? (
                <AdminRequiredNotice
                  className="mt-4"
                  message={chatErr.text}
                  onSignedIn={() => setChatErr(null)}
                />
              ) : null}
              {chatErr && !chatErr.signIn ? (
                <div className="mt-4 rounded-xl border border-danger-border bg-danger-bg p-3">
                  <p className="text-sm font-medium text-danger">{chatErr.text}</p>
                  {chatErr.details.length ? (
                    <TechnicalDetails className="mt-2">
                      <ul className="space-y-1 break-words font-mono">
                        {chatErr.details.map((line, i) => (
                          <li key={i}>{line}</li>
                        ))}
                      </ul>
                    </TechnicalDetails>
                  ) : null}
                </div>
              ) : null}
            </div>
          </section>

          <section aria-labelledby="fr-signing" className="border-t border-border pt-4">
            <div className="flex flex-wrap items-center gap-2">
              <h2 id="fr-signing" className="text-sm font-semibold text-foreground">
                Cortex signing keys
              </h2>
              <StatusBadge tone={kidCount ? "success" : "warning"}>
                {kidCount ? `${kidCount} ready` : "None yet"}
              </StatusBadge>
            </div>
            {kidCount ? null : (
              <p className="mt-1 text-xs text-muted-foreground">
                {sealed ? "Unlock the vault to create one." : "Press Refresh to create one."}
              </p>
            )}
            <TechnicalDetails
              className="mt-2"
              rows={[["Public address", status.jwks_uri || "/.well-known/jwks.json"]]}
            >
              <p>Public keys Cortex uses to trust this vault.</p>
              {kids.length ? (
                <ul className="space-y-1 break-all font-mono text-foreground">
                  {kids.map((kid) => (
                    <li key={kid}>{kid}</li>
                  ))}
                </ul>
              ) : null}
            </TechnicalDetails>
          </section>
        </div>
      ) : null}
    </PageContainer>
  );
}
