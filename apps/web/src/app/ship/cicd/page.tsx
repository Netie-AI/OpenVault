"use client";

/**
 * CI/CD: FreeBuild release plans, the GitHub Actions workflow that ships a
 * project, and the AWS setup guide. Thin UI over /api/freebuild*,
 * /api/ship/cicd/plan and /api/ship/aws-plan. Plans run as simulations here;
 * real publishes go through Ship.
 */

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import {
  Check,
  CircleX,
  Cloud,
  Copy,
  ExternalLink,
  FileCode2,
  FolderOpen,
  ListChecks,
  Loader2,
  Play,
  RefreshCw,
  Rocket,
  Workflow,
} from "lucide-react";
import { LONG_TIMEOUT_MS, apiGet, apiPost } from "@/lib/api/client";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { PageContainer } from "@/components/ui/PageContainer";
import { PageHeader } from "@/components/ui/PageHeader";
import {
  EmptyState,
  Notice,
  Panel,
  StatusBadge,
  StatusBar,
  type Tone,
} from "@/components/ui/Panel";
import { cn } from "@/lib/utils";
import {
  baseName,
  describeShipError,
  fixForError,
  formatWhen,
  stepLabel,
  stepTone,
  type FixLink,
  type ShipStep,
} from "../shipShared";

type Plan = {
  ship_id?: string;
  project_path?: string;
  subdomain?: string;
  action?: string;
  ready?: boolean;
  executed?: boolean;
  created_at?: number;
  steps?: ShipStep[];
  stack?: { framework?: string; primary?: string; signals?: string[] };
};

type FreeBuildStatus = {
  mode?: string;
  effective?: string;
  api_ready?: boolean;
  cli_found?: boolean;
  install_hint?: string;
  honest?: string;
};

type WorkflowPlan = {
  status?: string;
  workflow?: string;
  workflow_paths?: string[];
  written?: string;
  stack?: { signals?: string[] };
};

/** The inputs a workflow preview was built from; Save writes exactly these. */
type WorkflowInputs = { project_path: string; hostname: string; vps_host: string };

type AwsResource = {
  service?: string;
  role?: string;
  register_or_console?: string;
  notes?: string;
  estimated_usd_hint?: string;
};

type AwsPlan = {
  hostname?: string;
  resources?: AwsResource[];
  steps?: string[];
  bill_controls?: string[];
  hetzner_alternative?: string[];
  honest?: string;
};

type Message = { tone: Tone; text: string; fix?: FixLink | null };

const WORKFLOW_FILE = ".github/workflows/openvault-ship.yml";
const OK_STEP = new Set(["pass", "simulated", "skipped"]);

/** A bare hostname: letters, digits and dashes, at least one dot, no scheme. */
function hostnameProblem(raw: string): string {
  const host = raw.trim();
  if (!host) return "Enter the hostname the app will answer on, like app.example.com.";
  if (/^[a-z]+:\/\//i.test(host) || host.includes("/")) {
    return "Enter just the hostname, without https:// or a path.";
  }
  if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/i.test(host)) {
    return "Use a full hostname with a dot, like app.example.com.";
  }
  return "";
}

function planState(p: Plan): { tone: Tone; label: string } {
  const failing = (p.steps ?? []).filter((s) => s.status === "fail").length;
  if (p.executed) {
    return p.ready ? { tone: "info", label: "Simulated" } : { tone: "warn", label: "Simulated, with gaps" };
  }
  if (failing === 0) return { tone: "ok", label: "Ready" };
  return { tone: "warn", label: failing === 1 ? "1 check to fix" : `${failing} checks to fix` };
}

function checksText(p: Plan): string {
  const steps = p.steps ?? [];
  const passed = steps.filter((s) => OK_STEP.has(s.status ?? "")).length;
  return `${passed}/${steps.length}`;
}

function byNewest(a: Plan, b: Plan): number {
  return (b.created_at ?? 0) - (a.created_at ?? 0);
}

export default function ShipCicdPage() {
  const [path, setPath] = useState("");
  const [hostname, setHostname] = useState("");
  const [vpsHost, setVpsHost] = useState("");
  const [formMsg, setFormMsg] = useState<Message | null>(null);
  const [picking, setPicking] = useState(false);

  const [engine, setEngine] = useState<FreeBuildStatus | null>(null);
  const [engineErr, setEngineErr] = useState("");

  const [plans, setPlans] = useState<Plan[] | null>(null);
  const [plansErr, setPlansErr] = useState("");
  const [selectedId, setSelectedId] = useState("");
  const [creating, setCreating] = useState(false);
  const [running, setRunning] = useState("");
  const [planMsg, setPlanMsg] = useState<Message | null>(null);
  const detailRef = useRef<HTMLDivElement | null>(null);

  const [workflow, setWorkflow] = useState<WorkflowPlan | null>(null);
  const [wfInputs, setWfInputs] = useState<WorkflowInputs | null>(null);
  const [wfBusy, setWfBusy] = useState<"generate" | "write" | null>(null);
  const [wfMsg, setWfMsg] = useState<Message | null>(null);
  const [wfCopied, setWfCopied] = useState(false);

  const [aws, setAws] = useState<AwsPlan | null>(null);
  const [awsBusy, setAwsBusy] = useState(false);
  const [awsMsg, setAwsMsg] = useState<Message | null>(null);

  const loadEngine = useCallback(async () => {
    setEngineErr("");
    try {
      setEngine(await apiGet<FreeBuildStatus>("/api/ship/freebuild/status"));
    } catch (e) {
      setEngine(null);
      setEngineErr(describeShipError(e, "Could not read the FreeBuild engine"));
    }
  }, []);

  const loadPlans = useCallback(async () => {
    setPlansErr("");
    try {
      const list = await apiGet<{ ships?: Plan[] }>("/api/freebuild");
      const sorted = [...(list.ships ?? [])].sort(byNewest);
      setPlans(sorted);
      setSelectedId((cur) =>
        cur && sorted.some((p) => p.ship_id === cur) ? cur : (sorted[0]?.ship_id ?? ""),
      );
    } catch (e) {
      setPlans((prev) => prev ?? []);
      setPlansErr(describeShipError(e, "Could not load plans"));
    }
  }, []);

  useEffect(() => {
    void loadEngine();
    void loadPlans();
  }, [loadEngine, loadPlans]);

  useEffect(() => {
    if (!wfCopied) return;
    const t = window.setTimeout(() => setWfCopied(false), 2000);
    return () => window.clearTimeout(t);
  }, [wfCopied]);

  function selectPlan(id: string) {
    setSelectedId(id);
    setPlanMsg(null);
    window.requestAnimationFrame(() =>
      detailRef.current?.scrollIntoView({ behavior: "smooth", block: "nearest" }),
    );
  }

  function upsertPlan(plan: Plan) {
    if (!plan.ship_id) return;
    setPlans((prev) => {
      const rest = (prev ?? []).filter((p) => p.ship_id !== plan.ship_id);
      return [plan, ...rest].sort(byNewest);
    });
  }

  async function pickFolder() {
    setPicking(true);
    setFormMsg(null);
    try {
      const data = await apiPost<{ ok?: boolean; path?: string; error?: string | null }>(
        "/api/ship/pick-folder",
        undefined,
        { timeoutMs: LONG_TIMEOUT_MS },
      );
      if (data.ok && data.path) {
        setPath(data.path);
      } else if (data.error && data.error !== "cancelled") {
        setFormMsg({
          tone: "error",
          text: `The folder picker did not open (${data.error}). Paste the path instead.`,
        });
      }
    } catch (e) {
      setFormMsg({ tone: "error", text: describeShipError(e, "The folder picker did not open") });
    } finally {
      setPicking(false);
    }
  }

  /** Every action here needs a project folder; the plan and AWS guide also need a hostname. */
  function checkForm(needHost: boolean): boolean {
    if (!path.trim()) {
      setFormMsg({ tone: "error", text: "Choose the project folder first." });
      return false;
    }
    if (needHost) {
      const problem = hostnameProblem(hostname);
      if (problem) {
        setFormMsg({ tone: "error", text: problem });
        return false;
      }
    }
    setFormMsg(null);
    return true;
  }

  async function makePlan() {
    if (!checkForm(true)) return;
    setCreating(true);
    setPlanMsg(null);
    try {
      const plan = await apiPost<Plan>(
        "/api/freebuild/plan",
        {
          project_path: path.trim(),
          subdomain: hostname.trim(),
          action: "install",
          simulate: true,
        },
        { timeoutMs: LONG_TIMEOUT_MS },
      );
      upsertPlan(plan);
      if (plan.ship_id) selectPlan(plan.ship_id);
      if (plan.stack?.signals?.includes("path_missing_or_not_dir")) {
        setPlanMsg({
          tone: "warn",
          text: "That folder was not found on this machine, so the checks below fail. Fix the path and create the plan again.",
        });
      } else {
        setPlanMsg({ tone: "ok", text: "Plan created. Review the checks, then run the simulation." });
      }
    } catch (e) {
      setFormMsg({ tone: "error", text: describeShipError(e, "Could not create the plan"), fix: fixForError(e) });
    } finally {
      setCreating(false);
    }
  }

  async function runPlan(id: string) {
    setRunning(id);
    setPlanMsg(null);
    try {
      const plan = await apiPost<Plan>(
        `/api/freebuild/${encodeURIComponent(id)}/execute`,
        { simulate: true },
        { timeoutMs: LONG_TIMEOUT_MS },
      );
      upsertPlan(plan);
      setPlanMsg(
        plan.ready
          ? { tone: "ok", text: "Simulation finished. Every check passed." }
          : {
              tone: "warn",
              text: "Simulation finished, but some checks failed. Fix them and create a new plan.",
            },
      );
    } catch (e) {
      setPlanMsg({ tone: "error", text: describeShipError(e, "Could not run the plan"), fix: fixForError(e) });
    } finally {
      setRunning("");
    }
  }

  async function generateWorkflow(write: boolean) {
    let inputs: WorkflowInputs;
    if (write) {
      // Write what the preview shows, even if the fields were edited since.
      if (!wfInputs) return;
      inputs = wfInputs;
    } else {
      if (!checkForm(false)) return;
      inputs = { project_path: path.trim(), hostname: hostname.trim(), vps_host: vpsHost.trim() };
    }
    setWfBusy(write ? "write" : "generate");
    setWfMsg(null);
    try {
      const out = await apiPost<WorkflowPlan>(
        "/api/ship/cicd/plan",
        { ...inputs, provider: "vps", write },
        { timeoutMs: 60_000 },
      );
      if (!write && out.stack?.signals?.includes("path_missing_or_not_dir")) {
        // The backend still drafts a workflow here, and saving it would create
        // the missing folder, so refuse before a Save button appears.
        setWorkflow(null);
        setWfInputs(null);
        setWfMsg({
          tone: "error",
          text: "That folder was not found on this machine. Check the project folder, then generate again.",
        });
        return;
      }
      setWorkflow(out);
      if (!write) setWfInputs(inputs);
      if (write) {
        setWfMsg(
          out.written
            ? {
                tone: "ok",
                text: `Saved ${WORKFLOW_FILE} in ${baseName(inputs.project_path) || "the project"}. Commit and push it to turn it on.`,
              }
            : { tone: "warn", text: "OpenVault did not report a saved file. Check the project folder." },
        );
      }
    } catch (e) {
      setWfMsg({ tone: "error", text: describeShipError(e, "Could not build the workflow") });
    } finally {
      setWfBusy(null);
    }
  }

  async function copyWorkflow() {
    if (!workflow?.workflow) return;
    try {
      await navigator.clipboard.writeText(workflow.workflow);
      setWfCopied(true);
    } catch {
      setWfMsg({ tone: "warn", text: "Could not copy. Select the text and copy it by hand." });
    }
  }

  async function awsGuide() {
    const problem = hostnameProblem(hostname);
    if (problem) {
      setAwsMsg({ tone: "error", text: problem });
      return;
    }
    setAwsBusy(true);
    setAwsMsg(null);
    try {
      setAws(await apiPost<AwsPlan>("/api/ship/aws-plan", { hostname: hostname.trim() }));
    } catch (e) {
      setAwsMsg({ tone: "error", text: describeShipError(e, "Could not build the AWS guide") });
    } finally {
      setAwsBusy(false);
    }
  }

  const selected = plans?.find((p) => p.ship_id === selectedId) ?? null;
  const simulateOnly = !engine || !engine.api_ready || engine.mode === "simulate";
  const busy = creating || picking;

  return (
    <PageContainer>
      <PageHeader
        title="CI/CD"
        description="Plan a release, check every step, and generate the GitHub workflow that ships it."
        actions={
          <>
            <Button asChild variant="outline">
              <Link href="/ship">
                <Rocket />
                Ship
              </Link>
            </Button>
            <Button disabled={busy} onClick={() => void makePlan()}>
              {creating ? <Loader2 className="animate-spin" /> : <ListChecks />}
              {creating ? "Creating…" : "Create plan"}
            </Button>
          </>
        }
      />

      <div className="max-w-4xl space-y-6">
        {engine === null && !engineErr ? (
          <StatusBar
            testId="cicd-engine"
            icon={<Loader2 className="animate-spin" />}
            title="Checking the FreeBuild engine…"
          />
        ) : engineErr ? (
          <StatusBar
            testId="cicd-engine"
            tone="warn"
            icon={<CircleX />}
            title="Could not read the FreeBuild engine"
            detail={engineErr}
            actions={
              <Button variant="outline" size="sm" onClick={() => void loadEngine()}>
                <RefreshCw />
                Try again
              </Button>
            }
          />
        ) : (
          <StatusBar
            testId="cicd-engine"
            tone={simulateOnly ? "info" : "ok"}
            icon={<Workflow />}
            title={simulateOnly ? "Plans run as simulations" : "FreeBuild engine connected"}
            detail={
              simulateOnly
                ? "Running a plan checks every step and marks it simulated. Nothing is published from here. Real publishes go through Ship."
                : "Plans can run against the connected FreeBuild engine."
            }
            actions={
              <StatusBadge tone={simulateOnly ? "info" : "ok"}>
                {simulateOnly ? "Simulation" : "Live engine"}
              </StatusBadge>
            }
          />
        )}

        <Panel
          title="Project"
          description="Used by the plan, the workflow and the AWS guide."
          actions={
            <Button variant="outline" size="sm" disabled={busy} onClick={() => void pickFolder()}>
              {picking ? <Loader2 className="animate-spin" /> : <FolderOpen />}
              {picking ? "Waiting…" : "Choose folder"}
            </Button>
          }
        >
          <div className="grid gap-4 sm:grid-cols-2">
            <div className="space-y-1.5">
              <Label htmlFor="cicd-path">Project folder</Label>
              <Input
                id="cicd-path"
                className="h-10 rounded-lg font-mono text-xs"
                value={path}
                onChange={(e) => setPath(e.target.value)}
                placeholder="D:\apps\my-site"
                spellCheck={false}
                autoComplete="off"
                disabled={busy}
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="cicd-host">Hostname</Label>
              <Input
                id="cicd-host"
                className="h-10 rounded-lg"
                value={hostname}
                onChange={(e) => setHostname(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") void makePlan();
                }}
                placeholder="app.example.com"
                spellCheck={false}
                autoComplete="off"
                disabled={busy}
              />
            </div>
          </div>
          {formMsg ? (
            <div className="mt-3 flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
              <Notice tone={formMsg.tone}>{formMsg.text}</Notice>
              {formMsg.fix ? (
                <Button asChild variant="outline" size="sm" className="shrink-0">
                  <Link href={formMsg.fix.href}>{formMsg.fix.label}</Link>
                </Button>
              ) : null}
            </div>
          ) : null}
        </Panel>

        <Panel
          title="Plans"
          description="Each plan checks detection, routing, TLS, mail DNS, build and rollback for one hostname."
          flush
          actions={
            <Button variant="ghost" size="sm" disabled={plans === null} onClick={() => void loadPlans()}>
              <RefreshCw className={plans === null ? "animate-spin" : undefined} />
              Refresh
            </Button>
          }
          footer={
            engine ? (
              <details className="w-full text-xs text-muted-foreground">
                <summary className="w-fit cursor-pointer select-none hover:text-foreground">Engine details</summary>
                <div className="mt-2 space-y-1">
                  <p className="font-mono">
                    mode: {engine.mode || "unknown"} · effective: {engine.effective || "unknown"} · api:{" "}
                    {engine.api_ready ? "ready" : "not configured"} · cli: {engine.cli_found ? "found" : "not found"}
                  </p>
                  {engine.honest ? <p>{engine.honest}</p> : null}
                  {engine.install_hint ? <p>{engine.install_hint}</p> : null}
                </div>
              </details>
            ) : undefined
          }
        >
          {plans === null ? (
            <div className="px-6 py-6">
              <Notice className="flex items-center gap-2">
                <Loader2 className="size-3.5 animate-spin" />
                Loading plans…
              </Notice>
            </div>
          ) : plans.length === 0 ? (
            <div className="p-6">
              <EmptyState
                icon={<ListChecks />}
                title={plansErr ? "Could not load plans" : "No plans yet"}
                description={
                  plansErr || "Fill in the project folder and hostname above, then press Create plan."
                }
                action={
                  plansErr ? (
                    <Button variant="outline" size="sm" onClick={() => void loadPlans()}>
                      <RefreshCw />
                      Try again
                    </Button>
                  ) : undefined
                }
              />
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b border-border text-left text-xs text-muted-foreground">
                    <th scope="col" className="py-2.5 pl-4 pr-2 font-medium sm:pl-6">
                      Hostname
                    </th>
                    <th scope="col" className="hidden px-3 py-2.5 font-medium sm:table-cell">
                      Checks
                    </th>
                    <th scope="col" className="px-2 py-2.5 font-medium sm:px-3">
                      Status
                    </th>
                    <th scope="col" className="hidden px-3 py-2.5 font-medium md:table-cell">
                      Created
                    </th>
                    <th scope="col" className="py-2.5 pl-2 pr-4 sm:pr-6">
                      <span className="sr-only">Actions</span>
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border">
                  {plans.map((p) => {
                    const id = p.ship_id ?? "";
                    const st = planState(p);
                    const isSelected = id !== "" && id === selectedId;
                    return (
                      <tr key={id || `${p.project_path}-${p.created_at}`} className={cn(isSelected && "bg-primary/5")}>
                        <td className="w-full max-w-0 py-3 pl-4 pr-2 sm:pl-6">
                          <div className="truncate font-medium text-foreground">{p.subdomain || "No hostname"}</div>
                          <div className="truncate text-xs text-muted-foreground" title={p.project_path}>
                            {baseName(p.project_path) || "No folder"}
                          </div>
                        </td>
                        <td className="hidden whitespace-nowrap px-3 py-3 text-xs tabular-nums text-muted-foreground sm:table-cell">
                          {checksText(p)} passed
                        </td>
                        <td className="px-2 py-3 sm:px-3">
                          <StatusBadge tone={st.tone}>{st.label}</StatusBadge>
                        </td>
                        <td className="hidden whitespace-nowrap px-3 py-3 text-xs text-muted-foreground md:table-cell">
                          {formatWhen(p.created_at)}
                        </td>
                        <td className="py-3 pl-2 pr-4 text-right sm:pr-6">
                          <Button
                            variant={isSelected ? "secondary" : "outline"}
                            size="sm"
                            disabled={!id}
                            onClick={() => selectPlan(id)}
                          >
                            {isSelected ? "Viewing" : "View"}
                          </Button>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </Panel>

        {selected ? (
          <div ref={detailRef}>
            <Panel
              testId="cicd-plan-detail"
              title={`Plan for ${selected.subdomain || "this project"}`}
              description={
                <span className="font-mono text-xs [overflow-wrap:anywhere]">{selected.project_path}</span>
              }
              flush
              actions={
                <Button
                  size="sm"
                  disabled={running !== "" || !selected.ship_id}
                  onClick={() => selected.ship_id && void runPlan(selected.ship_id)}
                >
                  {running === selected.ship_id ? <Loader2 className="animate-spin" /> : <Play />}
                  {running === selected.ship_id
                    ? "Running…"
                    : selected.executed
                      ? "Run simulation again"
                      : "Run simulation"}
                </Button>
              }
              footer={
                planMsg ? (
                  <>
                    <Notice tone={planMsg.tone}>{planMsg.text}</Notice>
                    {planMsg.fix ? (
                      <Button asChild variant="outline" size="sm" className="shrink-0">
                        <Link href={planMsg.fix.href}>{planMsg.fix.label}</Link>
                      </Button>
                    ) : null}
                  </>
                ) : undefined
              }
            >
              {(selected.steps ?? []).length === 0 ? (
                <div className="p-6">
                  <EmptyState title="No checks in this plan" description="Create the plan again to rerun the checks." />
                </div>
              ) : (
                <ol>
                  {(selected.steps ?? []).map((step, index) => (
                    <li
                      key={`${step.id ?? "step"}-${index}`}
                      className="flex flex-col gap-1.5 border-b border-border px-6 py-3 last:border-b-0 sm:flex-row sm:items-start sm:justify-between sm:gap-4"
                    >
                      <div className="min-w-0">
                        <p className="text-sm font-medium text-foreground">
                          <span className="mr-2 tabular-nums text-muted-foreground">{index + 1}</span>
                          {step.title || step.id || "Check"}
                        </p>
                        {step.detail ? (
                          <p className="mt-0.5 text-xs text-muted-foreground [overflow-wrap:anywhere]">
                            {step.detail}
                          </p>
                        ) : null}
                        {step.command ? (
                          <p className="mt-1 font-mono text-[11px] text-muted-foreground [overflow-wrap:anywhere]">
                            {step.command}
                          </p>
                        ) : null}
                      </div>
                      <StatusBadge tone={stepTone(step.status)} className="w-fit">
                        {stepLabel(step.status)}
                      </StatusBadge>
                    </li>
                  ))}
                </ol>
              )}
            </Panel>
          </div>
        ) : null}

        <Panel
          testId="cicd-workflow"
          title="GitHub Actions workflow"
          description="Builds on GitHub on every push to main, then ships to your server over SSH."
          actions={
            <Button size="sm" disabled={wfBusy !== null} onClick={() => void generateWorkflow(false)}>
              {wfBusy === "generate" ? <Loader2 className="animate-spin" /> : <FileCode2 />}
              {wfBusy === "generate" ? "Generating…" : workflow ? "Regenerate" : "Generate"}
            </Button>
          }
          footer={
            workflow?.workflow ? (
              <>
                <p className="min-w-0 text-xs text-muted-foreground [overflow-wrap:anywhere]">
                  Saves as <code className="font-mono text-foreground">{WORKFLOW_FILE}</code> in{" "}
                  <span className="text-foreground" title={wfInputs?.project_path}>
                    {baseName(wfInputs?.project_path) || "the project"}
                  </span>
                  . A file with that name is replaced.
                </p>
                <Button
                  variant="outline"
                  size="sm"
                  className="shrink-0"
                  disabled={wfBusy !== null || !wfInputs}
                  onClick={() => void generateWorkflow(true)}
                >
                  {wfBusy === "write" ? <Loader2 className="animate-spin" /> : null}
                  {wfBusy === "write" ? "Saving…" : "Save to project"}
                </Button>
              </>
            ) : undefined
          }
        >
          <div className="space-y-4">
            <div className="flex flex-col gap-1.5 sm:flex-row sm:items-center sm:justify-between sm:gap-4">
              <div className="min-w-0">
                <Label htmlFor="cicd-vps">Server address</Label>
                <p className="mt-0.5 text-xs text-muted-foreground">
                  Optional. Leave empty to read <code className="font-mono">VPS_HOST</code> from the repo&apos;s
                  secrets.
                </p>
              </div>
              <Input
                id="cicd-vps"
                className="h-9 w-full rounded-lg sm:w-64"
                value={vpsHost}
                onChange={(e) => setVpsHost(e.target.value)}
                placeholder="203.0.113.10"
                spellCheck={false}
                autoComplete="off"
                disabled={wfBusy !== null}
              />
            </div>

            {workflow?.workflow ? (
              <>
                <Notice tone={workflow.status === "present" ? "info" : "neutral"}>
                  {workflow.status === "present" && (workflow.workflow_paths ?? []).length > 0
                    ? `This project already has workflows: ${(workflow.workflow_paths ?? []).join(", ")}.`
                    : "This project has no GitHub workflow yet."}{" "}
                  Add the repository secrets <code className="font-mono">VPS_USER</code> and{" "}
                  <code className="font-mono">VPS_SSH_KEY</code>
                  {wfInputs?.vps_host ? "" : <> and <code className="font-mono">VPS_HOST</code></>} on GitHub.
                </Notice>
                <div className="overflow-hidden rounded-lg border border-border bg-muted/40">
                  <div className="flex items-center justify-between gap-2 border-b border-border py-1 pl-3 pr-1">
                    <span className="truncate font-mono text-xs text-muted-foreground">{WORKFLOW_FILE}</span>
                    <Button variant="ghost" size="sm" onClick={() => void copyWorkflow()}>
                      {wfCopied ? <Check /> : <Copy />}
                      {wfCopied ? "Copied" : "Copy"}
                    </Button>
                  </div>
                  <pre className="max-h-80 overflow-auto p-3 font-mono text-xs leading-relaxed text-foreground">
                    {workflow.workflow}
                  </pre>
                </div>
              </>
            ) : (
              <EmptyState
                icon={<FileCode2 />}
                title="No workflow yet"
                description="Choose the project folder, then press Generate. Nothing is saved until you choose to."
              />
            )}

            {wfMsg ? <Notice tone={wfMsg.tone}>{wfMsg.text}</Notice> : null}
          </div>
        </Panel>

        <Panel
          testId="cicd-aws"
          title="AWS setup guide"
          description="What to create in your AWS account for this hostname, with rough costs. Nothing is created for you."
          flush={Boolean(aws)}
          actions={
            <Button size="sm" disabled={awsBusy} onClick={() => void awsGuide()}>
              {awsBusy ? <Loader2 className="animate-spin" /> : <Cloud />}
              {awsBusy ? "Loading…" : aws ? "Refresh guide" : "Show guide"}
            </Button>
          }
        >
          {aws ? (
            <>
              <div className="overflow-x-auto">
                <table className="w-full text-sm">
                  <thead>
                    <tr className="border-b border-border text-left text-xs text-muted-foreground">
                      <th scope="col" className="py-2.5 pl-4 pr-2 font-medium sm:pl-6">
                        Service
                      </th>
                      <th scope="col" className="px-2 py-2.5 font-medium sm:px-3">
                        Rough cost
                      </th>
                      <th scope="col" className="py-2.5 pl-2 pr-4 sm:pr-6">
                        <span className="sr-only">Console</span>
                      </th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-border">
                    {(aws.resources ?? []).map((r, i) => (
                      <tr key={`${r.service ?? "service"}-${i}`}>
                        <td className="w-full max-w-0 py-3 pl-4 pr-2 sm:pl-6">
                          <div className="font-medium text-foreground">{r.service || "Service"}</div>
                          <div className="text-xs text-muted-foreground">{r.role}</div>
                          {r.notes ? (
                            <div className="mt-0.5 text-[11px] text-muted-foreground [overflow-wrap:anywhere]">
                              {r.notes}
                            </div>
                          ) : null}
                        </td>
                        <td className="px-2 py-3 align-top text-xs text-muted-foreground sm:px-3">
                          {r.estimated_usd_hint || "Varies"}
                        </td>
                        <td className="py-3 pl-2 pr-4 text-right align-top sm:pr-6">
                          {r.register_or_console ? (
                            <Button asChild variant="ghost" size="sm">
                              <a
                                href={r.register_or_console}
                                target="_blank"
                                rel="noreferrer"
                                aria-label={`Open ${r.service || "this service"} in the AWS console`}
                              >
                                <span className="hidden sm:inline">Console</span>
                                <ExternalLink />
                              </a>
                            </Button>
                          ) : null}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              {(aws.steps ?? []).length > 0 ? (
                <div className="px-6 py-4">
                  <p className="text-sm font-medium text-foreground">Steps</p>
                  <ul className="mt-2 space-y-1 text-xs text-muted-foreground">
                    {(aws.steps ?? []).map((s) => (
                      <li key={s} className="[overflow-wrap:anywhere]">
                        {s}
                      </li>
                    ))}
                  </ul>
                </div>
              ) : null}
              <div className="space-y-2 px-6 py-4 text-xs text-muted-foreground">
                {(aws.bill_controls ?? []).length > 0 ? (
                  <details>
                    <summary className="w-fit cursor-pointer select-none hover:text-foreground">
                      Keep the bill under control
                    </summary>
                    <ul className="mt-2 list-disc space-y-1 pl-4">
                      {(aws.bill_controls ?? []).map((s) => (
                        <li key={s}>{s}</li>
                      ))}
                    </ul>
                  </details>
                ) : null}
                {(aws.hetzner_alternative ?? []).length > 0 ? (
                  <details>
                    <summary className="w-fit cursor-pointer select-none hover:text-foreground">
                      Cheaper option: one rented server
                    </summary>
                    <ul className="mt-2 list-disc space-y-1 pl-4">
                      {(aws.hetzner_alternative ?? []).map((s) => (
                        <li key={s} className="[overflow-wrap:anywhere]">
                          {s}
                        </li>
                      ))}
                    </ul>
                  </details>
                ) : null}
                {aws.honest ? <p>{aws.honest}</p> : null}
                {awsMsg ? <Notice tone={awsMsg.tone}>{awsMsg.text}</Notice> : null}
              </div>
            </>
          ) : (
            <div className="space-y-3">
              <EmptyState
                icon={<Cloud />}
                title="No guide yet"
                description="Enter a hostname under Project, then press Show guide."
              />
              {awsMsg ? <Notice tone={awsMsg.tone}>{awsMsg.text}</Notice> : null}
            </div>
          )}
        </Panel>
      </div>
    </PageContainer>
  );
}
