"use client";

import Link from "next/link";
import { useEffect, useId, useState, type FormEvent, type ReactNode } from "react";
import { ExternalLink } from "lucide-react";
import {
  clearAdminSession,
  readAdminSession,
  writeAdminSession,
} from "@/lib/api/adminSession";
import { apiGet, BROWSER_API_PREFIX } from "@/lib/api/client";
import { Button, buttonVariants } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { PageContainer } from "@/components/ui/PageContainer";
import { PageHeader } from "@/components/ui/PageHeader";
import { WarningCallout } from "@/components/ui/WarningCallout";
import { consoleSessionHeaders } from "@/lib/api/consoleSession";
import { cn } from "@/lib/utils";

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
};

const TONE: Record<Tone, { box: string; dot: string }> = {
  success: { box: "border-success-border bg-success-bg text-success", dot: "bg-success" },
  danger: { box: "border-danger-border bg-danger-bg text-danger", dot: "bg-danger" },
  warning: { box: "border-warning-border bg-warning-bg text-warning", dot: "bg-warning" },
  neutral: { box: "border-border bg-muted/40 text-muted-foreground", dot: "bg-muted-foreground/60" },
};

/** Section ids come from the backend; the headings shown here are ours. */
const SECTION_COPY: Record<string, { title: string; lead: string }> = {
  free: {
    title: "Free to start",
    lead: "These providers have a free tier or give you free credits when you sign up.",
  },
  premium: {
    title: "Paid",
    lead: "These need a paid account with the provider.",
  },
};

const SAVE_ON_KEYS = { href: "/keys#byok", label: "Save it on the Keys page" };
const SIGN_IN_ON_SETTINGS = { href: "/settings", label: "Sign in on Settings" };
const SEE_ON_KEYS = { href: "/keys", label: "See it on Keys" };
const OPENVAULT_DOWN =
  "Could not reach OpenVault on this computer. Check that it is running, then try again.";
const TOO_SLOW = "Took too long, try again.";
/** Just above the 30 s upstream limit in app/api/provider-cards/route.ts. */
const ADD_TIMEOUT_MS = 35_000;

function scrub(text: string, hidden: readonly string[]): string {
  let out = text;
  for (const item of hidden) {
    if (item && out.includes(item)) out = out.split(item).join("");
  }
  return out;
}

function StatusBadge({ tone, children }: { tone: Tone; children: ReactNode }) {
  return (
    <span
      className={cn(
        "inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-xs font-medium",
        TONE[tone].box,
      )}
    >
      <span aria-hidden className={cn("size-1.5 shrink-0 rounded-full", TONE[tone].dot)} />
      {children}
    </span>
  );
}

/** Turn the add reply into one plain sentence and, where it helps, a next step. */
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

  if (status === 401 || status === 403) {
    if (!hadToken) {
      return {
        tone: "warning",
        badge: "Sign in first",
        text: "To use Test and add here, sign this browser in once on the Settings page, or paste the admin token at the top of this page.",
        link: SIGN_IN_ON_SETTINGS,
      };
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
    };
  }
  if (outcome === "added") {
    return {
      tone: "success",
      badge: "Saved",
      text: `Your ${label} key${keyRef} is saved and ready to use.`,
      link: SEE_ON_KEYS,
    };
  }
  if (outcome === "duplicate") {
    return {
      tone: "warning",
      badge: "Already saved",
      text: `This key is already saved as ${label}${keyRef}. Nothing was added.`,
      link: SEE_ON_KEYS,
    };
  }
  if (outcome === "no key entered") {
    return { tone: "danger", badge: "Not saved", text: "Paste a key first." };
  }
  if (outcome === "vault is sealed") {
    return {
      tone: "warning",
      badge: "Vault locked",
      text: "The vault is locked. Unlock it on the Vault page, then try again.",
      link: { href: "/vault", label: "Open Vault" },
    };
  }
  if (outcome === "no catalog chat model to test" || outcome === "no catalog base url to test") {
    return {
      tone: "warning",
      badge: "Not saved",
      text: `OpenVault cannot test ${label} keys yet. Save this key on the Keys page instead.`,
      link: SAVE_ON_KEYS,
    };
  }
  if (outcome.startsWith("unknown catalog id")) {
    return {
      tone: "danger",
      badge: "Not saved",
      text: "OpenVault does not know this provider. Reload the page, then try again.",
    };
  }
  if (outcome.startsWith("test call failed")) {
    const code = Number(/HTTP (\d{3})/.exec(outcome)?.[1] ?? 0);
    let text = `${label} could not check this key. Try again in a moment.`;
    if (code === 401 || code === 403) {
      text = `${label} did not accept this key. Check that you copied all of it, then try again.`;
    } else if (code === 429) {
      text = `${label} is limiting requests right now. Wait a minute, then try again.`;
    } else if (code > 0) {
      text = `${label} returned an error (code ${code}) while checking the key. Try again in a moment.`;
    } else if (outcome.includes("timeout")) {
      text = `${label} took too long to answer. Try again in a moment.`;
    } else if (outcome.includes("unreachable")) {
      text = `Could not reach ${label} to check the key. Check your internet connection, then try again.`;
    }
    return { tone: "danger", badge: "Not saved", text };
  }
  if (status >= 200 && status < 300) {
    return { tone: "neutral", badge: "Done", text: outcome || "OpenVault answered without details." };
  }
  return {
    tone: "danger",
    badge: "Not saved",
    text: outcome || "Something went wrong. Try again in a moment.",
  };
}

function ProviderCardForm({ card, admin }: { card: ProviderCard; admin: string }) {
  const inputId = useId();
  const [secret, setSecret] = useState("");
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<Result | null>(null);

  async function onSubmit(ev: FormEvent) {
    ev.preventDefault();
    const pasted = secret.trim();
    if (!pasted || busy) return;
    const presented = admin.trim();
    setSecret("");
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
      setResult(describeResult(res.status, data, card.name, Boolean(presented)));
    } catch {
      // A timed-out check may still finish on the server, so do not say "Not saved".
      setResult(
        ac.signal.aborted
          ? { tone: "warning", badge: "No answer", text: TOO_SLOW }
          : { tone: "danger", badge: "Not saved", text: OPENVAULT_DOWN },
      );
    } finally {
      clearTimeout(timer);
      setBusy(false);
    }
  }

  return (
    <Card data-provider={card.id} className="flex flex-col p-5">
      <div className="flex flex-wrap items-center gap-3">
        <img
          src={`${BROWSER_API_PREFIX}${card.icon}`}
          alt=""
          width={36}
          height={36}
          className="size-9 shrink-0 rounded-lg"
        />
        <h3 className="min-w-0 flex-1 text-sm font-semibold text-foreground">{card.name}</h3>
        <a
          className={buttonVariants({ variant: "outline", size: "sm" })}
          href={card.register_url}
          target="_blank"
          rel="noopener noreferrer"
          aria-label={`Get key from ${card.name} (opens in a new tab)`}
        >
          Get key
          <ExternalLink aria-hidden />
        </a>
      </div>
      <form className="mt-4 space-y-2" onSubmit={(ev) => void onSubmit(ev)}>
        <Label htmlFor={inputId} className="text-xs text-muted-foreground">
          Paste your {card.name} key
        </Label>
        <Input
          id={inputId}
          type="password"
          name="secret"
          autoComplete="off"
          spellCheck={false}
          value={secret}
          onChange={(ev) => setSecret(ev.target.value)}
          disabled={busy}
        />
        <Button type="submit" className="w-full" disabled={busy || !secret.trim()}>
          {busy ? "Testing..." : "Test and add"}
        </Button>
      </form>
      <div aria-live="polite" className="mt-3 min-h-[1.25rem]">
        {result ? (
          <div className="space-y-1.5">
            <StatusBadge tone={result.tone}>{result.badge}</StatusBadge>
            <p className="text-xs text-muted-foreground">{result.text}</p>
            {result.link ? (
              <Link
                href={result.link.href}
                className="inline-block text-xs font-medium text-primary underline underline-offset-4"
              >
                {result.link.label}
              </Link>
            ) : null}
          </div>
        ) : null}
      </div>
    </Card>
  );
}

export default function ProvidersPage() {
  const [sections, setSections] = useState<Section[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadFailed, setLoadFailed] = useState(false);
  const [reloadKey, setReloadKey] = useState(0);
  const [sealed, setSealed] = useState(false);
  const [admin, setAdmin] = useState("");

  useEffect(() => {
    // sessionStorage key openvault.admin, shared with the vault gate.
    setAdmin(readAdminSession());
  }, []);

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

  useEffect(() => {
    const ac = new AbortController();
    apiGet<{ sealed?: boolean }>("/api/vault/status", { signal: ac.signal })
      .then((st) => setSealed(Boolean(st.sealed)))
      .catch(() => undefined);
    return () => ac.abort();
  }, [reloadKey]);

  function onAdmin(value: string) {
    setAdmin(value);
    writeAdminSession(value);
  }

  function onClearAdmin() {
    setAdmin("");
    clearAdminSession();
  }

  const cardCount = sections.reduce((n, s) => n + s.cards.length, 0);

  return (
    <PageContainer>
      <PageHeader
        title="Providers"
        description="Get a key from a provider's site and paste it here. OpenVault checks that the key works before it saves it."
      />

      {sealed ? (
        <WarningCallout
          className="mb-6"
          title="The vault is locked"
          description="Unlock it to save keys."
          actions={
            <Button asChild size="sm" variant="outline">
              <Link href="/vault">Open Vault</Link>
            </Button>
          }
        />
      ) : null}

      <Card className="mb-8 max-w-2xl p-5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <Label htmlFor="admin-token">Admin token (optional)</Label>
          {admin ? <StatusBadge tone="success">Entered for this tab</StatusBadge> : null}
        </div>
        <p className="mt-2 text-sm text-muted-foreground">
          Only needed when this browser is not signed in, for example from another computer. On
          this computer, sign in once on the Settings page instead.
        </p>
        <div className="mt-3 flex gap-2">
          <Input
            id="admin-token"
            type="password"
            name="admin"
            autoComplete="off"
            spellCheck={false}
            placeholder="Paste the admin token"
            value={admin}
            onChange={(ev) => onAdmin(ev.target.value)}
          />
          {admin ? (
            <Button variant="ghost" className="h-11" onClick={onClearAdmin}>
              Clear
            </Button>
          ) : null}
        </div>
        <p className="mt-2 text-xs text-muted-foreground">
          Find it in the admin token file in your OpenVault folder. It stays in this browser tab
          only.{" "}
          {admin ? null : (
            <>
              <Link href="/settings" className="font-medium text-primary underline underline-offset-4">
                Sign in this browser on Settings
              </Link>{" "}
              to skip this.
            </>
          )}
        </p>
      </Card>

      {loading && cardCount === 0 ? (
        <p className="text-sm text-muted-foreground">Loading providers...</p>
      ) : null}

      {loadFailed ? (
        <WarningCallout
          tone="danger"
          className="mb-6"
          title="Could not load the provider list"
          description="Check that OpenVault is running on this computer, then try again."
          actions={
            <Button size="sm" variant="outline" onClick={() => setReloadKey((k) => k + 1)}>
              Try again
            </Button>
          }
        />
      ) : null}

      {!loading && !loadFailed && cardCount === 0 ? (
        <p className="text-sm text-muted-foreground">
          No providers are listed right now. You can still{" "}
          <Link href="/keys#byok" className="font-medium text-primary underline underline-offset-4">
            save a key on the Keys page
          </Link>
          .
        </p>
      ) : null}

      {sections.map((section) => {
        if (section.cards.length === 0) return null;
        const copy = SECTION_COPY[section.id];
        return (
          <section key={section.id} data-section={section.id} className="mt-8 first:mt-0">
            <h2 className="text-lg font-semibold tracking-tight text-foreground">
              {copy?.title ?? section.title}
            </h2>
            {copy?.lead ? <p className="mt-1 text-sm text-muted-foreground">{copy.lead}</p> : null}
            <div className="mt-4 grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
              {section.cards.map((card) => (
                <ProviderCardForm key={card.id} card={card} admin={admin} />
              ))}
            </div>
          </section>
        );
      })}
    </PageContainer>
  );
}
