"use client";

/**
 * Keys — the friendly key UI. Ported from the retired OpenMW/webui Keys tab.
 *
 * Product lock:
 *  1. Subscribe shows a Cortex API key only. The issued `ov_` token is framed
 *     as a Cortex key; no hop vendor or fake vendor string on that screen.
 *  2. Bring your key shows the provider name the user pasted (honest labels).
 *  3. Free keys are two short steps: Register, then Install.
 *  4. Operator hop status stays hop-honest (R-0011) — that is /vault, not here.
 *
 * The subscribe section is literal copy on purpose. It is kept in lockstep with
 * src/keys/copy.ts and OpenMW/openmw/openvault/vault/key_ui_copy.py, and
 * OpenMW/tests/test_key_ui.py reads this file's source to lock it.
 *
 * Layout: one status row, then one card per path. Each card puts its title on
 * the left and its main action on the right, so actions sit on one line.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { ArrowRight, Check, Copy, ShieldCheck, TriangleAlert } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { PageContainer } from "@/components/ui/PageContainer";
import { PageHeader } from "@/components/ui/PageHeader";
import { Tabs, type TabDef } from "@/components/ui/Tabs";
import { apiPost, isApiError } from "@/lib/api/client";
import { createKey, listRoutePacks, type RoutePack } from "@/lib/api/keys";
import { guessByokProvider, honestByokLabel } from "@/keys/byok";
import { VaultSealBar } from "@/components/vault/VaultSealBar";
import { AdminAccessBar } from "./AdminAccessBar";
import { FreeKeysWizard } from "./FreeKeysWizard";

type KeyPath = "subscribe" | "byok" | "free" | "operator";

const PATHS: readonly KeyPath[] = ["subscribe", "byok", "free", "operator"];

const TABS: TabDef<KeyPath>[] = [
  { key: "subscribe", label: "Cortex key" },
  { key: "byok", label: "Bring your own" },
  { key: "free", label: "Free keys" },
  { key: "operator", label: "Operator" },
];

/** `#keys` and `#vault` are the old webui deep links; both land on Subscribe. */
function pathFromHash(hash: string): KeyPath {
  const name = hash.replace(/^#/, "");
  return (PATHS as readonly string[]).includes(name) ? (name as KeyPath) : "subscribe";
}

/** Catalog id for a provider name the user typed. Unknown names stay "custom". */
const PROVIDER_ID_BY_NAME: Record<string, string> = {
  "cortex api key": "cortex",
  cortex: "cortex",
  anthropic: "anthropic",
  openrouter: "openrouter",
  groq: "groq",
  "hugging face": "huggingface",
  huggingface: "huggingface",
  "google ai studio": "google",
  google: "google",
  cerebras: "cerebras",
  fireworks: "fireworks",
  "together ai": "together",
  together: "together",
  "github models": "github_models",
  openai: "openai",
  ollama: "ollama",
  mistral: "mistral",
  nvidia: "nvidia",
  deepseek: "deepseek",
  siliconflow: "siliconflow",
  sea_lion: "sea_lion",
  "sea-lion": "sea_lion",
  "sea lion": "sea_lion",
  sealion: "sea_lion",
  "ai singapore sea-lion": "sea_lion",
};

const FALLBACK_PROVIDER = "custom";

function providerIdFromName(name: string): string {
  return PROVIDER_ID_BY_NAME[name.trim().toLowerCase()] ?? FALLBACK_PROVIDER;
}

const CARD = "rounded-xl border border-border bg-card p-6";
const HEAD_ROW = "flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between";
const H2 = "text-base font-semibold tracking-tight text-foreground";
const LEAD = "mt-1 text-sm text-muted-foreground";
const MSG = "mt-3 text-xs text-muted-foreground";
const FOOT_ROW =
  "mt-5 flex flex-col gap-3 border-t border-border pt-4 sm:flex-row sm:items-center sm:justify-between";

const ADMIN_RETRY = "Needs admin access. Paste the admin token above and it will retry.";

function deniedAdmin(err: unknown): boolean {
  return isApiError(err) && err.status === 401;
}

export default function KeysPage() {
  const [path, setPath] = useState<KeyPath>("subscribe");
  const [busy, setBusy] = useState<"issue" | "byok" | null>(null);

  const [issued, setIssued] = useState("");
  const [copied, setCopied] = useState(false);
  const [subscribeMsg, setSubscribeMsg] = useState("");

  const [byokSecret, setByokSecret] = useState("");
  const [byokName, setByokName] = useState("");
  const [byokMsg, setByokMsg] = useState("");

  const [packs, setPacks] = useState<RoutePack[]>([]);
  const [focusProvider, setFocusProvider] = useState("");
  const [sealed, setSealed] = useState(true);

  const [needsAdmin, setNeedsAdmin] = useState(false);
  const retryRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    setPath(pathFromHash(window.location.hash));
    const q = new URLSearchParams(window.location.search).get("provider");
    if (q) setFocusProvider(q);
  }, []);

  useEffect(() => {
    const ac = new AbortController();
    listRoutePacks(ac.signal)
      .then(setPacks)
      .catch(() => undefined);
    return () => ac.abort();
  }, []);

  useEffect(() => {
    if (!copied) return;
    const t = window.setTimeout(() => setCopied(false), 2000);
    return () => window.clearTimeout(t);
  }, [copied]);

  const activate = useCallback((next: KeyPath) => {
    setPath(next);
    window.history.replaceState(null, "", `#${next}`);
  }, []);

  /** A write came back 401: show the admin bar and remember what to retry. */
  const requestAdmin = useCallback((retry?: () => void) => {
    retryRef.current = retry ?? null;
    setNeedsAdmin(true);
  }, []);

  function onAdminSaved() {
    setNeedsAdmin(false);
    const retry = retryRef.current;
    retryRef.current = null;
    retry?.();
  }

  async function issueCortex() {
    setBusy("issue");
    setSubscribeMsg("");
    try {
      const res = await apiPost<{ token?: string }>("/api/keys/cortex");
      setIssued(res.token ?? "");
      setSubscribeMsg("Issued a Cortex API key. Copy it now.");
    } catch (err) {
      if (deniedAdmin(err)) {
        setSubscribeMsg(ADMIN_RETRY);
        requestAdmin(() => void issueCortex());
      } else {
        setSubscribeMsg(isApiError(err) ? err.message : "Could not issue a Cortex API key");
      }
    } finally {
      setBusy(null);
    }
  }

  async function copyCortex() {
    if (!issued) return;
    try {
      await navigator.clipboard.writeText(issued);
      setCopied(true);
      setSubscribeMsg("Copied Cortex API key");
    } catch {
      setSubscribeMsg("Could not copy. Select the key and copy it by hand.");
    }
  }

  function onSecretChange(value: string) {
    setByokSecret(value);
    const guess = guessByokProvider(value);
    if (guess.displayName && !byokName) setByokName(guess.displayName);
  }

  const honestLabel = useMemo(
    () => honestByokLabel(byokName, byokSecret),
    [byokName, byokSecret],
  );

  async function storeByok() {
    const secret = byokSecret.trim();
    if (sealed) {
      setByokMsg("Vault is sealed. Enter the passphrase once.");
      return;
    }
    if (!secret) {
      setByokMsg("Paste a key first");
      return;
    }
    const typed = byokName.trim();
    const guess = guessByokProvider(secret);
    const label = typed || guess.displayName || "Brought key";
    const provider = typed ? providerIdFromName(typed) : (guess.providerId ?? FALLBACK_PROVIDER);
    setBusy("byok");
    setByokMsg("");
    try {
      await createKey({ label, provider, secret, role: "backup" });
      setByokMsg(`Stored as ${label}`);
      setByokSecret("");
    } catch (err) {
      if (deniedAdmin(err)) {
        setByokMsg(ADMIN_RETRY);
        requestAdmin(() => void storeByok());
      } else {
        setByokMsg(isApiError(err) ? err.message : "Could not store that key");
      }
    } finally {
      setBusy(null);
    }
  }

  return (
    <PageContainer>
      <PageHeader
        title="Keys"
        description="Get a Cortex key, bring your own, or add free provider keys. Everything stays in one local vault."
      />

      <div className="max-w-4xl">
        <VaultSealBar onStatus={(st) => setSealed(st.sealed)} onNeedsAdmin={() => requestAdmin()} />

        {needsAdmin ? (
          <AdminAccessBar onSaved={onAdminSaved} onDismiss={() => setNeedsAdmin(false)} />
        ) : null}

        <Tabs tabs={TABS} value={path} onChange={activate} className="mb-6" />

        {path === "subscribe" && (
          <section id="keypath-subscribe" data-testid="subscribe-screen" className="space-y-4">
            <div className={CARD}>
              <div className={HEAD_ROW}>
                <div className="min-w-0">
                  <h2 className={H2}>Your Cortex API key</h2>
                  <p className={LEAD}>
                    Get a Cortex API key. Use it with Cortex. OpenVault stores it -- one vault, one key.
                  </p>
                </div>
                <Button
                  className="shrink-0"
                  onClick={() => void issueCortex()}
                  disabled={busy === "issue" || sealed}
                >
                  {busy === "issue" ? "Issuing..." : "Get Cortex API key"}
                </Button>
              </div>
              {issued ? (
                <div className="mt-5 space-y-2">
                  <p className="text-sm font-medium text-foreground">Cortex API key</p>
                  <div className="flex items-center gap-2 rounded-lg border border-border bg-muted/40 py-1.5 pl-3 pr-1.5">
                    <code className="min-w-0 flex-1 truncate font-mono text-xs text-foreground">
                      {issued}
                    </code>
                    <Button variant="ghost" size="sm" onClick={() => void copyCortex()}>
                      {copied ? <Check /> : <Copy />}
                      {copied ? "Copied" : "Copy"}
                    </Button>
                  </div>
                  <p className="flex items-center gap-1.5 text-xs text-warning">
                    <TriangleAlert className="size-3.5 shrink-0" />
                    Copy this Cortex API key now. OpenVault will not show the full value again.
                  </p>
                </div>
              ) : (
                <div className="mt-5 rounded-lg border border-dashed border-border px-4 py-6 text-center">
                  <p className="text-sm text-muted-foreground">
                    No Cortex API key yet. Tap the button to issue one.
                  </p>
                </div>
              )}
              {subscribeMsg && (
                <p role="status" className={MSG}>
                  {subscribeMsg}
                </p>
              )}
              <p
                className="mt-5 flex gap-2 border-t border-border pt-4 text-xs text-muted-foreground"
                data-testid="subscribe-disclosure"
              >
                <ShieldCheck className="mt-px size-3.5 shrink-0" />
                <span>
                  Safety: Cortex uses this key. OpenVault keeps it in one vault. Do not share it.
                  Ship and leave-machine still go through the gate. Powered by top-tier AI.
                </span>
              </p>
            </div>

            <div className={CARD}>
              <h2 className={H2}>Start the ecosystem</h2>
              <p className={LEAD}>
                $10 to start (about $8 mixed-hop credit). Then $30, $100, $500. If credit runs out:
                stay on free hops, Register then Install, or Bring your own key. Simulate only -- no
                live card charge.
              </p>
              {packs.length > 0 && (
                <ul className="mt-4 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
                  {packs.map((pack) => (
                    <li key={pack.id} className="rounded-lg border border-border p-4">
                      <p className="text-xl font-semibold tabular-nums text-foreground">
                        ${pack.price_usd}
                      </p>
                      <p className="mt-0.5 text-sm text-foreground">{pack.title}</p>
                      <p className="mt-1 text-xs text-muted-foreground">
                        ~${pack.api_credit_usd} credit
                      </p>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </section>
        )}

        {path === "byok" && (
          <section id="keypath-byok" data-testid="byok-screen">
            <div className={CARD}>
              <h2 className={H2}>Bring your own key</h2>
              <p className={LEAD}>
                Paste a key you already have. We show the provider name you brought -- honest
                labels, not a guessed brand.
              </p>
              <div className="mt-5 grid gap-4 sm:grid-cols-[minmax(0,1fr)_14rem]">
                <div className="space-y-1.5">
                  <Label htmlFor="byokSecret">API key</Label>
                  <Input
                    id="byokSecret"
                    type="password"
                    autoComplete="off"
                    spellCheck={false}
                    placeholder="Paste the key you copied"
                    value={byokSecret}
                    onChange={(e) => onSecretChange(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") void storeByok();
                    }}
                  />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="byokProviderName">Provider</Label>
                  <Input
                    id="byokProviderName"
                    placeholder="From the key prefix, or type it"
                    value={byokName}
                    onChange={(e) => setByokName(e.target.value)}
                  />
                </div>
              </div>
              <div className={FOOT_ROW}>
                {byokSecret.trim() ? (
                  <p className="text-sm text-muted-foreground" data-testid="byok-honest-label">
                    Stored as{" "}
                    <strong className="text-foreground">
                      {honestLabel || "Unknown provider -- type the name you got this key from"}
                    </strong>
                  </p>
                ) : (
                  <p className="text-sm text-muted-foreground">
                    Saved as a backup key in this vault.
                  </p>
                )}
                <Button
                  className="shrink-0"
                  onClick={() => void storeByok()}
                  disabled={busy === "byok" || sealed || !byokSecret.trim()}
                >
                  {busy === "byok" ? "Storing..." : "Store this key"}
                </Button>
              </div>
              {byokMsg && (
                <p role="status" className={MSG}>
                  {byokMsg}
                </p>
              )}
            </div>
          </section>
        )}

        {path === "free" && (
          <FreeKeysWizard focusProvider={focusProvider} sealed={sealed} onNeedsAdmin={requestAdmin} />
        )}

        {path === "operator" && (
          <section id="keypath-operator" data-testid="operator-screen">
            <div className={CARD}>
              <div className={HEAD_ROW}>
                <div className="min-w-0">
                  <h2 className={H2}>Operator vault</h2>
                  <p className={LEAD}>
                    Operator vault -- hop-honest status may name upstreams (R-0011). Not the
                    subscribe screen.
                  </p>
                </div>
                <div className="flex shrink-0 items-center gap-2">
                  <Button asChild variant="outline">
                    <Link href="/grant">Pending grants</Link>
                  </Button>
                  <Button asChild>
                    <Link href="/vault">
                      Open the operator vault
                      <ArrowRight />
                    </Link>
                  </Button>
                </div>
              </div>
              <p className="mt-5 border-t border-border pt-4 text-sm text-muted-foreground">
                Stored keys, the fallback chain, precheck and reveal live on the Vault page.
                Another local app can run{" "}
                <code className="text-foreground">openvault grant request --client Name</code> then
                Grant here. Agents already use{" "}
                <code className="text-foreground">openvault secret get</code> for keys and site
                passwords (never cards).
              </p>
            </div>
          </section>
        )}
      </div>
    </PageContainer>
  );
}
