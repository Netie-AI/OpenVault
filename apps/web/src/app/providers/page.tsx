"use client";

/**
 * Providers: paste a provider key once. OpenVault makes one real test call
 * with it, then stores it. Nothing is stored when the test fails.
 *
 * Writes go to the Next route /api/provider-cards, which forwards the
 * X-OpenVault-Admin header this tab presents and scrubs it (and the pasted
 * key) from the reply. The admin token lives in sessionStorage for this tab
 * only (openvault.admin), shared with the Keys page via lib/api/adminSession.
 */

import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { ExternalLink, KeyRound, ShieldAlert, ShieldCheck } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { PageContainer } from "@/components/ui/PageContainer";
import { PageHeader } from "@/components/ui/PageHeader";
import { EmptyState, Notice, StatusBadge, StatusBar, type Tone } from "@/components/ui/Panel";
import { VaultSealBar } from "@/components/vault/VaultSealBar";
import { clearAdminSession, readAdminSession, writeAdminSession } from "@/lib/api/adminSession";
import { apiFetch, BROWSER_API_PREFIX, isApiError } from "@/lib/api/client";
import { listKeys, type KeyRow } from "@/lib/api/keys";

type Card = {
  id: string;
  name: string;
  register_url: string;
  icon: string;
};

type Section = {
  id: string;
  title: string;
  note: string;
  cards: Card[];
};

type CardsPayload = {
  sections: Section[];
};

type AddBody = {
  label?: string;
  masked_id?: string;
  outcome?: string;
};

type Result = { tone: Tone; text: string };

type VaultKey = KeyRow & { lifecycle?: string };

/** The route gives the upstream 30s; leave room for it to answer first. */
const ADD_TIMEOUT_MS = 45_000;

const SECTION_HINT: Record<string, string> = {
  free: "Free tiers. Good first hops for FreeRoute.",
  premium: "Paid providers. You are billed by the provider.",
};

function scrub(text: string, hidden: string): string {
  if (!hidden || !text.includes(hidden)) return text;
  return text.split(hidden).join("");
}

/** Plain-language result for one test-and-add, with the next step. */
function describeOutcome(body: AddBody, providerName: string): Result {
  const outcome = (body.outcome ?? "").trim();
  const who = body.label || providerName;
  const masked = body.masked_id ? ` (${body.masked_id})` : "";
  if (outcome === "added") {
    return { tone: "ok", text: `Key works. Added ${who}${masked} to the vault.` };
  }
  if (outcome === "duplicate") {
    return { tone: "info", text: `This key is already in the vault as ${who}${masked}.` };
  }
  if (outcome === "vault is sealed") {
    return { tone: "warn", text: "The vault is locked. Unlock it at the top of the page, then try again." };
  }
  if (outcome === "no key entered") {
    return { tone: "warn", text: "Paste a key first." };
  }
  if (outcome.startsWith("test call failed")) {
    const code = /HTTP (\d{3})/.exec(outcome)?.[1];
    if (code === "401" || code === "403") {
      return {
        tone: "error",
        text: `${providerName} rejected this key. Check you copied all of it, then try again.`,
      };
    }
    if (code === "429") {
      return {
        tone: "warn",
        text: `${providerName} is rate limiting this key. Wait a minute, then try again.`,
      };
    }
    if (outcome.includes("timeout") || outcome.includes("unreachable")) {
      return {
        tone: "error",
        text: `Could not reach ${providerName}. Check your internet connection, then try again.`,
      };
    }
    return {
      tone: "error",
      text: `The test call to ${providerName} failed${code ? ` (HTTP ${code})` : ""}. Check the key, then try again.`,
    };
  }
  const said = outcome || "the test did not finish";
  return {
    tone: "error",
    text: `Not added: ${said}. Check the key, then try again.`,
  };
}

function CardForm({
  card,
  tier,
  added,
  sealed,
  onNeedsAdmin,
  onAdded,
}: {
  card: Card;
  /** Section title, shown as the badge when the vault key list is unavailable. */
  tier: string;
  /** Vault holds an active key for this provider. null while loading, undefined when unknown. */
  added: boolean | null | undefined;
  sealed: boolean;
  /** `rejected` is true when this tab sent a token and OpenVault refused it. */
  onNeedsAdmin: (retry: () => void, rejected: boolean) => void;
  onAdded: () => void;
}) {
  const [secret, setSecret] = useState("");
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<Result | null>(null);
  const [iconOk, setIconOk] = useState(true);
  const inputId = `provider-secret-${card.id}`;

  const submit = useCallback(
    async (pasted: string) => {
      const presented = readAdminSession().trim();
      setBusy(true);
      setResult(null);
      try {
        const headers: Record<string, string> = {
          "content-type": "application/json",
          accept: "application/json",
        };
        if (presented) headers["X-OpenVault-Admin"] = presented;
        const res = await fetch("/api/provider-cards", {
          method: "POST",
          headers,
          body: JSON.stringify({ provider: card.id, secret: pasted }),
          cache: "no-store",
          signal: AbortSignal.timeout(ADD_TIMEOUT_MS),
        });
        const data = (await res.json().catch(() => null)) as AddBody | null;
        if (res.status === 401) {
          setResult({
            tone: "warn",
            text: presented
              ? "The admin token was not accepted. Paste it again above; this key will be tested again."
              : "Adding a key needs admin access. Paste the admin token above; this key will be tested then.",
          });
          onNeedsAdmin(() => void submit(pasted), Boolean(presented));
          return;
        }
        if (res.status === 403) {
          setResult({
            tone: "error",
            text: "OpenVault refused this request from here. Add keys from the console on the machine that runs OpenVault.",
          });
          return;
        }
        // The Next route answers 502 only when it could not get a reply from
        // OpenVault itself; the backend reports provider failures as 400.
        if (res.status === 502) {
          setResult({
            tone: "error",
            text: "OpenVault did not answer. Check that it is running on this machine, then try again.",
          });
          return;
        }
        const hide = (value: string | undefined) => scrub(scrub(String(value ?? ""), pasted), presented);
        const shown = describeOutcome(
          { label: hide(data?.label), masked_id: hide(data?.masked_id), outcome: hide(data?.outcome) },
          card.name,
        );
        setResult(shown);
        if (data?.outcome === "added" || data?.outcome === "duplicate") onAdded();
      } catch (err) {
        const timedOut = err instanceof DOMException && err.name === "TimeoutError";
        setResult({
          tone: "error",
          text: timedOut
            ? `The test call to ${card.name} took too long. Try again in a moment.`
            : "Could not reach OpenVault. Check that it is running on this machine, then try again.",
        });
      } finally {
        setBusy(false);
      }
    },
    [card.id, card.name, onAdded, onNeedsAdmin],
  );

  function onSubmit(ev: FormEvent) {
    ev.preventDefault();
    const pasted = secret.trim();
    if (!pasted) {
      setResult({ tone: "warn", text: "Paste a key first." });
      return;
    }
    // Clear the field before the request: the key never sits in the DOM while we wait.
    setSecret("");
    void submit(pasted);
  }

  return (
    <article
      data-provider={card.id}
      className="flex flex-col rounded-xl border border-border bg-card p-5"
    >
      <div className="flex items-start justify-between gap-3">
        <div className="flex min-w-0 items-center gap-3">
          {iconOk ? (
            <img
              src={`${BROWSER_API_PREFIX}${card.icon}`}
              alt=""
              width={32}
              height={32}
              className="size-8 shrink-0 rounded-lg"
              onError={() => setIconOk(false)}
            />
          ) : (
            <span className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-muted text-xs font-semibold text-muted-foreground">
              {card.name.slice(0, 1)}
            </span>
          )}
          <div className="min-w-0">
            <h3 className="truncate text-sm font-semibold text-foreground">{card.name}</h3>
            <div className="mt-0.5">
              {added === null ? (
                <StatusBadge>Checking...</StatusBadge>
              ) : added === true ? (
                <StatusBadge tone="ok">In vault</StatusBadge>
              ) : added === false ? (
                <StatusBadge>Not added</StatusBadge>
              ) : (
                <StatusBadge>{tier}</StatusBadge>
              )}
            </div>
          </div>
        </div>
        <Button asChild variant="outline" size="sm" className="shrink-0">
          <a href={card.register_url} target="_blank" rel="noopener noreferrer">
            Get key
            <ExternalLink />
          </a>
        </Button>
      </div>
      <form className="mt-4 flex flex-col gap-2 sm:flex-row sm:items-center" onSubmit={onSubmit}>
        <Label htmlFor={inputId} className="sr-only">
          {card.name} API key
        </Label>
        <Input
          id={inputId}
          type="password"
          name="secret"
          autoComplete="off"
          spellCheck={false}
          placeholder="Paste API key"
          className="h-9 min-w-0 flex-1 rounded-lg"
          value={secret}
          disabled={busy}
          onChange={(ev) => setSecret(ev.target.value)}
        />
        <Button
          type="submit"
          className="h-9 shrink-0 rounded-lg"
          disabled={busy || sealed || !secret.trim()}
        >
          {busy ? "Testing..." : "Test and add"}
        </Button>
      </form>
      {result ? (
        <Notice tone={result.tone} className="mt-2">
          {result.text}
        </Notice>
      ) : null}
    </article>
  );
}

function CardsSkeleton() {
  return (
    <div className="grid grid-cols-1 gap-4 sm:grid-cols-2" aria-busy="true">
      {Array.from({ length: 4 }, (_, i) => (
        <div key={i} className="rounded-xl border border-border bg-card p-5">
          <div className="flex items-center gap-3">
            <div className="size-8 animate-pulse rounded-lg bg-muted" />
            <div className="h-4 w-28 animate-pulse rounded bg-muted" />
          </div>
          <div className="mt-4 h-9 animate-pulse rounded-lg bg-muted" />
        </div>
      ))}
    </div>
  );
}

export default function ProvidersPage() {
  const [sections, setSections] = useState<Section[] | null>(null);
  const [err, setErr] = useState("");
  const [loadingCards, setLoadingCards] = useState(true);
  const [adminSet, setAdminSet] = useState(false);
  const [adminRejected, setAdminRejected] = useState(false);
  /** An add was refused for lack of a token; until then "not set" is not a warning. */
  const [adminNeeded, setAdminNeeded] = useState(false);
  const [adminDraft, setAdminDraft] = useState("");
  const [adminMsg, setAdminMsg] = useState("");
  /** null while loading; "unknown" when the list could not be read (sealed or no access). */
  const [keys, setKeys] = useState<VaultKey[] | null | "unknown">(null);
  const [sealed, setSealed] = useState(false);
  const sealedRef = useRef<boolean | null>(null);
  const adminRef = useRef<HTMLInputElement>(null);
  const retryRef = useRef<Array<() => void>>([]);

  const loadCards = useCallback(async (signal?: AbortSignal) => {
    setLoadingCards(true);
    setErr("");
    try {
      const data = await apiFetch<CardsPayload>("/api/providers/cards", { signal });
      setSections(data.sections ?? []);
    } catch (e: unknown) {
      if (signal?.aborted) return;
      setErr(
        isApiError(e) && e.kind === "http"
          ? `OpenVault answered HTTP ${e.status}. Press Try again; if it repeats, restart OpenVault.`
          : "Could not reach OpenVault. Check that it is running on this machine, then press Try again.",
      );
    } finally {
      if (!signal?.aborted) setLoadingCards(false);
    }
  }, []);

  const loadKeys = useCallback(async () => {
    try {
      setKeys((await listKeys()) as VaultKey[]);
    } catch {
      setKeys("unknown");
    }
  }, []);

  useEffect(() => {
    setAdminSet(Boolean(readAdminSession().trim()));
    const ac = new AbortController();
    void loadCards(ac.signal);
    void loadKeys();
    return () => ac.abort();
  }, [loadCards, loadKeys]);

  const requestAdmin = useCallback((retry: () => void, rejected: boolean) => {
    retryRef.current.push(retry);
    setAdminSet(Boolean(readAdminSession().trim()));
    setAdminRejected(rejected);
    setAdminNeeded(true);
    setAdminMsg("");
    adminRef.current?.focus();
  }, []);

  function saveAdmin(ev: FormEvent) {
    ev.preventDefault();
    const token = adminDraft.trim();
    if (!token) return;
    writeAdminSession(token);
    setAdminDraft("");
    setAdminSet(true);
    setAdminRejected(false);
    setAdminNeeded(false);
    const pending = retryRef.current;
    retryRef.current = [];
    setAdminMsg(pending.length ? "Saved. Retrying the key you pasted..." : "Saved for this tab.");
    for (const retry of pending) retry();
    void loadKeys();
  }

  function clearAdmin() {
    clearAdminSession();
    retryRef.current = [];
    setAdminSet(false);
    setAdminRejected(false);
    setAdminDraft("");
    setAdminMsg("Cleared. This tab no longer has admin access.");
  }

  const onAdded = useCallback(() => {
    void loadKeys();
  }, [loadKeys]);

  const keyList: VaultKey[] = Array.isArray(keys) ? keys : [];
  const keysKnown = keys !== null && keys !== "unknown";
  const installed = new Set<string>();
  for (const key of keyList) {
    if (key.enabled && key.lifecycle !== "revoked") installed.add(key.provider);
  }
  const cardCount = (sections ?? []).reduce((sum, s) => sum + s.cards.length, 0);

  return (
    <PageContainer>
      <PageHeader
        title="Providers"
        description="Paste a key once. OpenVault tests it with one real call, then stores it."
      />

      <div className="max-w-4xl">
        <VaultSealBar
          onStatus={(st) => {
            setSealed(st.sealed);
            // Lock also clears the tab's admin session.
            const hasAdmin = Boolean(readAdminSession().trim());
            setAdminSet(hasAdmin);
            if (!hasAdmin) setAdminRejected(false);
            const prev = sealedRef.current;
            sealedRef.current = st.sealed;
            if (prev !== null && prev !== st.sealed) void loadKeys();
          }}
          onNeedsAdmin={() => adminRef.current?.focus()}
        />

        <StatusBar
          testId="providers-admin-access"
          className={adminMsg ? "mb-2" : "mb-6"}
          tone={adminSet && !adminRejected ? "ok" : adminRejected || adminNeeded ? "warn" : "neutral"}
          icon={adminSet && !adminRejected ? <ShieldCheck /> : <ShieldAlert />}
          title={
            adminSet && adminRejected
              ? "Admin access: token not accepted"
              : adminSet
                ? "Admin access: set for this tab"
                : "Admin access: not set"
          }
          detail={
            adminSet && adminRejected
              ? "OpenVault refused the saved token. Paste the current admin token and press Save; the key you pasted is tested again."
              : adminSet
                ? "Adding keys works in this tab. Clear it when you are done."
                : "Adding a key needs the admin token from your OpenVault home folder. It stays in this tab only."
          }
          actions={
            <form
              onSubmit={saveAdmin}
              className="flex w-full flex-col gap-2 sm:w-auto sm:flex-row sm:items-center"
            >
              <Label htmlFor="admin-token" className="sr-only">
                Admin token
              </Label>
              <Input
                id="admin-token"
                ref={adminRef}
                type="password"
                name="admin"
                autoComplete="off"
                spellCheck={false}
                placeholder={adminSet ? "Replace admin token" : "Admin token"}
                className="h-8 w-full rounded-lg text-xs sm:w-48"
                value={adminDraft}
                onChange={(ev) => setAdminDraft(ev.target.value)}
              />
              <div className="flex items-center gap-2">
                <Button
                  variant="outline"
                  size="sm"
                  className="flex-1 sm:flex-none"
                  disabled={!adminSet}
                  onClick={clearAdmin}
                >
                  Clear
                </Button>
                <Button
                  type="submit"
                  size="sm"
                  className="flex-1 sm:flex-none"
                  disabled={!adminDraft.trim()}
                >
                  Save
                </Button>
              </div>
            </form>
          }
        />
        {adminMsg ? (
          <Notice tone="neutral" className="mb-6 px-1">
            {adminMsg}
          </Notice>
        ) : null}

        {err ? (
          <StatusBar
            tone="error"
            icon={<KeyRound />}
            className="mb-6"
            title="Could not load provider cards"
            detail={err}
            actions={
              <Button size="sm" variant="outline" disabled={loadingCards} onClick={() => void loadCards()}>
                {loadingCards ? "Loading..." : "Try again"}
              </Button>
            }
          />
        ) : null}

        {sealed && sections?.length ? (
          <Notice tone="warn" className="mb-4">
            The vault is locked. Unlock it at the top of the page to add keys.
          </Notice>
        ) : null}

        {loadingCards && sections === null ? (
          <CardsSkeleton />
        ) : sections !== null && cardCount === 0 ? (
          <EmptyState
            icon={<KeyRound />}
            title="No provider cards"
            description="This OpenVault build lists no providers. Keys can still be added on the Keys page."
          />
        ) : (
          <div className="space-y-8">
            {(sections ?? []).map((section) =>
              section.cards.length ? (
                <section key={section.id} data-section={section.id}>
                  <div className="mb-3 flex items-baseline justify-between gap-3">
                    <div className="min-w-0">
                      <h2 className="text-base font-semibold tracking-tight text-foreground">
                        {section.title}
                      </h2>
                      {SECTION_HINT[section.id] || section.note ? (
                        <p className="mt-0.5 text-xs text-muted-foreground">
                          {SECTION_HINT[section.id] || section.note}
                        </p>
                      ) : null}
                    </div>
                    {keysKnown ? (
                      <span className="shrink-0 text-xs tabular-nums text-muted-foreground">
                        {section.cards.filter((c) => installed.has(c.id)).length} of{" "}
                        {section.cards.length} in vault
                      </span>
                    ) : null}
                  </div>
                  <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                    {section.cards.map((card) => (
                      <CardForm
                        key={card.id}
                        card={card}
                        tier={section.title}
                        added={keys === null ? null : keysKnown ? installed.has(card.id) : undefined}
                        sealed={sealed}
                        onNeedsAdmin={requestAdmin}
                        onAdded={onAdded}
                      />
                    ))}
                  </div>
                </section>
              ) : null,
            )}
          </div>
        )}
      </div>
    </PageContainer>
  );
}
