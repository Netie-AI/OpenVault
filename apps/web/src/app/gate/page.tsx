"use client";

/**
 * Gate -- OpenVault is the only allow authority for deploy / leave / run /
 * retrieve / connect. Bypass attempts WARN and deny. The check is
 * user-triggered and never auto-fires on mount: every denied check is audited.
 */

import { useState } from "react";
import Link from "next/link";
import { DoorClosed, DoorOpen, ShieldQuestionMark } from "lucide-react";
import { apiPost } from "@/lib/api/client";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { PageContainer } from "@/components/ui/PageContainer";
import { PageHeader } from "@/components/ui/PageHeader";
import {
  EmptyState,
  Notice,
  Panel,
  PanelRow,
  StatusBadge,
  StatusBar,
} from "@/components/ui/Panel";
import { AdminAccessBar } from "@/app/keys/AdminAccessBar";
import { deniedAdmin, friendlyError, useAdminRetry } from "@/app/system/consoleErrors";

/** Actions the gate API accepts -- mirrors OpenMW GateAction. */
const GATE_ACTIONS = ["deploy", "leave", "run", "retrieve", "connect"] as const;
type GateAction = (typeof GATE_ACTIONS)[number];

const ACTION_COPY: Record<GateAction, { label: string; hint: string }> = {
  deploy: {
    label: "Deploy",
    hint: "Ship a build to a host. Needs an unsealed vault and a cloud provider key.",
  },
  leave: {
    label: "Leave this machine",
    hint: "Send code or data off this machine. Needs an unsealed vault and a cloud provider key.",
  },
  run: { label: "Run locally", hint: "Run work on this machine with a stored key or a local engine." },
  retrieve: { label: "Retrieve a key", hint: "Hand a stored key to an app on this machine." },
  connect: { label: "Connect a peer", hint: "Join the local mesh. No provider key needed." },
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
  firewall?: { allowed?: boolean; level?: string; reasons?: string[]; rules_applied?: string[] };
};

const SELECT =
  "h-8 rounded-lg border border-input bg-background px-2.5 text-xs text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40";

function sentence(text: string): string {
  const t = text.trim();
  return t ? t.charAt(0).toUpperCase() + t.slice(1) : t;
}

function isGateAction(value: string): value is GateAction {
  return (GATE_ACTIONS as readonly string[]).includes(value);
}

export default function GatePage() {
  const [action, setAction] = useState<GateAction>("deploy");
  const [destination, setDestination] = useState("");
  const [projectPath, setProjectPath] = useState("");
  const [providers, setProviders] = useState("");
  const [result, setResult] = useState<GateCheckResult | null>(null);
  const [checked, setChecked] = useState<GateAction | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const { needsAdmin, requestAdmin, onAdminSaved, dismissAdmin } = useAdminRetry();

  async function runCheck() {
    setBusy(true);
    setError(null);
    const required = providers
      .split(/[\s,]+/)
      .map((p) => p.trim().toLowerCase())
      .filter(Boolean);
    try {
      const d = await apiPost<GateCheckResult>("/api/gate/check", {
        action,
        bypass: false,
        ...(destination.trim() ? { destination: destination.trim() } : {}),
        ...(projectPath.trim() ? { project_path: projectPath.trim() } : {}),
        ...(required.length ? { required_providers: required } : {}),
      });
      setResult(d);
      setChecked(action);
    } catch (e) {
      setResult(null);
      if (deniedAdmin(e)) requestAdmin(() => void runCheck());
      setError(friendlyError(e, "The gate check"));
    } finally {
      setBusy(false);
    }
  }

  const reasons = (result?.reasons ?? []).map(sentence).filter(Boolean);
  const sealed = result?.locate?.sealed === true;
  const resultAction: GateAction | null =
    result?.action && isGateAction(result.action) ? result.action : checked;
  const resultLabel = resultAction ? ACTION_COPY[resultAction].label : (result?.action ?? "");
  const firewallReasons = (result?.firewall?.reasons ?? []).map(sentence);
  const required = result?.required_providers ?? [];
  const present = result?.locate?.providers ?? [];
  const stale = result !== null && checked !== action;

  return (
    <PageContainer>
      <PageHeader
        title="Gate"
        description="OpenVault decides whether work may leave this machine. Pick an action and check it. Nothing runs until you press Check."
      />

      {needsAdmin ? (
        <div className="max-w-4xl">
          <AdminAccessBar onSaved={onAdminSaved} onDismiss={dismissAdmin} />
        </div>
      ) : null}

      <div className="max-w-4xl space-y-6">

        <Panel
          title="Check an action"
          description={ACTION_COPY[action].hint}
          actions={
            <>
              <label className="sr-only" htmlFor="gate-action">
                Gate action
              </label>
              <select
                id="gate-action"
                value={action}
                onChange={(e) => {
                  if (isGateAction(e.target.value)) setAction(e.target.value);
                }}
                className={SELECT}
              >
                {GATE_ACTIONS.map((a) => (
                  <option key={a} value={a}>
                    {ACTION_COPY[a].label}
                  </option>
                ))}
              </select>
              <Button size="sm" disabled={busy} onClick={() => void runCheck()}>
                {busy ? "Checking..." : "Run gate check"}
              </Button>
            </>
          }
        >
          <details className="text-xs text-muted-foreground">
            <summary className="cursor-pointer select-none font-medium hover:text-foreground">
              More options
            </summary>
            <div className="mt-3 grid gap-3 sm:grid-cols-3">
              <div className="space-y-1.5">
                <Label htmlFor="gate-destination" className="text-xs">
                  Destination
                </Label>
                <Input
                  id="gate-destination"
                  className="h-9 rounded-lg text-xs"
                  placeholder="example.com"
                  value={destination}
                  onChange={(e) => setDestination(e.target.value)}
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="gate-project" className="text-xs">
                  Project folder
                </Label>
                <Input
                  id="gate-project"
                  className="h-9 rounded-lg text-xs"
                  placeholder="C:\code\my-app"
                  value={projectPath}
                  onChange={(e) => setProjectPath(e.target.value)}
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="gate-providers" className="text-xs">
                  Needs one of these providers
                </Label>
                <Input
                  id="gate-providers"
                  className="h-9 rounded-lg text-xs"
                  placeholder="groq, openai"
                  value={providers}
                  onChange={(e) => setProviders(e.target.value)}
                />
              </div>
            </div>
          </details>
        </Panel>

        {error ? (
          <StatusBar
            tone="error"
            icon={<ShieldQuestionMark />}
            title="Gate check failed"
            detail={error}
            actions={
              <Button size="sm" variant="outline" disabled={busy} onClick={() => void runCheck()}>
                Try again
              </Button>
            }
          />
        ) : null}

        {!result && !error ? (
          <EmptyState
            icon={<ShieldQuestionMark />}
            title="Not run yet"
            description="Pick an action and press Run gate check. The answer shows here."
          />
        ) : null}

        {result ? (
          <>
            <StatusBar
              testId="gate-decision"
              tone={result.allowed ? "ok" : "error"}
              icon={result.allowed ? <DoorOpen /> : <DoorClosed />}
              title={`${resultLabel}: ${result.allowed ? "allowed" : "denied"}`}
              detail={
                stale
                  ? "This answer is for the previous action. Run the check again."
                  : reasons[0] ?? (result.allowed ? "Gate open" : "No reason given")
              }
            />

            {sealed ? (
              <Notice tone="warn">
                The vault is sealed. Unseal it on{" "}
                <Link href="/keys" className="underline underline-offset-2">
                  Keys
                </Link>
                , then run the check again.
              </Notice>
            ) : null}

            <Panel title="Why" flush>
              <PanelRow label="Keys ready" description="At least one enabled key fits this action.">
                <StatusBadge tone={result.keys_ready ? "ok" : "error"}>
                  {result.keys_ready ? "Ready" : "Not ready"}
                </StatusBadge>
              </PanelRow>
              {typeof result.locate?.key_count === "number" ? (
                <PanelRow label="Enabled keys">
                  <span className="text-sm tabular-nums text-foreground">{result.locate.key_count}</span>
                </PanelRow>
              ) : null}
              <PanelRow label="Providers in the vault">
                {present.length ? (
                  <span className="text-right font-mono text-xs text-foreground">{present.join(", ")}</span>
                ) : (
                  <StatusBadge>None</StatusBadge>
                )}
              </PanelRow>
              {required.length ? (
                <PanelRow label="Needs one of" description="Any one of these providers is enough.">
                  <span className="text-right font-mono text-xs text-muted-foreground">
                    {required.join(", ")}
                  </span>
                </PanelRow>
              ) : null}
              {typeof result.locate?.fallback_hops === "number" ? (
                <PanelRow label="Fallback hops" description="Providers FreeRoute can fall back to.">
                  <span className="text-sm tabular-nums text-foreground">{result.locate.fallback_hops}</span>
                </PanelRow>
              ) : null}
              {result.firewall ? (
                <PanelRow
                  label="Firewall"
                  description={firewallReasons.length ? firewallReasons.join(" ") : undefined}
                >
                  <StatusBadge tone={result.firewall.allowed ? "ok" : "error"}>
                    {result.firewall.allowed ? "Allows" : "Blocks"}
                  </StatusBadge>
                </PanelRow>
              ) : null}
              {reasons.length > 1 ? (
                <div className="px-6 py-4">
                  <p className="text-xs font-medium text-muted-foreground">All reasons</p>
                  <ul className="mt-2 list-inside list-disc space-y-1 text-sm text-foreground">
                    {reasons.map((r) => (
                      <li key={r}>{r}</li>
                    ))}
                  </ul>
                </div>
              ) : null}
              {result.firewall?.rules_applied?.length ? (
                <details className="px-6 py-3 text-xs text-muted-foreground">
                  <summary className="cursor-pointer select-none font-medium hover:text-foreground">
                    Details
                  </summary>
                  <p className="mt-2 font-mono">
                    rules: {result.firewall.rules_applied.join(", ")}
                    {result.firewall.level ? ` · level: ${result.firewall.level}` : ""}
                  </p>
                </details>
              ) : null}
            </Panel>
          </>
        ) : null}
      </div>
    </PageContainer>
  );
}
