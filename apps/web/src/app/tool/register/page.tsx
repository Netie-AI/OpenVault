"use client";

/**
 * /tool/register: pick a provider, open its sign-up page, then save the key.
 *
 * Remembers which provider the user clicked (registerIntent), opens the catalog
 * register_url in a new tab, then sends them to Keys to save the key.
 */

import { Suspense, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { ArrowLeft, ExternalLink, RefreshCw } from "lucide-react";
import { TechnicalDetails } from "@/components/shared/TechnicalDetails";
import { Button } from "@/components/ui/button";
import { PageContainer } from "@/components/ui/PageContainer";
import { PageHeader } from "@/components/ui/PageHeader";
import { StatusBadge } from "@/components/ui/StatusBadge";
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

/** Catalog names carry "(loopback)" or "(local)"; the tier badge already says that. */
function displayName(name: string): string {
  return name.replace(/\s*\((?:loopback|local)\)\s*$/i, "");
}

function tierLabel(tier: string | undefined): string {
  if (tier === "freemium") return "Free";
  if (tier === "local") return "On this computer";
  if (tier === "paid") return "Paid";
  return "";
}

function describeLoadError(e: unknown): string {
  if (isApiError(e) && (e.kind === "network" || e.kind === "timeout" || e.status >= 500)) {
    return "OpenVault is not answering. Check it is running, then try again.";
  }
  return "Could not load providers. Try again in a moment.";
}

function Badges({ row, recommended = false }: { row: RegisterRow; recommended?: boolean }) {
  const tier = tierLabel(row.tier);
  return (
    <>
      {recommended ? <StatusBadge tone="info">Start here</StatusBadge> : null}
      {tier ? <StatusBadge tone="neutral" dot={false}>{tier}</StatusBadge> : null}
      {row.spendable ? null : <StatusBadge tone="neutral">Not used for answers</StatusBadge>}
    </>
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

  // A real link opens the tab, so a pop-up blocker cannot swallow the click.
  function noteSignupOpened() {
    if (!row?.register_url) return;
    rememberRegisterIntent({
      providerId: row.provider,
      providerName: row.name,
      registerUrl: row.register_url,
    });
    setOpened(true);
  }

  const showList = !provider || notFound;
  const isLocal = row?.tier === "local";

  return (
    <PageContainer>
      <PageHeader
        title="Get a free key"
        description="Make a free account with a provider, then save its key here."
      />

      <div aria-live="polite">
        {loading ? <p className="mb-4 text-sm text-muted-foreground">Loading…</p> : null}

        {err ? (
          <WarningCallout
            tone="danger"
            className="mb-6"
            title="Could not load providers"
            description={err}
            actions={
              <Button
                size="sm"
                variant="outline"
                disabled={loading}
                onClick={() => setReloadKey((k) => k + 1)}
              >
                <RefreshCw aria-hidden className={cn(loading && "animate-spin")} />
                {loading ? "Checking…" : "Try again"}
              </Button>
            }
          />
        ) : null}

        {notFound && !loading ? (
          <p className="mb-4 text-sm text-warning">That provider is not listed. Pick one below.</p>
        ) : null}
      </div>

      {showList && !loading && !err && catalog.length === 0 ? (
        <div className="space-y-3">
          <p className="text-sm text-muted-foreground">No free providers are listed right now.</p>
          <Button asChild variant="outline">
            <Link href="/keys#byok">Save a key you have</Link>
          </Button>
        </div>
      ) : null}

      {showList && catalog.length > 0 ? (
        <ul className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
          {catalog.map((p) => {
            const recommended = p.provider === RECOMMENDED;
            const name = displayName(p.name);
            const local = p.tier === "local";
            return (
              <li
                key={p.provider}
                data-glass
                className="flex h-full flex-col gap-3 rounded-2xl border border-border bg-card p-4"
              >
                <p className="text-sm font-semibold text-foreground">{name}</p>
                <div className="flex flex-1 flex-wrap content-start gap-1.5">
                  <Badges row={p} recommended={recommended} />
                </div>
                <Button
                  asChild
                  className="self-start"
                  size="sm"
                  variant={recommended ? "default" : "outline"}
                >
                  <Link
                    href={`/tool/register?provider=${encodeURIComponent(p.provider)}`}
                    aria-label={local ? `Set up ${name}` : `Get key for ${name}`}
                  >
                    {local ? "Set up" : "Get key"}
                  </Link>
                </Button>
              </li>
            );
          })}
        </ul>
      ) : null}

      {row ? (
        <div className="max-w-xl">
          <Link
            href="/tool/register"
            className="mb-4 inline-flex items-center gap-1.5 rounded text-sm text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
          >
            <ArrowLeft className="size-4" aria-hidden />
            All providers
          </Link>
          <section data-glass className="space-y-4 rounded-2xl border border-border bg-card p-6">
            <div className="space-y-2">
              <h2 className="text-lg font-semibold text-foreground">{displayName(row.name)}</h2>
              <div className="flex flex-wrap gap-1.5">
                <Badges row={row} />
              </div>
            </div>
            <p className="text-sm text-muted-foreground">
              {isLocal
                ? "No account needed. Install it, then come back."
                : "Make an account, copy your key, then save it here."}
            </p>
            <div className="flex flex-wrap gap-2">
              {row.register_url ? (
                <Button asChild>
                  <a
                    href={row.register_url}
                    target="_blank"
                    rel="noopener noreferrer"
                    onClick={noteSignupOpened}
                    onAuxClick={(event) => {
                      if (event.button === 1) noteSignupOpened();
                    }}
                  >
                    {isLocal ? "Open download" : "Open sign-up"}
                    <ExternalLink aria-hidden />
                  </a>
                </Button>
              ) : (
                <Button disabled aria-describedby="register-no-link">
                  {isLocal ? "Open download" : "Open sign-up"}
                </Button>
              )}
              <Button asChild variant="outline">
                <Link href={installHref}>{isLocal ? "Go to Keys" : "Save key"}</Link>
              </Button>
            </div>
            <p className="text-sm text-muted-foreground" aria-live="polite">
              {!row.register_url ? (
                <span id="register-no-link">This provider has no sign-up link.</span>
              ) : opened ? (
                isLocal ? (
                  "Opened in a new tab."
                ) : (
                  "Opened in a new tab. Copy your key, then press Save key."
                )
              ) : null}
            </p>
            <TechnicalDetails
              rows={[
                ["Provider id", row.provider],
                ["Note", row.free_notes],
                ["Models", row.chat_models?.length ? row.chat_models.join(", ") : ""],
              ]}
            >
              {row.docs_url ? (
                <a
                  href={row.docs_url}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1 break-all text-primary underline underline-offset-4"
                >
                  Provider docs
                  <ExternalLink aria-hidden className="size-3" />
                </a>
              ) : null}
            </TechnicalDetails>
          </section>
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
          <p className="text-sm text-muted-foreground">Loading…</p>
        </PageContainer>
      }
    >
      <RegisterInner />
    </Suspense>
  );
}
