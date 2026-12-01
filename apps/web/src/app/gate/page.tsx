"use client";

import { useRef, useState } from "react";
import Link from "next/link";
import { apiPost, isApiError } from "@/lib/api/client";
import { adminRequiredMessage } from "@/keys/errors";
import { fetchVaultStatus } from "@/lib/api/secrets";
import { AdminRequiredNotice } from "@/components/shared/AdminRequiredNotice";
import { TechnicalDetails } from "@/components/shared/TechnicalDetails";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { PageContainer } from "@/components/ui/PageContainer";
import { PageHeader } from "@/components/ui/PageHeader";
import { Select } from "@/components/ui/select";
import { StatusBadge } from "@/components/ui/StatusBadge";

/** Actions the gate API accepts. Mirrors OpenMW GateAction. */
const GATE_ACTIONS = ["deploy", "leave", "run", "retrieve", "connect"] as const;
type GateAction = (typeof GATE_ACTIONS)[number];

const ACTION_LABEL: Record<GateAction, string> = {
  deploy: "Deploy an app",
  leave: "Send work off this computer",
  run: "Run a task here",
  retrieve: "Read from the vault",
  connect: "Connect another app",
};

type GateCheckResult = {
  allowed?: boolean;
  action?: string;
  reasons?: string[];
  keys_ready?: boolean;
  locate?: {
    sealed?: boolean;
    key_count?: number;
    providers?: string[];
    project_path?: string;
    destination?: string;
    fallback_hops?: number;
  };
  required_providers?: string[];
  firewall?: { allowed?: boolean; reasons?: string[] };
};

type Checked = {
  action: GateAction;
  result: GateCheckResult;
  /** null when neither the gate nor /api/vault/status said. */
  sealed: boolean | null;
};

const PROVIDER_NAME: Record<string, string> = {
  anthropic: "Anthropic",
  cerebras: "Cerebras",
  cortex: "Cortex",
  custom: "Custom",
  deepseek: "DeepSeek",
  fireworks: "Fireworks",
  github_models: "GitHub Models",
  google: "Google",
  groq: "Groq",
  huggingface: "Hugging Face",
  litellm: "LiteLLM",
  mistral: "Mistral",
  nvidia: "NVIDIA",
  ollama: "Ollama",
  openai: "OpenAI",
  openrouter: "OpenRouter",
  perplexity: "Perplexity",
  replicate: "Replicate",
  together: "Together",
  xai: "xAI",
};

function providerName(id: string): string {
  const known = PROVIDER_NAME[id.toLowerCase()];
  if (known) return known;
  return id
    .split(/[_\s-]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");
}

/** "A, B or C" */
function joinOr(items: string[]): string {
  if (items.length <= 1) return items.join("");
  return `${items.slice(0, -1).join(", ")} or ${items[items.length - 1]}`;
}

const NEED_PROVIDERS = "need one of providers:";

/** Backend reason strings (ship/gate.py and the firewall) in plain words. */
function plainReason(reason: string): string {
  const r = reason.trim();
  if (r === "gate open") return "Nothing is blocking this.";
  if (r === "no enabled keys in OpenVault") {
    return "No keys are turned on. Add one on the Keys page.";
  }
  if (r.startsWith(NEED_PROVIDERS)) {
    const ids = r
      .slice(NEED_PROVIDERS.length)
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    return `This needs a key from ${joinOr(ids.map(providerName))}. Add one on the Keys page.`;
  }
  if (r.startsWith("vault is sealed")) return "Your vault is locked. Unlock it first.";
  if (r === "deploy/leave blocked: vault not ready") return "Your vault is not ready for this.";
  if (/bypass/i.test(r)) return "Skipping the safety check is never allowed.";
  if (r.startsWith("unknown action")) return "OpenVault does not know this kind of task.";
  return r;
}

function describeError(err: unknown): string {
  if (isApiError(err)) {
    if (err.kind === "network" || err.kind === "timeout") {
      return "OpenVault is not answering. Make sure it is running, then try again.";
    }
    if (err.status === 401) return adminRequiredMessage();
    if (err.status === 403) {
      return "This only works on the computer OpenVault runs on. Open the console there.";
    }
    if (err.kind === "http" && typeof err.detail === "string" && err.detail.trim()) {
      return `OpenVault said: ${err.detail.trim()}`;
    }
  }
  return "Something went wrong. Try again.";
}

/** The check is user-triggered. It never fires on mount. */
export default function GatePage() {
  const [action, setAction] = useState<GateAction>("deploy");
  const [checked, setChecked] = useState<Checked | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [signIn, setSignIn] = useState(false);
  const [busy, setBusy] = useState(false);
  // Only the latest check may write state; a slow answer for an older pick is dropped.
  const seq = useRef(0);

  function pickAction(next: GateAction) {
    seq.current += 1;
    setAction(next);
    setChecked(null);
    setError(null);
    setBusy(false);
  }

  async function runCheck() {
    const mine = ++seq.current;
    const asked = action;
    setBusy(true);
    setError(null);
    try {
      const [result, status] = await Promise.all([
        apiPost<GateCheckResult>("/api/gate/check", { action: asked, bypass: false }),
        // Lock state is not in every gate answer; the status route always has it.
        fetchVaultStatus().catch(() => null),
      ]);
      if (mine !== seq.current) return;
      const fromGate = result.locate?.sealed;
      const sealed =
        typeof fromGate === "boolean"
          ? fromGate
          : typeof status?.sealed === "boolean"
            ? status.sealed
            : null;
      setSignIn(false);
      setChecked({ action: asked, result, sealed });
    } catch (e) {
      if (mine !== seq.current) return;
      setChecked(null);
      setSignIn(isApiError(e) && e.status === 401);
      setError(describeError(e));
    } finally {
      if (mine === seq.current) setBusy(false);
    }
  }

  const result = checked?.result;
  const rawReasons = result?.reasons ?? [];
  const reasons = rawReasons.map(plainReason);
  const providers = (result?.locate?.providers ?? []).map(providerName);
  const required = (result?.required_providers ?? []).map(providerName);
  // The "need one of providers" reason already names them; say it once.
  const showRequired = required.length > 0 && !rawReasons.some((r) => r.trim().startsWith(NEED_PROVIDERS));
  const firewallReasons = result?.firewall?.reasons ?? [];
  const blocked = result?.allowed === false;
  const keyCount = result?.locate?.key_count;

  return (
    <PageContainer>
      <PageHeader title="Gate" description="Check what an app is allowed to do." />

      <div className="max-w-3xl space-y-6">
        {signIn ? (
          <AdminRequiredNotice
            title="Sign in to check access"
            message="Only a signed-in browser can run this check."
            onSignedIn={() => {
              setSignIn(false);
              setError(null);
            }}
          />
        ) : null}

        <section
          data-glass
          aria-labelledby="gate-check-title"
          className="rounded-2xl border border-border bg-card p-5"
        >
          <h2 id="gate-check-title" className="sr-only">
            Check access
          </h2>
          <div className="flex flex-col gap-3 sm:flex-row sm:items-end">
            <div className="min-w-0 flex-1 space-y-2">
              <Label htmlFor="gate-action">What the app wants to do</Label>
              <Select
                id="gate-action"
                value={action}
                onChange={(e) => pickAction(e.target.value as GateAction)}
                className="h-10 rounded-xl text-sm"
              >
                {GATE_ACTIONS.map((a) => (
                  <option key={a} value={a}>
                    {ACTION_LABEL[a]}
                  </option>
                ))}
              </Select>
            </div>
            <Button disabled={busy} onClick={() => void runCheck()} className="sm:w-auto">
              {busy ? "Checking..." : "Check"}
            </Button>
          </div>
          <p className="mt-3 text-xs text-muted-foreground">Only a check. Nothing runs and no key is used.</p>
        </section>

        <div aria-live="polite" className="space-y-6">
          {/* On a 401 the sign-in box just above already says this. */}
          {error && !signIn ? <p className="text-sm text-danger">{error}</p> : null}

          {checked && result ? (
            <section
              data-glass
              aria-labelledby="gate-result-title"
              className="space-y-5 rounded-2xl border border-border bg-card p-5"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h2 id="gate-result-title" className="text-base font-semibold text-foreground">
                  {ACTION_LABEL[checked.action]}
                </h2>
                {result.allowed === undefined ? (
                  <StatusBadge tone="neutral">Unknown</StatusBadge>
                ) : result.allowed ? (
                  <StatusBadge tone="success">Allowed</StatusBadge>
                ) : (
                  <StatusBadge tone="danger">Blocked</StatusBadge>
                )}
              </div>

              <dl className="flex flex-wrap gap-x-6 gap-y-2 text-sm">
                <div className="flex items-center gap-2">
                  <dt className="text-muted-foreground">Keys</dt>
                  <dd>
                    {result.keys_ready === undefined ? (
                      <StatusBadge tone="neutral">Unknown</StatusBadge>
                    ) : result.keys_ready ? (
                      <StatusBadge tone="success">Ready</StatusBadge>
                    ) : (
                      <StatusBadge tone="warning">None usable</StatusBadge>
                    )}
                  </dd>
                </div>
                <div className="flex items-center gap-2">
                  <dt className="text-muted-foreground">Vault</dt>
                  <dd>
                    {checked.sealed === null ? (
                      <StatusBadge tone="neutral">Unknown</StatusBadge>
                    ) : checked.sealed ? (
                      <StatusBadge tone="warning">Locked</StatusBadge>
                    ) : (
                      <StatusBadge tone="success">Open</StatusBadge>
                    )}
                  </dd>
                </div>
                {typeof keyCount === "number" ? (
                  <div className="flex items-center gap-2">
                    <dt className="text-muted-foreground">Keys turned on</dt>
                    <dd className="text-foreground">{keyCount}</dd>
                  </div>
                ) : null}
              </dl>

              <div>
                <h3 className="mb-2 text-sm font-semibold text-foreground">Why</h3>
                {reasons.length === 0 ? (
                  <p className="text-sm text-muted-foreground">No reason given.</p>
                ) : (
                  <ul className="space-y-1.5 text-sm text-foreground">
                    {reasons.map((r, i) => (
                      <li key={`${i}-${r}`} className="flex gap-2">
                        <span
                          aria-hidden
                          className="mt-2 size-1 shrink-0 rounded-full bg-muted-foreground/60"
                        />
                        <span>{r}</span>
                      </li>
                    ))}
                  </ul>
                )}
                {providers.length > 0 || showRequired ? (
                  <dl className="mt-3 grid gap-x-6 gap-y-1.5 text-sm sm:grid-cols-[max-content_1fr]">
                    {providers.length > 0 ? (
                      <>
                        <dt className="text-muted-foreground">Your providers</dt>
                        <dd className="text-foreground">{providers.join(", ")}</dd>
                      </>
                    ) : null}
                    {showRequired ? (
                      <>
                        <dt className="text-muted-foreground">Needs one of</dt>
                        <dd className="text-foreground">{required.join(", ")}</dd>
                      </>
                    ) : null}
                  </dl>
                ) : null}
                {blocked ? (
                  <Button asChild size="sm" className="mt-4">
                    <Link href="/keys">{checked.sealed ? "Unlock vault" : "Open Keys"}</Link>
                  </Button>
                ) : null}
              </div>

              <TechnicalDetails
                rows={[
                  ["Action sent", result.action ?? checked.action],
                  [
                    "Backup routes",
                    typeof result.locate?.fallback_hops === "number" ? result.locate.fallback_hops : null,
                  ],
                  [
                    "Firewall",
                    result.firewall ? (result.firewall.allowed === false ? "Blocked" : "Allowed") : null,
                  ],
                  ["Firewall notes", firewallReasons.join("; ")],
                  ["Needs a key from", (result.required_providers ?? []).join(", ")],
                  ["Reasons as sent", rawReasons.join("; ")],
                ]}
              />
            </section>
          ) : null}
        </div>
      </div>
    </PageContainer>
  );
}
