"use client";

/**
 * /tool/register: pick a provider, open its sign-up page, then save the key.
 *
 * Remembers which provider the user clicked (registerIntent), opens the catalog
 * register_url in a new tab, then sends them to Keys to save the key.
 */

import { Suspense, useEffect, useMemo, useState, type ReactNode } from "react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { ArrowLeft, ExternalLink } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { PageContainer } from "@/components/ui/PageContainer";
import { PageHeader } from "@/components/ui/PageHeader";
import { WarningCallout } from "@/components/ui/WarningCallout";
import { apiGet, isApiError, isNotFound } from "@/lib/api/client";
import { rememberRegisterIntent } from "@/lib/vault/registerIntent";
import { cn } from "@/lib/utils";

type RegisterRow = {
  provider: string;
  name: string;
  tier?: string;
  register_url: string;
  docs_url: string;
  free_notes: string;
  deep_link: string;
  return_path: string;
  spendable: boolean;
  chat_models?: string[];
};

type CatalogResponse = { providers?: RegisterRow[] };
type OneResponse = RegisterRow & { ok?: boolean };

const RECOMMENDED = "groq";

/** Catalog names carry "(loopback)" or "(local)"; the tier pill already says that. */
function displayName(name: string): string {
  return name.replace(/\s*\((?:loopback|local)\)\s*$/i, "");
}

function tierLabel(tier: string | undefined): string {
  if (tier === "freemium") return "Free tier";
  if (tier === "local") return "Runs on this computer";
  if (tier === "paid") return "Paid";
  return "";
}

function routingLine(row: RegisterRow): string {
  if (row.tier === "local") {
    return row.spendable
      ? "No account needed. FreeRoute can use it to answer requests."
      : "No account needed. FreeRoute cannot use it for answers yet.";
  }
  return row.spendable
    ? "FreeRoute can use this key to answer requests."
    : "You can save this key, but FreeRoute cannot use it for answers yet.";
}

function describeLoadError(e: unknown): string {
  if (isApiError(e) && (e.kind === "network" || e.kind === "timeout" || e.status >= 500)) {
    return "Could not reach OpenVault on this computer. Check that it is running, then try again.";
  }
  return "Could not load the provider list. Try again in a moment.";
}

function Pill({ children, accent = false }: { children: ReactNode; accent?: boolean }) {
  return (
    <span
      className={cn(
        "inline-flex shrink-0 items-center rounded-full border px-2.5 py-0.5 text-xs font-medium",
        accent
          ? "border-primary/30 bg-primary/10 text-primary"
          : "border-border bg-muted/40 text-muted-foreground",
      )}
    >
      {children}
    </span>
  );
}

function RegisterInner() {
  const params = useSearchParams();
  const provider = (params.get("provider") || "").trim();
  const [row, setRow] = useState<RegisterRow | null>(null);
  const [catalog, setCatalog] = useState<RegisterRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState("");
  const [notFound, setNotFound] = useState(false);
  const [opened, setOpened] = useState(false);
  const [reloadKey, setReloadKey] = useState(0);

  useEffect(() => {
    const ac = new AbortController();
    setRow(null);
    setOpened(false);
    setErr("");
    setNotFound(false);
    setLoading(true);

    void (async () => {
      try {
        if (provider) {
          try {
            const data = await apiGet<OneResponse>("/api/tool/register", {
              signal: ac.signal,
              query: { provider },
            });
            if (ac.signal.aborted) return;
            setRow(data);
            rememberRegisterIntent({
              providerId: data.provider,
              providerName: data.name,
              registerUrl: data.register_url,
            });
            return;
          } catch (e) {
            if (ac.signal.aborted) return;
            if (!isNotFound(e)) throw e;
            setNotFound(true);
          }
        }
        const list = await apiGet<CatalogResponse>("/api/tool/register", { signal: ac.signal });
        if (ac.signal.aborted) return;
        setCatalog(list.providers ?? []);
      } catch (e) {
        if (ac.signal.aborted) return;
        setErr(describeLoadError(e));
      } finally {
        if (!ac.signal.aborted) setLoading(false);
      }
    })();

    return () => ac.abort();
  }, [provider, reloadKey]);

  const installHref = useMemo(
    () => (row ? `/keys?provider=${encodeURIComponent(row.provider)}#free` : "/keys#free"),
    [row],
  );

  function openSignup() {
    if (!row?.register_url) return;
    rememberRegisterIntent({
      providerId: row.provider,
      providerName: row.name,
      registerUrl: row.register_url,
    });
    window.open(row.register_url, "_blank", "noopener,noreferrer");
    setOpened(true);
  }

  const showList = !provider || notFound;
  const isLocal = row?.tier === "local";

  return (
    <PageContainer>
      <PageHeader
        title="Get a free key"
        description="Pick a provider and create a free account on their site. Copy your key there, then come back and save it in OpenVault. Start with Groq."
      />

      {loading ? <p className="mb-4 text-sm text-muted-foreground">Loading providers...</p> : null}

      {err ? (
        <WarningCallout
          tone="danger"
          className="mb-6"
          title="Something went wrong"
          description={err}
          actions={
            <Button size="sm" variant="outline" onClick={() => setReloadKey((k) => k + 1)}>
              Try again
            </Button>
          }
        />
      ) : null}

      {notFound && !loading ? (
        <WarningCallout
          className="mb-6"
          title="We could not find that provider"
          description="Pick one from the list below."
        />
      ) : null}

      {showList && !loading && !err && catalog.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          No providers are listed right now. You can still{" "}
          <Link href="/keys#byok" className="font-medium text-primary underline underline-offset-4">
            save a key you already have
          </Link>
          .
        </p>
      ) : null}

      {showList && catalog.length > 0 ? (
        <ul className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
          {catalog.map((p) => {
            const recommended = p.provider === RECOMMENDED;
            const tier = tierLabel(p.tier);
            return (
              <li key={p.provider}>
                <Card className="flex h-full flex-col p-5">
                  <div className="flex flex-wrap items-center gap-2">
                    <p className="min-w-0 flex-1 text-sm font-semibold text-foreground">
                      {displayName(p.name)}
                    </p>
                    {recommended ? <Pill accent>Start here</Pill> : null}
                    {tier ? <Pill>{tier}</Pill> : null}
                  </div>
                  <p className="mt-2 flex-1 text-xs text-muted-foreground">{routingLine(p)}</p>
                  <Button
                    asChild
                    className="mt-4 self-start"
                    size="sm"
                    variant={recommended ? "default" : "outline"}
                  >
                    <Link href={`/tool/register?provider=${encodeURIComponent(p.provider)}`}>
                      {p.tier === "local"
                        ? `Set up ${displayName(p.name)}`
                        : `Get ${displayName(p.name)} key`}
                    </Link>
                  </Button>
                </Card>
              </li>
            );
          })}
        </ul>
      ) : null}

      {row ? (
        <div className="max-w-xl space-y-4">
          <Link
            href="/tool/register"
            className="inline-flex items-center gap-1.5 text-sm text-muted-foreground hover:text-foreground"
          >
            <ArrowLeft className="size-4" aria-hidden />
            See all free providers
          </Link>
          <Card className="space-y-4 p-6">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="min-w-0 flex-1 text-lg font-semibold text-foreground">
                {displayName(row.name)}
              </h2>
              {tierLabel(row.tier) ? <Pill>{tierLabel(row.tier)}</Pill> : null}
            </div>
            <p className="text-sm text-muted-foreground">
              {isLocal
                ? "This runs on this computer, so you do not need an account. Open the download page to install it."
                : "Create an account, copy your key, then save it in OpenVault."}
            </p>
            <p className="text-xs text-muted-foreground">{routingLine(row)}</p>
            <div className="flex flex-wrap gap-2">
              <Button onClick={openSignup} disabled={!row.register_url}>
                {isLocal
                  ? `Open ${displayName(row.name)} download page`
                  : `Open ${displayName(row.name)} sign-up page`}
                <ExternalLink aria-hidden />
              </Button>
              <Button asChild variant="outline">
                <Link href={installHref}>{isLocal ? "Go to Keys" : "I have my key, save it"}</Link>
              </Button>
            </div>
            {opened ? (
              <p className="text-sm text-muted-foreground" aria-live="polite">
                {isLocal
                  ? "The download page opened in a new tab."
                  : "The sign-up page opened in a new tab. Copy your key there, then press “I have my key, save it”."}
              </p>
            ) : null}
            <details className="rounded-xl border border-border bg-background/40 px-4 py-3 text-xs text-muted-foreground">
              <summary className="cursor-pointer select-none font-medium text-foreground/80 hover:text-foreground">
                Technical details
              </summary>
              <dl className="mt-3 grid gap-x-6 gap-y-1.5 sm:grid-cols-[max-content_1fr]">
                <dt>Provider id</dt>
                <dd className="break-all font-mono text-foreground">{row.provider}</dd>
                {row.free_notes ? (
                  <>
                    <dt>Catalog note</dt>
                    <dd className="text-foreground">{row.free_notes}</dd>
                  </>
                ) : null}
                {row.chat_models?.length ? (
                  <>
                    <dt>Models</dt>
                    <dd className="break-all font-mono text-foreground">
                      {row.chat_models.join(", ")}
                    </dd>
                  </>
                ) : null}
                {row.docs_url ? (
                  <>
                    <dt>Docs</dt>
                    <dd>
                      <a
                        href={row.docs_url}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="break-all text-primary underline underline-offset-4"
                      >
                        {row.docs_url}
                      </a>
                    </dd>
                  </>
                ) : null}
              </dl>
            </details>
          </Card>
        </div>
      ) : null}
    </PageContainer>
  );
}

export default function RegisterToolPage() {
  return (
    <Suspense
      fallback={
        <PageContainer>
          <p className="text-sm text-muted-foreground">Loading providers...</p>
        </PageContainer>
      }
    >
      <RegisterInner />
    </Suspense>
  );
}
