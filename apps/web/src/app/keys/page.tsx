"use client";

/**
 * Keys: get, save, or connect the AI keys OpenVault uses.
 *
 * Product lock:
 *  1. Subscribe shows a Cortex API key only. The issued `ov_` token is framed
 *     as a Cortex key; no hop vendor or fake vendor string on that screen.
 *  2. Your own key shows the provider name the user pasted (honest labels).
 *  3. Free keys are two short steps: Register, then Install.
 *  4. Per-provider status stays on /vault, not here.
 *
 * The subscribe section is literal copy on purpose: OpenMW/tests/test_key_ui.py
 * reads this file's source between the subscribe and byok section ids and
 * requires "Cortex API key", "Safety:", "Powered by top-tier AI", "$10" and
 * "$8" there, with no hop vendor name.
 */

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useState,
  type FormEvent,
  type ReactNode,
} from "react";
import Link from "next/link";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { PageContainer } from "@/components/ui/PageContainer";
import { PageHeader } from "@/components/ui/PageHeader";
import { StatusBadge } from "@/components/ui/StatusBadge";
import { Tabs, type TabDef } from "@/components/ui/Tabs";
import { TechnicalDetails } from "@/components/shared/TechnicalDetails";
import { cn } from "@/lib/utils";
import { apiPost } from "@/lib/api/client";
import {
  createKey,
  listKeys,
  listRoutePacks,
  needsAdminToken,
  type KeyRow,
  type RoutePack,
} from "@/lib/api/keys";
import { AdminRequiredNotice } from "@/components/shared/AdminRequiredNotice";
import { useConsoleSession } from "@/lib/api/useConsoleSession";
import { guessByokProvider, honestByokLabel } from "@/keys/byok";
import { BYOK } from "@/keys/copy";
import { keyActionError } from "@/keys/errors";
import { vaultBlocksWrites, type VaultState } from "@/lib/vault/sealedGate";
import { VaultSealBar } from "@/components/vault/VaultSealBar";
import { looksLikeSitePasswordKey } from "@/lib/vault/inferProvider";
import { FreeKeysWizard } from "./FreeKeysWizard";

type KeyPath = "subscribe" | "byok" | "free" | "operator";

const PATHS: readonly KeyPath[] = ["subscribe", "byok", "free", "operator"];

const TABS: TabDef<KeyPath>[] = [
  { key: "subscribe", label: "Subscribe" },
  { key: "byok", label: "Your own key" },
  { key: "free", label: "Free keys" },
  { key: "operator", label: "Advanced" },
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
  claude: "anthropic",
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

/** Every key OpenVault issues is an `ov_` token (vault/cortex_key.py TOKEN_PREFIX). */
const ISSUED_TOKEN_PREFIX = "ov_";

/**
 * True only for a Cortex API key OpenVault issued and that still works.
 *
 * provider "cortex" alone is not enough: "Add local models" seeds a
 * provider=cortex placeholder row, and a pasted key named "Cortex" lands as
 * provider=cortex too. Neither is an issued key, so neither may flip Subscribe
 * to "you already have one".
 */
function isIssuedCortexKey(key: KeyRow): boolean {
  if (key.provider !== "cortex" || !key.enabled) return false;
  if (key.lifecycle && key.lifecycle !== "active") return false;
  return (key.masked_secret ?? "").startsWith(ISSUED_TOKEN_PREFIX);
}

type Msg = { tone: "success" | "error" | "info"; text: string } | null;

const MSG_TONE = {
  success: "text-success",
  error: "text-destructive",
  info: "text-muted-foreground",
} as const;

const CARD = "rounded-2xl border border-border bg-card p-5 sm:p-6";
const H2 = "text-lg font-semibold tracking-tight text-foreground";
const LEAD = "mt-1 text-sm text-muted-foreground";
const LINK = "font-medium text-foreground underline underline-offset-2 hover:no-underline";

/**
 * Result line for an action. Always in the DOM so screen readers hear the
 * change; `extra` follows the text only after a success.
 */
function StatusLine({
  msg,
  extra,
  className,
}: {
  msg: Msg;
  extra?: ReactNode;
  className?: string;
}) {
  return (
    <p
      role="status"
      aria-live="polite"
      className={cn("text-sm", msg ? [MSG_TONE[msg.tone], className] : "sr-only")}
    >
      {msg?.text}
      {msg?.tone === "success" && extra ? <> {extra}</> : null}
    </p>
  );
}

export default function KeysPage() {
  // null until the URL hash is read, so a #free link never flashes Subscribe first.
  const [path, setPath] = useState<KeyPath | null>(null);
  // Separate flags: finishing one action must not re-enable the other mid-flight.
  const [issuing, setIssuing] = useState(false);
  const [savingByok, setSavingByok] = useState(false);
  const [vault, setVault] = useState<VaultState>("checking");

  const [issued, setIssued] = useState("");
  const [subscribeMsg, setSubscribeMsg] = useState<Msg>(null);
  const [cortexKeys, setCortexKeys] = useState<KeyRow[]>([]);

  const [byokSecret, setByokSecret] = useState("");
  const [byokName, setByokName] = useState("");
  // The name we filled in from the key prefix. A new paste may replace it; a typed name stays.
  const [autoName, setAutoName] = useState("");
  // Only used for a provider name OpenVault does not know: without it the key can never be tested.
  const [byokBaseUrl, setByokBaseUrl] = useState("");
  const [byokMsg, setByokMsg] = useState<Msg>(null);
  // Which action answered 401, so the sign-in box can say to press it again.
  const [signInFor, setSignInFor] = useState<"issue" | "byok" | "other" | null>(null);
  const session = useConsoleSession();
  // Every way to add a key here needs a signed-in browser, so say so up front.
  const showSignIn =
    signInFor !== null ||
    session.status === "signed-out" ||
    session.status === "other-local" ||
    session.status === "remote";

  const [packs, setPacks] = useState<RoutePack[]>([]);
  const [focusProvider, setFocusProvider] = useState("");

  const sealed = vault === "sealed";
  const writesOff = vaultBlocksWrites(vault);

  // Layout effect: pick the tab from the hash before paint, so the wrong tab never flashes.
  useLayoutEffect(() => {
    const sync = () => setPath(pathFromHash(window.location.hash));
    sync();
    const q = new URLSearchParams(window.location.search).get("provider");
    if (q) setFocusProvider(q);
    window.addEventListener("hashchange", sync);
    window.addEventListener("popstate", sync);
    return () => {
      window.removeEventListener("hashchange", sync);
      window.removeEventListener("popstate", sync);
    };
  }, []);

  useEffect(() => {
    const ac = new AbortController();
    // Pack chips are extra; the price line stands on its own if this fails.
    listRoutePacks(ac.signal)
      .then(setPacks)
      .catch(() => undefined);
    return () => ac.abort();
  }, []);

  const refreshCortexKeys = useCallback(async (signal?: AbortSignal) => {
    try {
      const keys = await listKeys(signal);
      setCortexKeys(keys.filter(isIssuedCortexKey));
    } catch {
      /* locked or unreachable: the tab shows "No key yet" */
    }
  }, []);

  useEffect(() => {
    // "unknown" still tries: GET /api/keys may answer even when the status check did not.
    if (vault !== "open" && vault !== "unknown") return;
    const ac = new AbortController();
    void refreshCortexKeys(ac.signal);
    return () => ac.abort();
  }, [vault, refreshCortexKeys]);

  const activate = useCallback(
    (next: KeyPath | "") => {
      if (!next || next === path) return;
      setPath(next);
      window.history.pushState(null, "", `#${next}`);
    },
    [path],
  );

  async function issueCortex() {
    if (issuing) return;
    setIssuing(true);
    setSubscribeMsg(null);
    try {
      const res = await apiPost<{ token?: string }>("/api/keys/cortex");
      setIssued(res.token ?? "");
      setSubscribeMsg({ tone: "success", text: "Your new key is ready." });
      setSignInFor(null);
      void refreshCortexKeys();
    } catch (err) {
      if (needsAdminToken(err)) setSignInFor("issue");
      setSubscribeMsg({
        tone: "error",
        text: keyActionError(err, "Could not get a key. Try again."),
      });
    } finally {
      setIssuing(false);
    }
  }

  async function copyCortex() {
    if (!issued) return;
    try {
      await navigator.clipboard.writeText(issued);
      setSubscribeMsg({ tone: "success", text: "Copied." });
    } catch {
      setSubscribeMsg({ tone: "error", text: "Could not copy. Select the key and copy it by hand." });
    }
  }

  function onSecretChange(value: string) {
    setByokSecret(value);
    setByokMsg(null);
    const guess = guessByokProvider(value);
    if (!byokName.trim() || byokName === autoName) {
      setByokName(guess.displayName);
      setAutoName(guess.displayName);
    }
  }

  function onNameChange(value: string) {
    setByokName(value);
    setByokMsg(null);
  }

  const honestLabel = useMemo(
    () => honestByokLabel(byokName, byokSecret),
    [byokName, byokSecret],
  );

  const byokProvider = useMemo(() => {
    const typed = byokName.trim();
    if (typed) return providerIdFromName(typed);
    return guessByokProvider(byokSecret).providerId ?? FALLBACK_PROVIDER;
  }, [byokName, byokSecret]);

  // A typed name we do not know is saved as "custom", which needs the provider's address.
  const needsAddress = byokProvider === FALLBACK_PROVIDER && byokName.trim() !== "";

  async function storeByok(e: FormEvent) {
    e.preventDefault();
    if (savingByok) return;
    const secret = byokSecret.trim();
    if (sealed) {
      setByokMsg({ tone: "error", text: BYOK.sealed });
      return;
    }
    if (!secret) {
      setByokMsg({ tone: "error", text: BYOK.needKey });
      return;
    }
    const typed = byokName.trim();
    const guess = guessByokProvider(secret);
    const label = typed || guess.displayName;
    if (!label) {
      setByokMsg({ tone: "error", text: BYOK.needName });
      return;
    }
    const provider = byokProvider;
    let baseUrl: string | undefined;
    if (provider === FALLBACK_PROVIDER) {
      baseUrl = byokBaseUrl.trim();
      if (!baseUrl) {
        setByokMsg({ tone: "error", text: BYOK.needAddress });
        return;
      }
      if (!/^https?:\/\/[^\s/]+\S*$/i.test(baseUrl)) {
        setByokMsg({ tone: "error", text: BYOK.badAddress });
        return;
      }
    }
    if (looksLikeSitePasswordKey(label, provider, baseUrl ?? "")) {
      setByokMsg({ tone: "error", text: BYOK.sitePassword });
      return;
    }
    setSavingByok(true);
    setByokMsg(null);
    try {
      await createKey({ label, provider, secret, role: "backup", base_url: baseUrl });
      setByokMsg({ tone: "success", text: `Saved your ${label} key.` });
      setSignInFor(null);
      setByokSecret("");
      setByokName("");
      setAutoName("");
      setByokBaseUrl("");
    } catch (err) {
      if (needsAdminToken(err)) setSignInFor("byok");
      setByokMsg({ tone: "error", text: keyActionError(err, "Could not save the key. Try again.") });
    } finally {
      setSavingByok(false);
    }
  }

  const hasCortex = cortexKeys.length > 0;
  const haveKey = hasCortex || issued !== "";
  const checking = vault === "checking";

  // One line under the provider field: the saved name once a key is pasted, else the hint.
  const nameHint = !byokSecret.trim() ? (
    <span className="text-muted-foreground">{BYOK.nameHint}</span>
  ) : honestLabel ? (
    <span className="text-muted-foreground">
      {BYOK.previewPrefix} <strong className="font-medium text-foreground">{honestLabel}</strong>
    </span>
  ) : (
    <span className="text-warning">{BYOK.unknownProvider}</span>
  );

  return (
    <PageContainer>
      <PageHeader title="Keys" description="Add the AI keys OpenVault uses." />

      <VaultSealBar onState={setVault} pageShowsSignIn={showSignIn} />

      {showSignIn ? (
        <AdminRequiredNotice
          title="Sign in to add keys"
          message="Adding keys needs this browser signed in. What you typed stays."
          className="mb-5"
          onSignedIn={() => {
            const next: Msg = { tone: "info", text: "Signed in. Press the button again." };
            if (signInFor === "issue") setSubscribeMsg(next);
            else if (signInFor === "byok") setByokMsg(next);
            setSignInFor(null);
            session.refresh();
          }}
        />
      ) : null}

      <Tabs<KeyPath | "">
        tabs={TABS}
        value={path ?? ""}
        onChange={activate}
        ariaLabel="Ways to add a key"
        className="mb-6"
      />

      {path === null ? (
        <div className="max-w-2xl" aria-hidden>
          <div className={`${CARD} h-56 animate-pulse`} />
        </div>
      ) : null}

      {path === "subscribe" && (
        <section id="keypath-subscribe" data-testid="subscribe-screen" className="max-w-2xl">
          <div className={CARD}>
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div className="min-w-0">
                <h2 className={H2}>Cortex API key</h2>
                <p className={LEAD}>Get a key for Cortex. OpenVault keeps it safe.</p>
              </div>
              {haveKey ? (
                <StatusBadge tone="success">
                  {cortexKeys.length > 1 ? `${cortexKeys.length} saved` : "Saved"}
                </StatusBadge>
              ) : sealed ? (
                <StatusBadge tone="warning">Locked</StatusBadge>
              ) : checking ? null : (
                <StatusBadge tone="neutral">No key yet</StatusBadge>
              )}
            </div>

            {issued ? (
              <div className="mt-4 rounded-xl border border-dashed border-border p-4">
                <p className="text-sm font-medium text-foreground">Your new Cortex API key</p>
                <code className="mt-1.5 block break-all text-xs text-foreground">{issued}</code>
                <p className="mt-2 text-xs text-muted-foreground">
                  Copy it now. It will not be shown again.
                </p>
              </div>
            ) : hasCortex ? (
              <div className="mt-4">
                <ul className="flex flex-wrap gap-2" aria-label="Saved Cortex API keys">
                  {cortexKeys.slice(0, 3).map((key) => (
                    <li key={key.id}>
                      <code className="rounded-md bg-muted px-2 py-0.5 text-xs text-muted-foreground">
                        {key.masked_secret || "saved"}
                      </code>
                    </li>
                  ))}
                </ul>
                <p className="mt-2 text-xs text-muted-foreground">
                  Get a new one only if you lost yours.{" "}
                  <Link href="/vault" className={LINK}>
                    See all keys
                  </Link>
                </p>
              </div>
            ) : null}

            <div className="mt-4 flex flex-wrap items-center gap-2">
              {issued ? <Button onClick={() => void copyCortex()}>Copy key</Button> : null}
              <Button
                variant={haveKey ? "outline" : "default"}
                onClick={() => void issueCortex()}
                disabled={issuing || writesOff}
                aria-describedby={writesOff ? "subscribe-locked" : undefined}
              >
                {issuing ? "Getting key…" : haveKey ? "Get new key" : "Get key"}
              </Button>
              {writesOff ? (
                <p
                  id="subscribe-locked"
                  className={cn("text-xs", sealed ? "text-warning" : "text-muted-foreground")}
                >
                  {sealed ? "Unlock the vault to get a key." : "Checking the vault…"}
                </p>
              ) : null}
            </div>
            <StatusLine msg={subscribeMsg} className="mt-3" />

            <p className="mt-4 text-xs text-muted-foreground" data-testid="subscribe-disclosure">
              Safety: do not share this key. Powered by top-tier AI.
            </p>

            <div className="mt-5 border-t border-border pt-4">
              <div className="flex flex-wrap items-center gap-2">
                <h3 className="text-sm font-medium text-foreground">Prepaid credit</h3>
                <StatusBadge tone="neutral">Coming soon</StatusBadge>
              </div>
              <p className="mt-1 text-sm text-muted-foreground">
                $10 gets about $8 of AI use. Packs up to $500.
              </p>
              {packs.length > 0 && (
                <ul className="mt-3 flex flex-wrap gap-2">
                  {packs.map((pack) => (
                    <li
                      key={pack.id}
                      className="rounded-full border border-border px-3 py-1 text-xs text-muted-foreground"
                    >
                      ${pack.price_usd} {pack.title}: about ${pack.api_credit_usd} of use
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </div>
        </section>
      )}

      {path === "byok" && (
        <section id="keypath-byok" data-testid="byok-screen" className="max-w-2xl">
          <form className={`${CARD} space-y-4`} onSubmit={(e) => void storeByok(e)} noValidate>
            <div>
              <h2 className={H2}>{BYOK.title}</h2>
              <p className={LEAD}>{BYOK.lead}</p>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="byokSecret">{BYOK.pasteLabel}</Label>
              <Input
                id="byokSecret"
                type="password"
                autoComplete="off"
                spellCheck={false}
                placeholder={BYOK.pastePlaceholder}
                value={byokSecret}
                onChange={(e) => onSecretChange(e.target.value)}
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="byokProviderName">{BYOK.nameLabel}</Label>
              <Input
                id="byokProviderName"
                autoComplete="off"
                placeholder={BYOK.namePlaceholder}
                aria-describedby="byokProviderHint"
                value={byokName}
                onChange={(e) => onNameChange(e.target.value)}
              />
              <p
                id="byokProviderHint"
                className="text-xs"
                aria-live="polite"
                data-testid="byok-honest-label"
              >
                {nameHint}
              </p>
            </div>
            {needsAddress ? (
              <div className="space-y-1.5" data-testid="byok-address">
                <Label htmlFor="byokBaseUrl">{BYOK.addressLabel}</Label>
                <Input
                  id="byokBaseUrl"
                  type="url"
                  inputMode="url"
                  autoComplete="off"
                  spellCheck={false}
                  placeholder={BYOK.addressPlaceholder}
                  aria-describedby="byokBaseUrlHint"
                  value={byokBaseUrl}
                  onChange={(e) => {
                    setByokBaseUrl(e.target.value);
                    setByokMsg(null);
                  }}
                />
                <p id="byokBaseUrlHint" className="text-xs text-muted-foreground">
                  {BYOK.addressHint}
                </p>
              </div>
            ) : null}
            <div className="flex flex-wrap items-center gap-3">
              <Button
                type="submit"
                disabled={savingByok || writesOff}
                aria-describedby={writesOff ? "byok-locked" : undefined}
              >
                {savingByok ? BYOK.busyButton : BYOK.storeButton}
              </Button>
              {writesOff ? (
                <p
                  id="byok-locked"
                  className={cn("text-xs", sealed ? "text-warning" : "text-muted-foreground")}
                >
                  {sealed ? BYOK.sealed : "Checking the vault…"}
                </p>
              ) : null}
            </div>
            <StatusLine
              msg={byokMsg}
              extra={
                <Link href="/vault" className={LINK}>
                  View in Vault
                </Link>
              }
            />
          </form>
        </section>
      )}

      {path === "free" && (
        <FreeKeysWizard
          focusProvider={focusProvider}
          sealed={sealed}
          checking={vault === "checking"}
          onAdminNeeded={() => setSignInFor("other")}
        />
      )}

      {path === "operator" && (
        <section id="keypath-operator" data-testid="operator-screen" className="max-w-2xl">
          <div className={CARD}>
            <h2 className={H2}>Advanced</h2>
            <p className={LEAD}>Manage saved keys and the apps that use them.</p>
            <ul className="mt-4 divide-y divide-border">
              <li className="flex flex-wrap items-center justify-between gap-3 py-3">
                <div className="min-w-0">
                  <p className="text-sm font-medium text-foreground">Saved keys</p>
                  <p className="text-xs text-muted-foreground">Test, show and reorder them.</p>
                </div>
                <Button asChild size="sm">
                  <Link href="/vault">Open Vault</Link>
                </Button>
              </li>
              <li className="flex flex-wrap items-center justify-between gap-3 py-3">
                <div className="min-w-0">
                  <p className="text-sm font-medium text-foreground">App requests</p>
                  <p className="text-xs text-muted-foreground">
                    Approve or deny apps that ask for a key.
                  </p>
                </div>
                <Button asChild size="sm" variant="outline">
                  <Link href="/grant">Review requests</Link>
                </Button>
              </li>
            </ul>
            <TechnicalDetails className="mt-4">
              <div className="space-y-2 rounded-lg bg-muted/50 p-3">
                <p>
                  An app asks for its own key with{" "}
                  <code className="text-foreground">openvault grant request --client Name</code>.
                </p>
                <p>
                  Agents read keys and website passwords with{" "}
                  <code className="text-foreground">openvault secret get</code>. Payment cards are
                  never handed out this way.
                </p>
                <p>The Vault page shows which provider answers each request.</p>
              </div>
            </TechnicalDetails>
          </div>
        </section>
      )}
    </PageContainer>
  );
}
