"use client";

/**
 * /tool/register -- in-app account registration deep-link.
 *
 * Not the Marketing netie.ai /rates page. Remembers which provider the user
 * clicked, opens the catalog register_url, then sends them to Keys to install.
 * OpenVault never scrapes the signup page.
 */

import { Suspense, useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { ArrowLeft, ArrowRight, Check, ExternalLink, KeyRound, RefreshCw, SearchX } from "lucide-react";
import { Button } from "@/components/ui/button";
import { PageContainer } from "@/components/ui/PageContainer";
import { PageHeader } from "@/components/ui/PageHeader";
import { EmptyState, Panel, PanelRow, StatusBadge, StatusBar } from "@/components/ui/Panel";
import { apiGet, isApiError } from "@/lib/api/client";
import { rememberRegisterIntent } from "@/lib/vault/registerIntent";
import { friendlyError, wasAborted } from "@/app/system/consoleErrors";

/** Catalog rows are not uniform: Cloudflare has `notes` and no `free_notes`. */
type RegisterRow = {
  provider: string;
  name: string;
  tier?: string;
  register_url: string;
  docs_url?: string;
  free_notes?: string;
  notes?: string;
  deep_link?: string;
  return_path?: string;
  spendable?: boolean;
  chat_models?: string[];
  default_base_url?: string;
  needs_account_id?: boolean;
};

type CatalogResponse = { providers?: RegisterRow[] };
type OneResponse = RegisterRow & { ok?: boolean };

const STEP_N =
  "flex size-7 shrink-0 items-center justify-center rounded-full bg-primary/10 text-sm font-semibold text-primary";
const DONE_N =
  "flex size-7 shrink-0 items-center justify-center rounded-full bg-success/15 text-success";

function isLocal(row: RegisterRow): boolean {
  return row.tier === "local";
}

function noteOf(row: RegisterRow): string {
  return row.free_notes || row.notes || "";
}

/** Backend paths become in-app links, so anything that is not a same-origin path is ignored. */
function inAppPath(path: string | undefined): string | null {
  return path && /^\/(?![/\\])/.test(path) ? path : null;
}

function installHrefOf(row: RegisterRow | null): string {
  if (!row) return "/keys#free";
  return inAppPath(row.return_path) ?? `/keys?provider=${encodeURIComponent(row.provider)}#free`;
}

function registerHrefOf(row: RegisterRow): string {
  return inAppPath(row.deep_link) ?? `/tool/register?provider=${encodeURIComponent(row.provider)}`;
}

function RegisterInner() {
  const params = useSearchParams();
  const provider = (params.get("provider") || "").trim();
  const [row, setRow] = useState<RegisterRow | null>(null);
  const [catalog, setCatalog] = useState<RegisterRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState("");
  const [unknown, setUnknown] = useState(false);
  const [opened, setOpened] = useState(false);

  const load = useCallback(
    async (signal?: AbortSignal): Promise<void> => {
      setLoading(true);
      setErr("");
      setUnknown(false);
      setOpened(false);
      try {
        if (!provider) {
          setRow(null);
          const data = await apiGet<CatalogResponse>("/api/tool/register", { signal });
          setCatalog(data.providers ?? []);
        } else {
          const data = await apiGet<OneResponse>("/api/tool/register", {
            signal,
            query: { provider },
          });
          setRow(data);
          rememberRegisterIntent({
            providerId: data.provider,
            providerName: data.name,
            registerUrl: data.register_url,
          });
        }
      } catch (e) {
        if (wasAborted(e)) return;
        if (provider && isApiError(e) && e.status === 404) {
          setRow(null);
          setUnknown(true);
        } else {
          setErr(friendlyError(e, provider ? "Loading this provider" : "Loading providers"));
        }
      } finally {
        if (!signal?.aborted) setLoading(false);
      }
    },
    [provider],
  );

  useEffect(() => {
    const ac = new AbortController();
    void load(ac.signal);
    return () => ac.abort();
  }, [load]);

  const installHref = useMemo(() => installHrefOf(row), [row]);

  const groups = useMemo(() => {
    const cloud = catalog.filter((p) => !isLocal(p));
    const local = catalog.filter(isLocal);
    return [
      { key: "cloud", title: "Free cloud providers", hint: "Create an account, copy the key, install it.", rows: cloud },
      { key: "local", title: "Runs on this machine", hint: "Set these up locally. No account needed.", rows: local },
    ].filter((g) => g.rows.length > 0);
  }, [catalog]);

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

  const headerAction = provider ? (
    <Button asChild variant="outline" size="sm">
      <Link href="/tool/register">
        <ArrowLeft />
        All providers
      </Link>
    </Button>
  ) : (
    <Button variant="outline" size="sm" onClick={() => void load()} disabled={loading}>
      <RefreshCw className={loading ? "animate-spin" : undefined} />
      Refresh
    </Button>
  );

  return (
    <PageContainer>
      <PageHeader
        title="Register a free provider"
        description="Groq first. Open the provider signup, copy the key, then install it in OpenVault."
        actions={headerAction}
      />

      <div className="max-w-4xl space-y-6">
        {err ? (
          <StatusBar
            tone="error"
            icon={<SearchX />}
            title={provider ? "Could not load this provider" : "Could not load providers"}
            detail={err}
            actions={
              <Button size="sm" variant="outline" disabled={loading} onClick={() => void load()}>
                Try again
              </Button>
            }
          />
        ) : null}

        {!provider ? (
          loading && catalog.length === 0 ? (
            <Panel>
              <p className="text-sm text-muted-foreground">Loading providers...</p>
            </Panel>
          ) : catalog.length === 0 && !err ? (
            <EmptyState
              icon={<KeyRound />}
              title="No providers in the catalog"
              description="The provider catalog came back empty. Press Refresh, or add a key you already have on Keys."
              action={
                <Button asChild size="sm">
                  <Link href="/keys#byok">Go to Keys</Link>
                </Button>
              }
            />
          ) : (
            groups.map((group) => (
              <Panel key={group.key} title={group.title} description={group.hint} flush>
                {group.rows.map((p) => (
                  <PanelRow
                    key={p.provider}
                    label={
                      <span className="flex flex-wrap items-center gap-2">
                        {p.name}
                        {p.spendable ? (
                          <StatusBadge tone="ok">Works with FreeRoute</StatusBadge>
                        ) : (
                          <StatusBadge>Sign-up only</StatusBadge>
                        )}
                      </span>
                    }
                    description={noteOf(p) || undefined}
                  >
                    <Button asChild size="sm" variant="outline">
                      <Link href={registerHrefOf(p)}>
                        {isLocal(p) ? "Set up" : "Register"}
                        <ArrowRight />
                      </Link>
                    </Button>
                  </PanelRow>
                ))}
              </Panel>
            ))
          )
        ) : null}

        {provider && loading && !row ? (
          <Panel>
            <p className="text-sm text-muted-foreground">Loading provider...</p>
          </Panel>
        ) : null}

        {unknown ? (
          <EmptyState
            icon={<SearchX />}
            title="Unknown provider"
            description={`OpenVault has no provider called "${provider}". Pick one from the list.`}
            action={
              <Button asChild size="sm">
                <Link href="/tool/register">See all providers</Link>
              </Button>
            }
          />
        ) : null}

        {row ? (
          <Panel
            title={row.name}
            description={
              noteOf(row) ||
              (isLocal(row)
                ? "Set it up on this machine, then add it in OpenVault."
                : "Create an account, copy the key, then install it.")
            }
            actions={
              row.spendable ? (
                <StatusBadge tone="ok">Works with FreeRoute</StatusBadge>
              ) : (
                <StatusBadge>Sign-up only</StatusBadge>
              )
            }
            flush
            testId="register-provider"
          >
            <PanelRow
              label={
                <span className="flex items-center gap-3">
                  <span className={opened ? DONE_N : STEP_N}>{opened ? <Check className="size-4" /> : "1"}</span>
                  {isLocal(row) ? `Set up ${row.name}` : `Create a ${row.name} account`}
                </span>
              }
              description={
                opened
                  ? "Opened in a new tab. Copy the key there."
                  : isLocal(row)
                    ? "Opens the setup guide in a new tab."
                    : "Opens the signup page in a new tab."
              }
            >
              <Button
                size="sm"
                variant={opened ? "outline" : "default"}
                onClick={openSignup}
                disabled={!row.register_url}
              >
                <ExternalLink />
                {isLocal(row) ? "Open setup" : `Open ${row.name} signup`}
              </Button>
            </PanelRow>
            <PanelRow
              label={
                <span className="flex items-center gap-3">
                  <span className={STEP_N}>2</span>
                  Install the key
                </span>
              }
              description="Paste it on Keys. It is stored in this vault only."
            >
              <Button asChild size="sm" variant={opened ? "default" : "outline"}>
                <Link href={installHref}>
                  I have the key, install it
                  <ArrowRight />
                </Link>
              </Button>
            </PanelRow>
            <details className="px-6 py-3 text-xs text-muted-foreground">
              <summary className="cursor-pointer select-none font-medium hover:text-foreground">
                Details
              </summary>
              <dl className="mt-3 grid gap-x-6 gap-y-2 sm:grid-cols-[max-content_minmax(0,1fr)]">
                <dt>FreeRoute</dt>
                <dd>
                  {row.spendable
                    ? `Pooled spend on ${row.chat_models?.[0] || "catalogued models"}`
                    : "Register only. Not an OpenAI-compatible /v1 hop yet."}
                </dd>
                {row.chat_models && row.chat_models.length > 1 ? (
                  <>
                    <dt>Models</dt>
                    <dd className="font-mono break-all">{row.chat_models.join(", ")}</dd>
                  </>
                ) : null}
                {row.default_base_url ? (
                  <>
                    <dt>Base URL</dt>
                    <dd className="font-mono break-all">{row.default_base_url}</dd>
                  </>
                ) : null}
                {row.notes && row.free_notes ? (
                  <>
                    <dt>Notes</dt>
                    <dd>{row.notes}</dd>
                  </>
                ) : null}
                {row.docs_url ? (
                  <>
                    <dt>Docs</dt>
                    <dd className="break-all">
                      <a
                        href={row.docs_url}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="underline underline-offset-2 hover:text-foreground"
                      >
                        {row.docs_url}
                      </a>
                    </dd>
                  </>
                ) : null}
              </dl>
            </details>
          </Panel>
        ) : null}
      </div>
    </PageContainer>
  );
}

export default function RegisterToolPage() {
  return (
    <Suspense
      fallback={
        <PageContainer>
          <p className="text-sm text-muted-foreground">Loading register tool...</p>
        </PageContainer>
      }
    >
      <RegisterInner />
    </Suspense>
  );
}
