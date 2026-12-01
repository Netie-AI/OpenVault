"use client";

/**
 * Deploy plans + CI/CD — thin UI over the existing /api/freebuild*,
 * /api/ship/cicd/plan and /api/ship/aws-plan routes. Everything here is a plan
 * or a simulated run; nothing on this page puts a site online.
 */

import { useCallback, useEffect, useState, type ReactNode } from "react";
import Link from "next/link";
import { ArrowLeft, Check, Copy, ExternalLink, Loader2, RefreshCw } from "lucide-react";
import { LONG_TIMEOUT_MS, apiGet, apiPost, isApiError } from "@/lib/api/client";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { PageContainer } from "@/components/ui/PageContainer";
import { PageHeader } from "@/components/ui/PageHeader";
import { cn } from "@/lib/utils";

type PlanStep = { id?: string; title?: string; status?: string; detail?: string; command?: string | null };

type PlanRow = {
  ship_id?: string;
  project_path?: string;
  subdomain?: string;
  action?: string;
  steps?: PlanStep[];
  ready?: boolean;
  executed?: boolean;
  created_at?: number;
  adapter?: Record<string, unknown>;
};

type FreeBuildStatus = { mode?: string; effective?: string; [key: string]: unknown };

type CicdPlan = {
  status?: string;
  detected?: string[];
  workflow_paths?: string[];
  workflow?: string;
  suggested_workflow_path?: string;
  written?: string;
  notes?: string[];
  stack?: { signals?: string[] };
  [key: string]: unknown;
};

type AwsPlan = {
  hostname?: string;
  resources?: Array<{
    service?: string;
    role?: string;
    register_or_console?: string;
    notes?: string;
    estimated_usd_hint?: string;
  }>;
  steps?: string[];
  [key: string]: unknown;
};

type Notice = { tone: "success" | "danger" | "info"; text: string } | null;
type Tone = "success" | "danger" | "warning" | "info" | "muted";

const TONE: Record<Tone, string> = {
  success: "border-success-border bg-success-bg text-success",
  danger: "border-danger-border bg-danger-bg text-danger",
  warning: "border-warning-border bg-warning-bg text-warning",
  info: "border-info-border bg-info-bg text-info",
  muted: "border-border bg-muted text-muted-foreground",
};

function Pill({ tone, children }: { tone: Tone; children: ReactNode }) {
  return (
    <span
      className={`inline-flex shrink-0 items-center gap-1.5 rounded-full border px-2 py-0.5 text-[11px] font-medium ${TONE[tone]}`}
    >
      <span aria-hidden className="size-1.5 rounded-full bg-current" />
      {children}
    </span>
  );
}

function TechnicalDetails({ value, className }: { value: unknown; className?: string }) {
  return (
    <details className={cn("text-xs text-muted-foreground", className)}>
      <summary className="cursor-pointer select-none hover:text-foreground">Technical details</summary>
      <pre className="mt-2 max-h-64 overflow-auto whitespace-pre-wrap break-all rounded-lg border border-border bg-background p-3 font-mono text-[11px]">
        {typeof value === "string" ? value : JSON.stringify(value, null, 2)}
      </pre>
    </details>
  );
}

function Card({
  title,
  description,
  actions,
  children,
}: {
  title: string;
  description?: ReactNode;
  actions?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section data-glass className="rounded-2xl border border-border bg-card p-5">
      <div className="mb-4 flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h2 className="text-sm font-semibold text-foreground">{title}</h2>
          {description ? <p className="mt-0.5 text-xs text-muted-foreground">{description}</p> : null}
        </div>
        {actions}
      </div>
      {children}
    </section>
  );
}

function NoticeLine({ notice }: { notice: Notice }) {
  if (!notice) return null;
  const tone =
    notice.tone === "danger" ? "text-danger" : notice.tone === "success" ? "text-success" : "text-muted-foreground";
  return <p className={`mt-3 text-sm ${tone}`}>{notice.text}</p>;
}

const PLAN_STEP_TITLE: Record<string, string> = {
  detect: "Work out the app type",
  subdomain: "Web address",
  tls: "Secure connection (HTTPS)",
  mail: "Email settings for your domain",
  build: "Build",
  apps_services: "Install the app and its services",
  roll: "Undo a bad release",
};

const PLAN_STEP_FAIL_HINT: Record<string, string> = {
  detect: "We could not tell what kind of app this is.",
  subdomain: "Enter a full web address such as app.yourdomain.com.",
  tls: "HTTPS can be planned once the web address is valid.",
  mail: "Email records for this domain are not set up yet.",
  build: "We could not find a build command for this project.",
};

function stepPill(status?: string): { tone: Tone; label: string } {
  switch (status) {
    case "pass":
      return { tone: "success", label: "Done" };
    case "fail":
      return { tone: "danger", label: "Needs work" };
    case "simulated":
      return { tone: "info", label: "Practice only" };
    case "skipped":
      return { tone: "muted", label: "Skipped" };
    case "pending":
      return { tone: "muted", label: "Not done yet" };
    default:
      return { tone: "muted", label: status || "Unknown" };
  }
}

function folderName(p?: string): string {
  if (!p) return "";
  const parts = p.split(/[\\/]+/).filter(Boolean);
  return parts[parts.length - 1] || p;
}

function isAbsolutePath(p: string): boolean {
  return /^[a-zA-Z]:[\\/]/.test(p) || p.startsWith("/") || p.startsWith("\\\\");
}

function isWebAddress(h: string): boolean {
  return /^[a-z0-9-]+(\.[a-z0-9-]+)+$/i.test(h);
}

function describeError(e: unknown): string {
  if (isApiError(e)) {
    if (e.kind === "network") return "OpenVault is not answering. Check it is running, then try again.";
    if (e.kind === "timeout") return "This took too long. Try again.";
    if (e.status >= 500) return `Something went wrong inside OpenVault (error ${e.status}). Try again.`;
    return e.message;
  }
  return e instanceof Error ? e.message : String(e);
}

function when(epochSeconds?: number): string {
  if (!epochSeconds) return "";
  try {
    return new Date(epochSeconds * 1000).toLocaleString(undefined, {
      dateStyle: "medium",
      timeStyle: "short",
    });
  } catch {
    return "";
  }
}

function planBadges(p: PlanRow): Array<{ tone: Tone; label: string }> {
  const failing = (p.steps ?? []).filter((s) => s.status === "fail").length;
  const out: Array<{ tone: Tone; label: string }> = [];
  if (failing > 0) {
    out.push({ tone: "danger", label: `Needs work: ${failing} ${failing === 1 ? "step" : "steps"}` });
  } else if (p.ready) {
    out.push({ tone: "success", label: "Ready" });
  }
  out.push(p.executed ? { tone: "info", label: "Practice run done" } : { tone: "muted", label: "Not tried yet" });
  return out;
}

function CopyButton({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <Button
      variant="ghost"
      size="sm"
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(text);
          setCopied(true);
          window.setTimeout(() => setCopied(false), 1500);
        } catch {
          setCopied(false);
        }
      }}
    >
      {copied ? <Check /> : <Copy />}
      {copied ? "Copied" : "Copy"}
    </Button>
  );
}

export default function ShipCicdPage() {
  const [path, setPath] = useState("");
  const [webAddress, setWebAddress] = useState("");
  const [plans, setPlans] = useState<PlanRow[]>([]);
  const [plansLoading, setPlansLoading] = useState(true);
  const [plansErr, setPlansErr] = useState("");
  const [status, setStatus] = useState<FreeBuildStatus | null>(null);
  const [openId, setOpenId] = useState("");
  const [rowNotice, setRowNotice] = useState<{ id: string; text: string } | null>(null);
  const [formNotice, setFormNotice] = useState<Notice>(null);
  const [busy, setBusy] = useState<"" | "plan" | "aws" | "workflow" | "write" | `run:${string}`>("");

  const [cicd, setCicd] = useState<CicdPlan | null>(null);
  const [cicdNotice, setCicdNotice] = useState<Notice>(null);
  const [confirmWrite, setConfirmWrite] = useState(false);
  const [aws, setAws] = useState<AwsPlan | null>(null);

  const refresh = useCallback(async () => {
    setPlansLoading(true);
    const [list, st] = await Promise.allSettled([
      apiGet<{ ships?: PlanRow[] }>("/api/freebuild"),
      apiGet<FreeBuildStatus>("/api/ship/freebuild/status"),
    ]);
    if (list.status === "fulfilled") {
      const rows = [...(list.value.ships ?? [])].sort(
        (a, b) => (b.created_at ?? 0) - (a.created_at ?? 0),
      );
      setPlans(rows);
      setPlansErr("");
    } else {
      setPlansErr(`Could not load your plans. ${describeError(list.reason)}`);
    }
    if (st.status === "fulfilled") setStatus(st.value);
    setPlansLoading(false);
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  /** Returns an error sentence, or "" when the inputs are usable. */
  function checkInputs(needAddress: boolean): string {
    const p = path.trim();
    const h = webAddress.trim();
    if (!p && needAddress && !h) return "Enter the project folder and the web address first.";
    if (!p) return "Enter the project folder first.";
    if (!isAbsolutePath(p)) return "Enter the full folder path, for example C:\\Users\\you\\my-app.";
    if (needAddress && !h) return "Enter the web address first, for example app.yourdomain.com.";
    if (h && !isWebAddress(h)) return "Enter a full web address such as app.yourdomain.com.";
    return "";
  }

  async function makePlan() {
    const problem = checkInputs(true);
    if (problem) {
      setFormNotice({ tone: "danger", text: problem });
      return;
    }
    setBusy("plan");
    setFormNotice(null);
    try {
      const out = await apiPost<PlanRow>(
        "/api/freebuild/plan",
        {
          project_path: path.trim(),
          subdomain: webAddress.trim(),
          action: "install",
          simulate: true,
        },
        { timeoutMs: LONG_TIMEOUT_MS },
      );
      await refresh();
      if (out.ship_id) setOpenId(out.ship_id);
      const failing = (out.steps ?? []).filter((s) => s.status === "fail").length;
      setFormNotice({
        tone: "success",
        text:
          failing > 0
            ? `Plan made. ${failing} ${failing === 1 ? "step needs" : "steps need"} work; see Your plans below.`
            : "Plan made. See Your plans below, then try a practice run.",
      });
    } catch (e) {
      setFormNotice({ tone: "danger", text: `Could not make the plan. ${describeError(e)}` });
    } finally {
      setBusy("");
    }
  }

  async function awsPlan() {
    const h = webAddress.trim();
    if (!h || !isWebAddress(h)) {
      setFormNotice({ tone: "danger", text: "Enter a full web address such as app.yourdomain.com first." });
      return;
    }
    setBusy("aws");
    setFormNotice(null);
    try {
      const out = await apiPost<AwsPlan>("/api/ship/aws-plan", { hostname: h }, { timeoutMs: 60_000 });
      setAws(out);
    } catch (e) {
      setFormNotice({ tone: "danger", text: `Could not make the AWS guide. ${describeError(e)}` });
    } finally {
      setBusy("");
    }
  }

  async function loadWorkflow(write: boolean) {
    const problem = checkInputs(false);
    if (problem) {
      setCicdNotice({ tone: "danger", text: problem });
      return;
    }
    setBusy(write ? "write" : "workflow");
    setCicdNotice(null);
    try {
      const out = await apiPost<CicdPlan>(
        "/api/ship/cicd/plan",
        { project_path: path.trim(), hostname: webAddress.trim(), write },
        { timeoutMs: 60_000 },
      );
      setConfirmWrite(false);
      if (out.stack?.signals?.includes("path_missing_or_not_dir")) {
        // Never offer to write into a folder that is not there: the backend
        // would create it.
        setCicd(null);
        setCicdNotice({ tone: "danger", text: "We can't find that folder. Check the path and try again." });
        return;
      }
      setCicd(out);
      if (write) {
        setCicdNotice(
          out.written
            ? { tone: "success", text: `Added the workflow file to your project: ${out.written}` }
            : { tone: "danger", text: "The workflow file was not added. Try again." },
        );
      }
    } catch (e) {
      setCicdNotice({
        tone: "danger",
        text: `Could not ${write ? "add" : "make"} the workflow file. ${describeError(e)}`,
      });
    } finally {
      setBusy("");
    }
  }

  async function practiceRun(id: string) {
    setBusy(`run:${id}`);
    setRowNotice(null);
    try {
      const out = await apiPost<PlanRow>(
        `/api/freebuild/${encodeURIComponent(id)}/execute`,
        { simulate: true },
        { timeoutMs: LONG_TIMEOUT_MS },
      );
      setPlans((rows) => rows.map((r) => (r.ship_id === id ? { ...r, ...out } : r)));
      setOpenId(id);
      const failing = (out.steps ?? []).filter((s) => s.status === "fail").length;
      setRowNotice({
        id,
        text:
          failing > 0
            ? `Practice run done. ${failing} ${failing === 1 ? "step needs" : "steps need"} work.`
            : "Practice run done. Every step passed.",
      });
    } catch (e) {
      setRowNotice({
        id,
        text: isApiError(e) && e.status === 404
          ? "This plan no longer exists. Press Refresh."
          : `The practice run did not finish. ${describeError(e)}`,
      });
    } finally {
      setBusy("");
    }
  }

  const anyBusy = busy !== "";
  const practiceMode = status?.effective === "simulate" || status?.mode === "simulate";
  const workflowPath = cicd?.written || ".github/workflows/openvault-ship.yml";
  const existing = cicd?.workflow_paths ?? [];

  return (
    <PageContainer>
      <Link
        href="/ship"
        className="mb-4 inline-flex items-center gap-1.5 text-xs text-muted-foreground hover:text-foreground"
      >
        <ArrowLeft className="size-3.5" />
        Back to Ship
      </Link>
      <PageHeader
        title="Deploy plans"
        description="Make a step-by-step plan for putting a project online, try it as a practice run, and get a GitHub workflow that deploys for you. Nothing goes online from this page."
      />

      <div className="space-y-5">
        <Card
          title="Your project"
          description="Both fields are used by every card on this page."
          actions={
            status ? (
              practiceMode ? (
                <Pill tone="info">Practice mode: plans run only on this computer</Pill>
              ) : (
                <Pill tone="success">Deploy engine connected</Pill>
              )
            ) : null
          }
        >
          <div className="grid gap-4 sm:grid-cols-2">
            <div className="space-y-2">
              <Label htmlFor="cicd-path">Project folder</Label>
              <Input
                id="cicd-path"
                value={path}
                onChange={(e) => {
                  setPath(e.target.value);
                  // The workflow shown was made for the old folder.
                  setCicd(null);
                  setConfirmWrite(false);
                }}
                placeholder="C:\Users\you\my-app"
                disabled={anyBusy}
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor="cicd-host">Web address</Label>
              <Input
                id="cicd-host"
                value={webAddress}
                onChange={(e) => {
                  setWebAddress(e.target.value);
                  // The workflow shown was made for the old address.
                  setCicd(null);
                  setConfirmWrite(false);
                }}
                placeholder="app.yourdomain.com"
                disabled={anyBusy}
              />
            </div>
          </div>
          <div className="mt-4 flex flex-wrap gap-2">
            <Button disabled={anyBusy} onClick={() => void makePlan()}>
              {busy === "plan" ? <Loader2 className="animate-spin" aria-hidden /> : null}
              Make a plan
            </Button>
            <Button
              variant="outline"
              disabled={anyBusy || !webAddress.trim()}
              onClick={() => void awsPlan()}
            >
              {busy === "aws" ? <Loader2 className="animate-spin" aria-hidden /> : null}
              Show AWS setup guide
            </Button>
          </div>
          <NoticeLine notice={formNotice} />
          {status ? <TechnicalDetails className="mt-3" value={status} /> : null}
        </Card>

        <Card
          title="Automatic deploys from GitHub"
          description="Get a GitHub Actions workflow file for this project. You see it here first; nothing is written to your project unless you choose to add it."
        >
          <Button disabled={anyBusy || !path.trim()} onClick={() => void loadWorkflow(false)}>
            {busy === "workflow" ? <Loader2 className="animate-spin" aria-hidden /> : null}
            Get the workflow file
          </Button>
          <NoticeLine notice={cicdNotice} />

          {cicd ? (
            <div className="mt-4 space-y-3">
              {existing.length > 0 ? (
                <p className="text-sm text-foreground">
                  Your project already has these deploy files: {existing.join(", ")}. Check them
                  before adding another.
                </p>
              ) : (
                <p className="text-sm text-foreground">
                  Your project has no deploy workflow yet. This is the file we suggest.
                </p>
              )}
              {cicd.workflow ? (
                <div className="rounded-xl border border-border bg-background">
                  <div className="flex items-center justify-between gap-2 border-b border-border px-3 py-2">
                    <code className="min-w-0 truncate font-mono text-xs text-foreground">{workflowPath}</code>
                    <CopyButton text={cicd.workflow} />
                  </div>
                  <pre className="max-h-80 overflow-auto whitespace-pre-wrap break-all p-3 font-mono text-[11px] text-muted-foreground">
                    {cicd.workflow}
                  </pre>
                </div>
              ) : null}
              {cicd.workflow && !cicd.written ? (
                confirmWrite ? (
                  <div className="rounded-xl border border-warning-border bg-warning-bg/40 p-3">
                    <p className="text-sm text-foreground">
                      This writes .github/workflows/openvault-ship.yml into {folderName(path) || "your project"}.
                      An existing file with that name is replaced.
                    </p>
                    <div className="mt-3 flex flex-wrap gap-2">
                      <Button size="sm" disabled={anyBusy} onClick={() => void loadWorkflow(true)}>
                        {busy === "write" ? <Loader2 className="animate-spin" aria-hidden /> : null}
                        Yes, add the file
                      </Button>
                      <Button size="sm" variant="ghost" disabled={anyBusy} onClick={() => setConfirmWrite(false)}>
                        Cancel
                      </Button>
                    </div>
                  </div>
                ) : (
                  <Button variant="outline" size="sm" disabled={anyBusy} onClick={() => setConfirmWrite(true)}>
                    Add this file to my project
                  </Button>
                )
              ) : null}
              <TechnicalDetails
                value={{
                  status: cicd.status,
                  detected: cicd.detected,
                  workflow_paths: cicd.workflow_paths,
                  written: cicd.written,
                  notes: cicd.notes,
                }}
              />
            </div>
          ) : null}
        </Card>

        <Card
          title="Your plans"
          description="Each plan lists what has to happen for the project to go online."
          actions={
            <Button variant="outline" size="sm" disabled={plansLoading || anyBusy} onClick={() => void refresh()}>
              <RefreshCw className={cn(plansLoading && "animate-spin")} />
              Refresh
            </Button>
          }
        >
          {plansErr ? <p className="mb-3 text-sm text-danger">{plansErr}</p> : null}
          {plansLoading && plans.length === 0 ? (
            <p className="flex items-center gap-2 text-sm text-muted-foreground">
              <Loader2 className="size-3.5 animate-spin" aria-hidden />
              Loading your plans…
            </p>
          ) : plans.length === 0 && !plansErr ? (
            <p className="text-sm text-muted-foreground">
              No plans yet. Enter a project folder and web address above, then press Make a plan.
            </p>
          ) : (
            <ul className="space-y-3">
              {plans.map((p) => {
                const id = String(p.ship_id || "");
                const open = openId === id;
                const running = busy === `run:${id}`;
                const created = when(p.created_at);
                return (
                  <li key={id || JSON.stringify(p)} className="rounded-xl border border-border bg-background/50 p-4">
                    <div className="flex flex-wrap items-start justify-between gap-3">
                      <div className="min-w-0">
                        <p className="break-all text-sm font-medium text-foreground">
                          {p.subdomain || folderName(p.project_path) || "Untitled plan"}
                        </p>
                        <p className="mt-0.5 break-all text-xs text-muted-foreground">
                          {folderName(p.project_path) ? `Folder ${folderName(p.project_path)}` : ""}
                          {created ? `${folderName(p.project_path) ? ", made " : "Made "}${created}` : ""}
                        </p>
                        <div className="mt-2 flex flex-wrap gap-1.5">
                          {planBadges(p).map((b) => (
                            <Pill key={b.label} tone={b.tone}>
                              {b.label}
                            </Pill>
                          ))}
                        </div>
                      </div>
                      {id ? (
                        <div className="flex flex-wrap gap-2">
                          <Button
                            variant="ghost"
                            size="sm"
                            onClick={() => setOpenId(open ? "" : id)}
                            aria-expanded={open}
                          >
                            {open ? "Hide steps" : "Show steps"}
                          </Button>
                          <Button
                            variant="outline"
                            size="sm"
                            disabled={anyBusy}
                            onClick={() => void practiceRun(id)}
                          >
                            {running ? <Loader2 className="animate-spin" aria-hidden /> : null}
                            Do a practice run
                          </Button>
                        </div>
                      ) : null}
                    </div>

                    {rowNotice?.id === id ? (
                      <p className="mt-3 text-sm text-foreground">{rowNotice.text}</p>
                    ) : null}

                    {open ? (
                      <div className="mt-3">
                        <ol className="divide-y divide-border rounded-lg border border-border bg-card">
                          {(p.steps ?? []).map((s, i) => {
                            const pill = stepPill(s.status);
                            const hint = s.status === "fail" ? PLAN_STEP_FAIL_HINT[s.id || ""] : "";
                            return (
                              <li key={`${s.id}-${i}`} className="flex items-start justify-between gap-3 px-3 py-2.5">
                                <div className="min-w-0">
                                  <p className="text-sm text-foreground">
                                    {PLAN_STEP_TITLE[s.id || ""] || s.title || s.id}
                                  </p>
                                  {hint ? <p className="mt-0.5 text-xs text-muted-foreground">{hint}</p> : null}
                                </div>
                                <Pill tone={pill.tone}>{pill.label}</Pill>
                              </li>
                            );
                          })}
                        </ol>
                        <p className="mt-2 text-[11px] text-muted-foreground">Plan id {id}</p>
                        <TechnicalDetails
                          className="mt-2"
                          value={{
                            project_path: p.project_path,
                            subdomain: p.subdomain,
                            action: p.action,
                            steps: p.steps,
                            adapter: p.adapter,
                          }}
                        />
                      </div>
                    ) : null}
                  </li>
                );
              })}
            </ul>
          )}
        </Card>

        {aws ? (
          <Card
            title="AWS setup guide"
            description={`What to set up in AWS to host ${aws.hostname || webAddress.trim()}. This is a guide; nothing is created for you.`}
          >
            {aws.steps?.length ? (
              <ol className="list-decimal space-y-1.5 pl-5 text-sm text-foreground">
                {aws.steps.map((s, i) => (
                  <li key={i}>{s.replace(/^\d+\.\s*/, "")}</li>
                ))}
              </ol>
            ) : null}
            {aws.resources?.length ? (
              <ul className="mt-4 divide-y divide-border rounded-xl border border-border">
                {aws.resources.map((r, i) => (
                  <li key={`${r.service}-${i}`} className="flex flex-wrap items-start justify-between gap-2 px-4 py-3">
                    <div className="min-w-0">
                      <p className="text-sm font-medium text-foreground">{r.service}</p>
                      <p className="mt-0.5 text-xs text-muted-foreground">{r.role}</p>
                      {r.estimated_usd_hint ? (
                        <p className="mt-0.5 text-xs text-muted-foreground">Cost: {r.estimated_usd_hint}</p>
                      ) : null}
                    </div>
                    {r.register_or_console ? (
                      <Button asChild variant="ghost" size="sm">
                        <a href={r.register_or_console} target="_blank" rel="noreferrer">
                          Open in AWS
                          <ExternalLink />
                        </a>
                      </Button>
                    ) : null}
                  </li>
                ))}
              </ul>
            ) : null}
            <TechnicalDetails className="mt-3" value={aws} />
          </Card>
        ) : null}
      </div>
    </PageContainer>
  );
}
