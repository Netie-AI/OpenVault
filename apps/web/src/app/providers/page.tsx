"use client";

import Link from "next/link";
import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { ExternalLink } from "lucide-react";
import {
  clearAdminSession,
  readAdminSession,
  writeAdminSession,
} from "@/lib/api/adminSession";
import { apiGet, BROWSER_API_PREFIX } from "@/lib/api/client";
import { consoleSessionHeaders } from "@/lib/api/consoleSession";
import { useConsoleSession, type ConsoleSessionStatus } from "@/lib/api/useConsoleSession";
import { adminRequiredMessage } from "@/keys/errors";
import { AdminRequiredNotice } from "@/components/shared/AdminRequiredNotice";
import { TechnicalDetails } from "@/components/shared/TechnicalDetails";
import { Button, buttonVariants } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { PageContainer } from "@/components/ui/PageContainer";
import { PageHeader } from "@/components/ui/PageHeader";
import { StatusBadge } from "@/components/ui/StatusBadge";
import { WarningCallout } from "@/components/ui/WarningCallout";

type ProviderCard = {
  id: string;
  name: string;
  register_url: string;
  icon: string;
};

type Section = {
  id: string;
  title: string;
  note: string;
  cards: ProviderCard[];
};

type CardsPayload = {
  sections: Section[];
};

type AddBody = {
  label?: string;
  masked_id?: string;
  outcome?: string;
};

type Tone = "success" | "danger" | "warning" | "neutral";

type Result = {
  tone: Tone;
  badge: string;
  text: string;
  link?: { href: string; label: string };
  /** The key is stored now, so the field can be emptied. */
  saved?: boolean;
  /** Server reply, shown only under "Technical details". */
  detail?: string;
};

/** Section ids come from the backend; the headings shown here are ours. */
const SECTION_COPY: Record<string, { title: string }> = {
  free: { title: "Free to start" },
  premium: { title: "Paid" },
};

const SAVE_ON_KEYS = { href: "/keys#byok", label: "Save on Keys" };
const SEE_ON_KEYS = { href: "/keys", label: "View keys" };
const OPEN_VAULT = { href: "/vault", label: "Open vault" };
const OPENVAULT_DOWN = "Could not reach OpenVault. Check it is running, then try again.";
const TOO_SLOW = "No answer yet. It may still save, so check Keys before retrying.";
/** Just above the 30 s limit in app/api/provider-cards/route.ts. */
const ADD_TIMEOUT_MS = 35_000;

/** Statuses where the console adds no sign-in for us, so a pasted token is the only way in. */
const NOT_SIGNED_IN: ReadonlySet<ConsoleSessionStatus> = new Set([
  "signed-out",
  "other-local",
  "remote",
]);

function scrub(text: string, hidden: readonly string[]): string {
  let out = text;
  for (const item of hidden) {
    if (item && out.includes(item)) out = out.split(item).join("");
  }
  return out;
}

/** Turn the add reply into a badge, one plain sentence and, where it helps, a next step. */
function describeResult(
  status: number,
  data: AddBody | null,
  name: string,
  hadToken: boolean,
): Result {
  const outcome = (data?.outcome ?? "").trim();
  const label = (data?.label ?? "").trim() || name;
  const masked = (data?.masked_id ?? "").trim();
  const keyRef = masked ? ` (${masked})` : "";
  const detail = outcome || undefined;

  if (status === 401 || status === 403) {
    if (!hadToken) {
      return { tone: "warning", badge: "Sign in first", text: adminRequiredMessage(), detail };
    }
    return {
      tone: "danger",
      badge: "Not saved",
      // The route's machine word for a rejected token; show the sentence instead.
      text:
        outcome && outcome !== "unauthorized"
          ? outcome
          : "The admin token was not accepted. Copy it again, then retry.",
      link: SAVE_ON_KEYS,
      detail,
    };
  }
  if (outcome === "added") {
    return {
      tone: "success",
      badge: "Saved",
      text: `${label} key${keyRef} works and is saved.`,
      link: SEE_ON_KEYS,
      saved: true,
    };
  }
  if (outcome === "duplicate") {
    return {
      tone: "neutral",
      badge: "Already saved",
      text: `This key is already saved${keyRef}.`,
      link: SEE_ON_KEYS,
      saved: true,
    };
  }
  if (outcome === "no key entered") {
    return { tone: "danger", badge: "Not saved", text: "Paste a key first." };
  }
  if (outcome === "vault is sealed") {
    return {
      tone: "warning",
      badge: "Locked",
      text: "The vault is locked. Unlock it, then try again.",
      link: OPEN_VAULT,
    };
  }
  if (outcome === "no catalog chat model to test" || outcome === "no catalog base url to test") {
    return {
      tone: "warning",
      badge: "Not saved",
      text: `${label} keys cannot be tested here yet. Save it on Keys instead.`,
      link: SAVE_ON_KEYS,
      detail,
    };
  }
  if (outcome.startsWith("unknown catalog id")) {
    return {
      tone: "danger",
      badge: "Not saved",
      text: "This service is not recognised. Reload the page, then try again.",
      detail,
    };
  }
  if (outcome.startsWith("test call failed")) {
    const code = Number(/HTTP (\d{3})/.exec(outcome)?.[1] ?? 0);
    let text = `${label} could not check this key. Try again in a moment.`;
    if (code === 401 || code === 403) {
      text = `${label} rejected this key. Check you copied all of it, then retry.`;
    } else if (code === 429) {
      text = `${label} is busy right now. Wait a minute, then retry.`;
    } else if (outcome.includes("timeout")) {
      text = `${label} took too long to answer. Try again in a moment.`;
    } else if (outcome.includes("unreachable")) {
      text = `Could not reach ${label}. Check your internet, then retry.`;
    }
    return { tone: "danger", badge: "Not saved", text, detail };
  }
  if (status >= 200 && status < 300) {
    return {
      tone: "neutral",
      badge: "Done",
      text: "Check Keys to see if it saved.",
      link: SEE_ON_KEYS,
      detail,
    };
  }
  return {
    tone: "danger",
    badge: "Not saved",
    text: "Something went wrong. Try again in a moment.",
    detail,
  };
}

function ProviderRow({
  card,
  admin,
  blockedReason,
  open,
  onToggle,
  onSaved,
  onSignInNeeded,
  onSealed,
}: {
  card: ProviderCard;
  admin: string;
  /** Why the test cannot run right now, or "" when it can. */
  blockedReason: string;
  /** Only one row shows its key field at a time. */
  open: boolean;
  onToggle: () => void;
  onSaved: () => void;
  onSignInNeeded: () => void;
  onSealed: () => void;
}) {
  const inputId = useId();
  const reasonId = useId();
  const panelId = useId();
  const inputRef = useRef<HTMLInputElement>(null);
  const [secret, setSecret] = useState("");
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<Result | null>(null);
  // Blocks a second submit fired before the busy state re-renders.
  const inFlight = useRef(false);

  useEffect(() => {
    if (open) inputRef.current?.focus();
  }, [open]);

  async function onSubmit(ev: FormEvent) {
    ev.preventDefault();
    const pasted = secret.trim();
    if (!pasted || inFlight.current || blockedReason) return;
    const presented = admin.trim();
    inFlight.current = true;
    setBusy(true);
    setResult(null);
    const headers: Record<string, string> = {
      "content-type": "application/json",
      accept: "application/json",
    };
    // An empty token is not sent; the route then explains what is missing.
    if (presented) headers["X-OpenVault-Admin"] = presented;
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), ADD_TIMEOUT_MS);
    try {
      const res = await fetch("/api/provider-cards", {
        method: "POST",
        headers: { ...consoleSessionHeaders("/api/provider-cards"), ...headers },
        body: JSON.stringify({ provider: card.id, secret: pasted }),
        signal: ac.signal,
      });
      const raw = (await res.json().catch(() => null)) as AddBody | null;
      const hidden = [pasted, presented];
      const data: AddBody = {
        label: scrub(String(raw?.label ?? ""), hidden),
        masked_id: scrub(String(raw?.masked_id ?? ""), hidden),
        outcome: scrub(String(raw?.outcome ?? ""), hidden),
      };
      const next = describeResult(res.status, data, card.name, Boolean(presented));
      setResult(next);
      if (next.saved) {
        setSecret("");
        onSaved();
      }
      if ((res.status === 401 || res.status === 403) && !presented) onSignInNeeded();
      if (data.outcome === "vault is sealed") onSealed();
    } catch {
      // A timed-out check may still finish on the server, so do not say "Not saved".
      setResult(
        ac.signal.aborted
          ? { tone: "warning", badge: "No answer", text: TOO_SLOW, link: SEE_ON_KEYS }
          : { tone: "danger", badge: "Not saved", text: OPENVAULT_DOWN },
      );
    } finally {
      clearTimeout(timer);
      inFlight.current = false;
      setBusy(false);
    }
  }

  const disabled = busy || !secret.trim() || Boolean(blockedReason);
  // The page already says why at the top; repeat it here only once a key is pasted.
  const showReason = Boolean(blockedReason) && secret.trim() !== "";

  return (
    <li data-provider={card.id} className="px-3 py-2.5 sm:px-4">
      <div className="flex items-center gap-3">
        <img
          src={`${BROWSER_API_PREFIX}${card.icon}`}
          alt=""
          width={32}
          height={32}
          className="size-8 shrink-0 rounded-lg"
        />
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-1">
          <h3 className="min-w-0 break-words text-sm font-semibold text-foreground">{card.name}</h3>
          {result ? <StatusBadge tone={result.tone}>{result.badge}</StatusBadge> : null}
        </div>
        <a
          className={buttonVariants({ variant: "ghost", size: "sm" })}
          href={card.register_url}
          target="_blank"
          rel="noopener noreferrer"
          aria-label={`Get key from ${card.name} (opens in a new tab)`}
        >
          <span className="max-sm:sr-only">Get key</span>
          <ExternalLink aria-hidden />
        </a>
        <Button
          variant="outline"
          size="sm"
          aria-expanded={open}
          aria-controls={panelId}
          aria-label={
            busy ? undefined : open ? `Close ${card.name} key field` : `Add key for ${card.name}`
          }
          onClick={onToggle}
        >
          {busy ? "Testing..." : open ? "Close" : "Add key"}
        </Button>
      </div>
      <div aria-live="polite">
        {result ? (
          <p className="mt-1 pl-11 text-xs text-muted-foreground">
            {result.text}{" "}
            {result.link ? (
              <Link
                href={result.link.href}
                className="whitespace-nowrap font-medium text-primary underline underline-offset-4"
              >
                {result.link.label}
              </Link>
            ) : null}
          </p>
        ) : null}
      </div>
      <div id={panelId} hidden={!open} className="mt-2 space-y-2 sm:pl-11">
        <form className="flex flex-col gap-2 sm:flex-row" onSubmit={(ev) => void onSubmit(ev)}>
          <Label htmlFor={inputId} className="sr-only">
            {card.name} key
          </Label>
          <Input
            ref={inputRef}
            id={inputId}
            type="password"
            name="secret"
            autoComplete="off"
            spellCheck={false}
            placeholder="Paste key"
            value={secret}
            onChange={(ev) => setSecret(ev.target.value)}
            disabled={busy}
            aria-describedby={showReason ? reasonId : undefined}
          />
          <Button
            type="submit"
            variant={blockedReason ? "outline" : "default"}
            className="shrink-0"
            disabled={disabled}
          >
            {busy ? "Testing..." : "Test and add"}
          </Button>
        </form>
        {showReason ? (
          <p id={reasonId} className="text-xs text-muted-foreground">
            {blockedReason}
          </p>
        ) : null}
        <TechnicalDetails rows={[["Reply", result?.detail]]} />
      </div>
    </li>
  );
}

export default function ProvidersPage() {
  const [sections, setSections] = useState<Section[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadFailed, setLoadFailed] = useState(false);
  const [reloadKey, setReloadKey] = useState(0);
  const [sealed, setSealed] = useState(false);
  const [admin, setAdmin] = useState("");
  const [tokenOpen, setTokenOpen] = useState(false);
  const [openId, setOpenId] = useState<string | null>(null);
  const session = useConsoleSession();

  useEffect(() => {
    // sessionStorage key openvault.admin, shared with the vault gate.
    const saved = readAdminSession();
    setAdmin(saved);
    if (saved) setTokenOpen(true);
  }, []);

  // From another device the token is the only way in, so show the field.
  useEffect(() => {
    if (session.status === "remote") setTokenOpen(true);
  }, [session.status]);

  useEffect(() => {
    const ac = new AbortController();
    setLoading(true);
    setLoadFailed(false);
    apiGet<CardsPayload>("/api/providers/cards", { signal: ac.signal })
      .then((data) => {
        setSections(data.sections ?? []);
        setLoading(false);
      })
      .catch(() => {
        if (ac.signal.aborted) return;
        setLoadFailed(true);
        setLoading(false);
      });
    return () => ac.abort();
  }, [reloadKey]);

  // Re-checked when the tab regains focus, so unlocking in another tab re-enables the cards.
  useEffect(() => {
    const ac = new AbortController();
    const check = () => {
      apiGet<{ sealed?: boolean }>("/api/vault/status", { signal: ac.signal })
        .then((st) => setSealed(Boolean(st.sealed)))
        .catch(() => undefined);
    };
    check();
    window.addEventListener("focus", check);
    return () => {
      window.removeEventListener("focus", check);
      ac.abort();
    };
  }, [reloadKey]);

  function onAdmin(value: string) {
    setAdmin(value);
    writeAdminSession(value);
  }

  function onClearAdmin() {
    setAdmin("");
    clearAdminSession();
  }

  const hasToken = admin.trim() !== "";
  const needsSignIn = NOT_SIGNED_IN.has(session.status) && !hasToken;
  // Remote devices cannot sign in, so the notice there would only point back to this page.
  const showSignInNotice = needsSignIn && session.status !== "remote";

  let blockedReason = "";
  if (sealed) blockedReason = "Unlock the vault first.";
  else if (needsSignIn) {
    blockedReason =
      session.status === "remote" ? "Paste the admin token above first." : "Sign in above first.";
  }

  const cardCount = sections.reduce((n, s) => n + s.cards.length, 0);

  return (
    <PageContainer>
      <PageHeader
        title="Providers"
        description="Paste a key to test and save it."
      />

      <div className="space-y-4">
        {sealed ? (
          <WarningCallout
            title="Vault locked"
            description="Unlock it to save keys."
            actions={
              <Button asChild size="sm" variant="outline">
                <Link href={OPEN_VAULT.href}>{OPEN_VAULT.label}</Link>
              </Button>
            }
          />
        ) : null}

        {showSignInNotice ? (
          <AdminRequiredNotice
            title="Sign in to add keys"
            message="You only need to do this once on this computer."
            onSignedIn={session.refresh}
          />
        ) : null}

        <details
          open={tokenOpen}
          onToggle={(ev) => setTokenOpen(ev.currentTarget.open)}
          className="group max-w-xl"
        >
          <summary className="flex w-fit cursor-pointer select-none items-center gap-2 rounded text-sm font-medium text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40">
            Admin token
            {hasToken ? <StatusBadge tone="success">Entered</StatusBadge> : null}
          </summary>
          <div className="mt-3 space-y-2">
            <p className="text-xs text-muted-foreground">
              Only if this browser cannot sign in. Copy it from the admin token file in your
              OpenVault folder; it stays in this tab.
            </p>
            <div className="flex gap-2">
              <Label htmlFor="admin-token" className="sr-only">
                Admin token
              </Label>
              <Input
                id="admin-token"
                type="password"
                name="admin"
                autoComplete="off"
                spellCheck={false}
                placeholder="Paste admin token"
                value={admin}
                onChange={(ev) => onAdmin(ev.target.value)}
              />
              {admin ? (
                <Button variant="ghost" className="h-11" onClick={onClearAdmin}>
                  Clear
                </Button>
              ) : null}
            </div>
          </div>
        </details>
      </div>

      <div className="mt-8 empty:mt-0" aria-live="polite">
        {loading && cardCount === 0 ? (
          <p className="text-sm text-muted-foreground">Loading...</p>
        ) : null}

        {loadFailed ? (
          <WarningCallout
            tone="danger"
            title="Could not load services"
            description="Check OpenVault is running, then try again."
            actions={
              <Button size="sm" variant="outline" onClick={() => setReloadKey((k) => k + 1)}>
                Try again
              </Button>
            }
          />
        ) : null}

        {!loading && !loadFailed && cardCount === 0 ? (
          <div className="flex flex-wrap items-center gap-3">
            <p className="text-sm text-muted-foreground">No services listed right now.</p>
            <Button asChild size="sm" variant="outline">
              <Link href={SAVE_ON_KEYS.href}>Save a key</Link>
            </Button>
          </div>
        ) : null}
      </div>

      {sections.map((section) => {
        if (section.cards.length === 0) return null;
        const copy = SECTION_COPY[section.id];
        return (
          <section key={section.id} data-section={section.id} className="mt-8">
            <h2 className="text-base font-semibold tracking-tight text-foreground">
              {copy?.title ?? section.title}
            </h2>
            <ul className="mt-3 divide-y divide-border rounded-xl border border-border">
              {section.cards.map((card) => (
                <ProviderRow
                  key={card.id}
                  card={card}
                  admin={admin}
                  blockedReason={blockedReason}
                  open={openId === card.id}
                  onToggle={() => setOpenId((cur) => (cur === card.id ? null : card.id))}
                  onSaved={() => setOpenId((cur) => (cur === card.id ? null : cur))}
                  onSignInNeeded={session.refresh}
                  onSealed={() => setSealed(true)}
                />
              ))}
            </ul>
          </section>
        );
      })}
    </PageContainer>
  );
}
