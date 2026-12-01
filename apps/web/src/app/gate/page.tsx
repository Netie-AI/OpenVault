"use client";

import { useRef, useState, type ReactNode } from "react";
import Link from "next/link";
import { apiPost, isApiError } from "@/lib/api/client";
import { adminRequiredMessage } from "@/keys/errors";
import { fetchVaultStatus } from "@/lib/api/secrets";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { PageContainer } from "@/components/ui/PageContainer";
import { PageHeader } from "@/components/ui/PageHeader";
import { Select } from "@/components/ui/select";
import { WarningCallout } from "@/components/ui/WarningCallout";
import { cn } from "@/lib/utils";

/** Actions the gate API accepts. Mirrors OpenMW GateAction. */
const GATE_ACTIONS = ["deploy", "leave", "run", "retrieve", "connect"] as const;
type GateAction = (typeof GATE_ACTIONS)[number];

const ACTION_LABEL: Record<GateAction, string> = {
  deploy: "Deploy an app",
  leave: "Send work off this computer",
  run: "Run a task on this computer",
  retrieve: "Fetch something from the vault",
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

/** Backend reason strings (ship/gate.py and the firewall) in plain words. */
function plainReason(reason: string): string {
  const r = reason.trim();
  if (r === "gate open") return "Nothing is blocking this.";
  if (r === "no enabled keys in OpenVault") {
    return "You have no keys turned on. Add one on the Keys page.";
  }
  if (r.startsWith("need one of providers:")) {
    const ids = r
      .slice("need one of providers:".length)
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    return `This needs a key from ${joinOr(ids.map(providerName))}. Add one on the Keys page.`;
  }
  if (r.startsWith("vault is sealed")) return "Your vault is locked. Open it first.";
  if (r === "deploy/leave blocked: vault not ready") return "Your vault is not ready for this yet.";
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
      return "OpenVault only allows this on the computer it runs on. Open the console there.";
    }
    if (err.kind === "http" && typeof err.detail === "string" && err.detail.trim()) {
      return `OpenVault said: ${err.detail.trim()}`;
    }
  }
  return "Something went wrong. Try again.";
}

type Tone = "success" | "danger" | "warning" | "neutral";

const TONE: Record<Tone, { box: string; dot: string }> = {
  success: { box: "border-success-border bg-success-bg text-success", dot: "bg-success" },
  danger: { box: "border-danger-border bg-danger-bg text-danger", dot: "bg-danger" },
  warning: { box: "border-warning-border bg-warning-bg text-warning", dot: "bg-warning" },
  neutral: { box: "border-border bg-muted/40 text-muted-foreground", dot: "bg-muted-foreground/60" },
};

function StatusBadge({ tone, children }: { tone: Tone; children: ReactNode }) {
  return (
    <span
      className={cn(
        "inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs font-medium",
        TONE[tone].box,
      )}
    >
      <span aria-hidden className={cn("size-1.5 shrink-0 rounded-full", TONE[tone].dot)} />
      {children}
    </span>
  );
}

function Tile({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex items-center justify-between gap-3 rounded-xl border border-border bg-background/40 p-3 sm:block">
      <p className="text-xs text-muted-foreground sm:mb-2">{label}</p>
      {children}
    </div>
  );
}

/** The check is user-triggered. It never fires on mount. */
export default function GatePage() {
  const [action, setAction] = useState<GateAction>("deploy");
  const [checked, setChecked] = useState<Checked | null>(null);
  const [error, setError] = useState<string | null>(null);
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
      setChecked({ action: asked, result, sealed });
    } catch (e) {
      if (mine !== seq.current) return;
      setChecked(null);
      setError(describeError(e));
    } finally {
      if (mine === seq.current) setBusy(false);
    }
  }

  const result = checked?.result;
  const reasons = (result?.reasons ?? []).map(plainReason);
  const providers = (result?.locate?.providers ?? []).map(providerName);
  const required = (result?.required_providers ?? []).map(providerName);
  const firewallReasons = result?.firewall?.reasons ?? [];
  const blocked = result?.allowed === false;

  return (
    <PageContainer>
      <PageHeader
        title="Gate"
        description="Check whether OpenVault would let an app use your keys for a task. Pick what the app wants to do, then press Check access."
      />

      <div className="max-w-3xl space-y-6">
        <div data-glass className="rounded-2xl border border-border bg-card p-5">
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
              {busy ? "Checking…" : "Check access"}
            </Button>
          </div>
          <p className="mt-3 text-xs text-muted-foreground">
            This only asks. Nothing runs and no key leaves the vault.
          </p>
        </div>

        {error && (
          <WarningCallout tone="danger" title="Could not check access" description={error} />
        )}

        {!checked && !error && (
          <p className="text-sm text-muted-foreground">
            {busy
              ? "Checking…"
              : "No check yet. Pick what the app wants to do and press Check access."}
          </p>
        )}

        {checked && result && (
          <div data-glass className="space-y-5 rounded-2xl border border-border bg-card p-5">
            <div>
              <p className="text-xs text-muted-foreground">Result for</p>
              <h2 className="text-base font-semibold text-foreground">
                {ACTION_LABEL[checked.action]}
              </h2>
            </div>

            <div className="grid gap-2 sm:grid-cols-3 sm:gap-3">
              <Tile label="Result">
                {result.allowed === undefined ? (
                  <StatusBadge tone="neutral">Unknown</StatusBadge>
                ) : result.allowed ? (
                  <StatusBadge tone="success">Allowed</StatusBadge>
                ) : (
                  <StatusBadge tone="danger">Blocked</StatusBadge>
                )}
              </Tile>
              <Tile label="Keys">
                {result.keys_ready === undefined ? (
                  <StatusBadge tone="neutral">Unknown</StatusBadge>
                ) : result.keys_ready ? (
                  <StatusBadge tone="success">Key available</StatusBadge>
                ) : (
                  <StatusBadge tone="warning">No usable key</StatusBadge>
                )}
              </Tile>
              <Tile label="Vault">
                {checked.sealed === null ? (
                  <StatusBadge tone="neutral">Unknown</StatusBadge>
                ) : checked.sealed ? (
                  <StatusBadge tone="warning">Locked</StatusBadge>
                ) : (
                  <StatusBadge tone="success">Open</StatusBadge>
                )}
              </Tile>
            </div>

            <div>
              <h3 className="mb-2 text-sm font-semibold text-foreground">Why</h3>
              {reasons.length === 0 ? (
                <p className="text-sm text-muted-foreground">OpenVault did not give a reason.</p>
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
              {blocked && (
                <div className="mt-3 flex flex-wrap gap-2">
                  {checked.sealed ? (
                    <Button asChild variant="outline" size="sm">
                      <Link href="/keys">Unlock on the Keys page</Link>
                    </Button>
                  ) : (
                    <Button asChild variant="outline" size="sm">
                      <Link href="/keys">Go to Keys</Link>
                    </Button>
                  )}
                </div>
              )}
            </div>

            {(typeof result.locate?.key_count === "number" ||
              providers.length > 0 ||
              required.length > 0) && (
              <div>
                <h3 className="mb-2 text-sm font-semibold text-foreground">What OpenVault found</h3>
                <dl className="grid gap-x-6 gap-y-2 text-sm sm:grid-cols-[max-content_1fr]">
                  {typeof result.locate?.key_count === "number" && (
                    <>
                      <dt className="text-muted-foreground">Keys turned on</dt>
                      <dd className="text-foreground">{result.locate.key_count}</dd>
                    </>
                  )}
                  {providers.length > 0 && (
                    <>
                      <dt className="text-muted-foreground">Your key providers</dt>
                      <dd className="text-foreground">{providers.join(", ")}</dd>
                    </>
                  )}
                  {required.length > 0 && (
                    <>
                      <dt className="text-muted-foreground">Needs a key from one of</dt>
                      <dd className="text-foreground">{required.join(", ")}</dd>
                    </>
                  )}
                </dl>
              </div>
            )}

            <details className="group rounded-xl border border-border bg-background/40 px-4 py-3 text-xs text-muted-foreground">
              <summary className="cursor-pointer select-none font-medium text-foreground/80 hover:text-foreground">
                Technical details
              </summary>
              <dl className="mt-3 grid gap-x-6 gap-y-1.5 sm:grid-cols-[max-content_1fr]">
                <dt>Action sent</dt>
                <dd className="break-all font-mono text-foreground">
                  {result.action ?? checked.action}
                </dd>
                {typeof result.locate?.fallback_hops === "number" && (
                  <>
                    <dt>Backup routes</dt>
                    <dd className="text-foreground">{result.locate.fallback_hops}</dd>
                  </>
                )}
                {result.firewall && (
                  <>
                    <dt>Firewall</dt>
                    <dd className="text-foreground">
                      {result.firewall.allowed === false ? "Blocked" : "Allowed"}
                    </dd>
                  </>
                )}
                {firewallReasons.length > 0 && (
                  <>
                    <dt>Firewall notes</dt>
                    <dd className="break-words font-mono text-foreground">
                      {firewallReasons.join("; ")}
                    </dd>
                  </>
                )}
                {(result.reasons ?? []).length > 0 && (
                  <>
                    <dt>Reasons as sent</dt>
                    <dd className="break-words font-mono text-foreground">
                      {(result.reasons ?? []).join("; ")}
                    </dd>
                  </>
                )}
              </dl>
            </details>
          </div>
        )}
      </div>
    </PageContainer>
  );
}
