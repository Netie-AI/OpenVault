"use client";

/**
 * Deploy plans + CI/CD: thin UI over the existing /api/freebuild*,
 * /api/ship/cicd/plan, /api/ship/aws-plan and /api/ship/github/* routes.
 * Everything here is a plan or a simulated run; nothing on this page puts a
 * site online.
 */

import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import Link from "next/link";
import { Check, Copy, ExternalLink, Loader2, RefreshCw } from "lucide-react";
import { LONG_TIMEOUT_MS, apiFetch, apiGet, apiPost, isApiError } from "@/lib/api/client";
import { adminRequiredMessage, isSignInRefusal } from "@/keys/errors";
import { AdminRequiredNotice } from "@/components/shared/AdminRequiredNotice";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { PageContainer } from "@/components/ui/PageContainer";
import { PageHeader } from "@/components/ui/PageHeader";
import { StatusBadge, type StatusTone } from "@/components/ui/StatusBadge";
import { TechnicalDetails } from "@/components/shared/TechnicalDetails";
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

type Notice = { tone: "success" | "danger"; text: string } | null;

type GitHubStatus = {
  connected?: boolean;
  mode?: string;
  login?: string | null;
  scopes?: string[];
  detail?: string;
};

type GhTask = "connect" | "save" | "remove";

type GhNotice = { tone: "info" | "success" | "danger"; text: string } | null;

const DEFAULT_WORKFLOW_PATH = ".github/workflows/openvault-ship.yml";

function Section({
  id,
  title,
  line,
  actions,
  children,
}: {
  id: string;
  title: string;
  line?: ReactNode;
  actions?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section aria-labelledby={id} className="p-5 sm:p-6">
      <div className="mb-4 flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h2 id={id} className="text-sm font-semibold text-foreground">
            {title}
          </h2>
          {line ? <p className="mt-0.5 text-sm text-muted-foreground">{line}</p> : null}
        </div>
        {actions}
      </div>
      {children}
    </section>
  );
}

/** Always mounted so screen readers hear the change. */
function NoticeLine({ notice }: { notice: Notice | GhNotice }) {
  return (
    <p
      aria-live="polite"
      className={cn(
        "text-sm empty:hidden",
        notice && "mt-3",
        notice?.tone === "danger"
          ? "text-danger"
          : notice?.tone === "info"
            ? "text-muted-foreground"
            : "text-success",
      )}
    >
      {notice?.text ?? ""}
    </p>
  );
}

function Busy({ on, idle, busy }: { on: boolean; idle: string; busy: string }) {
  return (
    <>
      {on ? <Loader2 className="animate-spin" aria-hidden /> : null}
      {on ? busy : idle}
    </>
  );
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

function stepBadge(status?: string): { tone: StatusTone; label: string } {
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
      return { tone: "muted", label: "Not done" };
    default:
      return { tone: "muted", label: "Unknown" };
  }
}

function failingCount(steps?: PlanStep[]): number {
  return (steps ?? []).filter((s) => s.status === "fail").length;
}

function stepsNeedWork(n: number): string {
  return `${n} ${n === 1 ? "step needs" : "steps need"} work`;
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

/** What to do next, said after a sentence that names what failed. */
function whatToDo(e: unknown): string {
  if (isSignInRefusal(e)) return adminRequiredMessage();
  if (isApiError(e)) {
    if (e.kind === "network") return "Check OpenVault is running, then try again.";
    if (e.kind === "timeout") return "It took too long. Try again.";
    if (e.status >= 500) return "Try again.";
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

/** The one badge a plan row shows. Tried / not tried goes in the detail line. */
function planBadge(p: PlanRow): { tone: StatusTone; label: string } | null {
  const failing = failingCount(p.steps);
  if (failing > 0) return { tone: "danger", label: stepsNeedWork(failing) };
  if (p.ready) return { tone: "success", label: "Ready" };
  return null;
}

function CopyButton({ text }: { text: string }) {
  const [state, setState] = useState<"" | "copied" | "failed">("");
  return (
    <Button
      variant="ghost"
      size="sm"
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(text);
          setState("copied");
        } catch {
          setState("failed");
        }
        window.setTimeout(() => setState(""), 2000);
      }}
    >
      {state === "copied" ? <Check aria-hidden /> : <Copy aria-hidden />}
      <span aria-live="polite">
        {state === "copied" ? "Copied" : state === "failed" ? "Copy blocked" : "Copy"}
      </span>
    </Button>
  );
}

function describeError(e: unknown): string {
  if (isApiError(e)) {
    if (e.kind === "network") return "OpenVault is not answering. Check it is running, then try again.";
    if (e.kind === "timeout") return "This took too long. Try again.";
    if (e.status >= 500) return "Something went wrong in OpenVault. Try again.";
    return e.message;
  }
  return e instanceof Error ? e.message : String(e);
}

const linkClass =
  "rounded text-primary underline-offset-4 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40";

/** GitHub sign-in, so OpenVault can add deploy workflows to your repos. Moved here from the Deploy page. */
function GitHubAccount() {
  const [gh, setGh] = useState<GitHubStatus | null>(null);
  const [ghLoading, setGhLoading] = useState(true);
  const [ghTask, setGhTask] = useState<GhTask | null>(null);
  const [ghNotice, setGhNotice] = useState<GhNotice>(null);
  const [ghNeedsAdmin, setGhNeedsAdmin] = useState(false);
  const [ghCommand, setGhCommand] = useState("");
  const [copied, setCopied] = useState(false);
  const [pat, setPat] = useState("");
  const [confirmRemove, setConfirmRemove] = useState(false);
  const [formOpen, setFormOpen] = useState(false);
  const ghBusy = ghTask !== null;
  /** The token action a sign-in should retry. */
  const ghRetryRef = useRef<GhTask | null>(null);

  const loadGitHub = useCallback(async () => {
    setGhLoading(true);
    setGhNotice(null);
    setGhNeedsAdmin(false);
    setConfirmRemove(false);
    try {
      const data = await apiGet<GitHubStatus>("/api/ship/github/status", { timeoutMs: 30_000 });
      setGh(data);
    } catch (e) {
      setGh(null);
      setGhNotice({ tone: "danger", text: `Couldn't check GitHub. ${describeError(e)}` });
    } finally {
      setGhLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadGitHub();
  }, [loadGitHub]);

  async function connectGhCli() {
    setGhTask("connect");
    setGhNotice(null);
    setGhNeedsAdmin(false);
    try {
      const out = await apiPost<{ ok?: boolean; command?: string; error?: string }>(
        "/api/ship/github/connect",
        {},
        { timeoutMs: 60_000 },
      );
      if (out.ok && out.command) {
        setGhCommand(out.command);
        setGhNotice({
          tone: "info",
          text: "Run this in a terminal, sign in to GitHub in the browser, then press Check again.",
        });
      } else {
        setGhCommand("");
        const missing = (out.error || "").toLowerCase().includes("not found");
        setGhNotice({
          tone: "danger",
          text: missing
            ? "The GitHub CLI is not installed. Install it from cli.github.com, or paste a token below."
            : `Couldn't start GitHub sign-in. ${out.error || "Try again."}`,
        });
      }
    } catch (e) {
      setGhNotice({ tone: "danger", text: describeError(e) });
    } finally {
      setGhTask(null);
    }
  }

  async function copyCommand() {
    try {
      await navigator.clipboard.writeText(ghCommand);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    } catch {
      setCopied(false);
      setGhNotice({ tone: "danger", text: "Couldn't copy. Select the command and copy it by hand." });
    }
  }

  function ghActionError(e: unknown, task: GhTask, action: string) {
    if (isApiError(e) && e.status === 401) {
      ghRetryRef.current = task;
      setGhNeedsAdmin(true);
      return;
    }
    if (isApiError(e) && e.status === 403) {
      setGhNotice({
        tone: "danger",
        text: `Couldn't ${action}: the vault is locked. Unlock it in Keys, then try again.`,
      });
      return;
    }
    if (isApiError(e) && e.status === 400) {
      setGhNotice({ tone: "danger", text: `GitHub rejected that token: ${e.message}` });
      return;
    }
    setGhNotice({ tone: "danger", text: `Couldn't ${action}. ${describeError(e)}` });
  }

  async function saveGhPat() {
    if (!pat.trim()) {
      setGhNotice({ tone: "danger", text: "Paste a GitHub token first." });
      return;
    }
    setGhTask("save");
    setGhNotice(null);
    setGhNeedsAdmin(false);
    try {
      const out = await apiPost<GitHubStatus>("/api/ship/github/pat", {
        token: pat.trim(),
        note: "openvault-ui",
      });
      setPat("");
      setGh(out);
      setGhCommand("");
      setGhNotice(
        out.connected
          ? { tone: "success", text: `Saved. Connected as ${out.login || "your account"}.` }
          : { tone: "danger", text: "Saved, but GitHub rejected the token. Check it and try again." },
      );
    } catch (e) {
      ghActionError(e, "save", "save the token");
    } finally {
      setGhTask(null);
    }
  }

  async function clearGhPat() {
    setConfirmRemove(false);
    setGhTask("remove");
    setGhNotice(null);
    setGhNeedsAdmin(false);
    try {
      const out = await apiFetch<GitHubStatus>("/api/ship/github/pat", { method: "DELETE" });
      setGh(out);
      setGhNotice({ tone: "success", text: "Token removed." });
    } catch (e) {
      ghActionError(e, "remove", "remove the token");
    } finally {
      setGhTask(null);
    }
  }

  function afterGhSignIn() {
    setGhNeedsAdmin(false);
    const retry = ghRetryRef.current;
    ghRetryRef.current = null;
    if (retry === "save") void saveGhPat();
    else if (retry === "remove") void clearGhPat();
  }

  const connected = !ghLoading && Boolean(gh?.connected);
  const ghSealed = !gh?.connected && /sealed/i.test(gh?.detail || "");
  const showForm = !ghLoading && !gh?.connected && formOpen;
  const usesPat = connected && gh?.mode === "pat";

  return (
    <div className="mt-5 border-t border-border pt-4">
      <div className="flex flex-wrap items-center gap-2">
        <div className="flex min-w-0 flex-1 items-center gap-2" aria-live="polite">
          <h3 className="shrink-0 text-sm font-medium text-foreground">GitHub account</h3>
          {ghLoading ? (
            <StatusBadge tone="muted">Checking...</StatusBadge>
          ) : gh?.connected ? (
            <StatusBadge tone="success" className="min-w-0 truncate">
              Connected as {gh.login || "your account"}
            </StatusBadge>
          ) : ghSealed ? (
            <StatusBadge tone="warning">Locked</StatusBadge>
          ) : (
            <StatusBadge tone="muted">Not connected</StatusBadge>
          )}
        </div>
        <div className="flex shrink-0 flex-wrap gap-2">
          {!ghLoading && !gh?.connected ? (
            <Button
              variant="outline"
              size="sm"
              aria-expanded={formOpen}
              aria-controls="gh-connect"
              onClick={() => setFormOpen((o) => !o)}
            >
              {formOpen ? "Hide" : "Connect"}
            </Button>
          ) : null}
          {usesPat && !confirmRemove ? (
            <Button variant="outline" size="sm" disabled={ghBusy} onClick={() => setConfirmRemove(true)}>
              {ghTask === "remove" ? <Loader2 className="animate-spin" aria-hidden /> : null}
              {ghTask === "remove" ? "Removing..." : "Remove token"}
            </Button>
          ) : null}
          <Button variant="ghost" size="sm" disabled={ghBusy || ghLoading} onClick={() => void loadGitHub()}>
            Check again
          </Button>
        </div>
      </div>

      {connected ? (
        <p className="mt-1 text-xs text-muted-foreground">
          {gh?.mode === "pat" ? (
            "Uses a saved token."
          ) : gh?.mode === "env" ? (
            "Uses a token from this computer's settings. Remove it there and restart OpenVault to disconnect."
          ) : gh?.mode === "gh_cli" ? (
            <>
              Signed in with the GitHub CLI. To sign out, run{" "}
              <code className="rounded bg-muted px-1 text-foreground">gh auth logout</code>.
            </>
          ) : null}
        </p>
      ) : null}

      {usesPat && confirmRemove ? (
        <div role="group" aria-label="Confirm remove token" className="mt-3 flex flex-wrap items-center gap-2">
          <span className="text-sm text-foreground">Remove the saved token?</span>
          <Button variant="destructive" size="sm" disabled={ghBusy} onClick={() => void clearGhPat()}>
            Remove
          </Button>
          <Button variant="ghost" size="sm" disabled={ghBusy} onClick={() => setConfirmRemove(false)}>
            Cancel
          </Button>
        </div>
      ) : null}

      {!ghLoading && ghSealed ? (
        <p className="mt-2 text-sm text-warning">
          The vault is locked, so the saved token can&apos;t be used. GitHub CLI sign-in still works.{" "}
          <Link href="/vault" className={linkClass}>
            Unlock vault
          </Link>
        </p>
      ) : null}

      {showForm ? (
        <div id="gh-connect" className="mt-4 space-y-4">
          <div>
            <Button variant="outline" disabled={ghBusy} onClick={() => void connectGhCli()}>
              {ghTask === "connect" ? <Loader2 className="animate-spin" aria-hidden /> : null}
              {ghTask === "connect" ? "Starting..." : "Sign in with GitHub CLI"}
            </Button>
            {ghCommand ? (
              <div className="mt-3 flex items-start gap-2 rounded-xl bg-muted/50 p-3">
                <code className="min-w-0 flex-1 break-all font-mono text-xs text-foreground">{ghCommand}</code>
                <Button variant="ghost" size="sm" onClick={() => void copyCommand()}>
                  {copied ? <Check /> : <Copy />}
                  {copied ? "Copied" : "Copy"}
                </Button>
              </div>
            ) : null}
          </div>

          <div className="space-y-2">
            <Label htmlFor="gh-pat">Or paste a GitHub token</Label>
            <div className="flex flex-wrap gap-2 sm:flex-nowrap">
              <Input
                id="gh-pat"
                type="password"
                autoComplete="off"
                value={pat}
                onChange={(e) => setPat(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && pat.trim() && !ghBusy) void saveGhPat();
                }}
                placeholder="github_pat_..."
                disabled={ghBusy}
                aria-describedby="gh-pat-hint"
                className="min-w-0"
              />
              <Button variant="outline" disabled={ghBusy || !pat.trim()} onClick={() => void saveGhPat()}>
                {ghTask === "save" ? <Loader2 className="animate-spin" aria-hidden /> : null}
                {ghTask === "save" ? "Saving..." : "Save token"}
              </Button>
            </div>
            <p id="gh-pat-hint" className="text-xs text-muted-foreground">
              Needs repo and workflow access.{" "}
              <a
                className={linkClass}
                href="https://github.com/settings/tokens?type=beta"
                target="_blank"
                rel="noreferrer"
              >
                Create a token
              </a>
            </p>
          </div>
        </div>
      ) : null}

      {ghNeedsAdmin ? (
        <AdminRequiredNotice
          className="mt-4"
          title="Sign in to change your GitHub token"
          message="Saving or removing a token needs a signed-in browser. GitHub CLI sign-in does not."
          onSignedIn={afterGhSignIn}
        />
      ) : null}
      <NoticeLine notice={ghNotice} />

      {gh ? (
        <TechnicalDetails
          className="mt-3"
          value={{
            mode: gh.mode,
            login: gh.login,
            scopes: gh.scopes,
            detail: gh.detail,
            token_from: gh.mode === "env" ? "GITHUB_TOKEN, GH_TOKEN or OPENVAULT_GITHUB_TOKEN" : undefined,
          }}
        />
      ) : null}
    </div>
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
  const [awsNotice, setAwsNotice] = useState<Notice>(null);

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
      setPlansErr(`Could not load your plans. ${whatToDo(list.reason)}`);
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
    if (!p && needAddress && !h) return "Enter the project folder and web address first.";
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
      const failing = failingCount(out.steps);
      setFormNotice({
        tone: "success",
        text: failing > 0 ? `Plan made. ${stepsNeedWork(failing)}.` : "Plan made. Try it below.",
      });
    } catch (e) {
      setFormNotice({ tone: "danger", text: `Could not make the plan. ${whatToDo(e)}` });
    } finally {
      setBusy("");
    }
  }

  async function loadAws() {
    const h = webAddress.trim();
    if (!h || !isWebAddress(h)) {
      setAwsNotice({ tone: "danger", text: "Enter a full web address above first, such as app.yourdomain.com." });
      return;
    }
    setBusy("aws");
    setAwsNotice(null);
    try {
      const out = await apiPost<AwsPlan>("/api/ship/aws-plan", { hostname: h }, { timeoutMs: 60_000 });
      setAws(out);
    } catch (e) {
      setAwsNotice({ tone: "danger", text: `Could not load the AWS guide. ${whatToDo(e)}` });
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
            ? { tone: "success", text: "Workflow file added to your project." }
            : { tone: "danger", text: "The file was not added. Try again." },
        );
      }
    } catch (e) {
      setCicdNotice({
        tone: "danger",
        text: `Could not ${write ? "add" : "make"} the workflow file. ${whatToDo(e)}`,
      });
    } finally {
      setBusy("");
    }
  }

  async function tryPlan(id: string) {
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
      const failing = failingCount(out.steps);
      setRowNotice({
        id,
        text: failing > 0 ? `Tried. ${stepsNeedWork(failing)}.` : "Tried. Every step passed.",
      });
    } catch (e) {
      setRowNotice({
        id,
        text:
          isApiError(e) && e.status === 404
            ? "This plan no longer exists. Press Refresh."
            : `Could not try the plan. ${whatToDo(e)}`,
      });
    } finally {
      setBusy("");
    }
  }

  const anyBusy = busy !== "";
  const practiceMode = status?.effective === "simulate" || status?.mode === "simulate";
  const workflowPath = cicd?.written || DEFAULT_WORKFLOW_PATH;
  const existing = cicd?.workflow_paths ?? [];

  return (
    <PageContainer>
      <PageHeader
        title="Deploy plans"
        description="Plan a deploy and try it without going online."
        actions={
          status ? (
            practiceMode ? (
              <StatusBadge tone="info">Practice mode</StatusBadge>
            ) : (
              <StatusBadge tone="success">Connected</StatusBadge>
            )
          ) : null
        }
      />

      <div data-glass className="divide-y divide-border rounded-2xl border border-border bg-card">
        <Section id="cicd-project" title="Project">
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
                  setCicdNotice(null);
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
                  // The workflow and AWS guide shown were made for the old address.
                  setCicd(null);
                  setCicdNotice(null);
                  setConfirmWrite(false);
                  setAws(null);
                  setAwsNotice(null);
                }}
                placeholder="app.yourdomain.com"
                disabled={anyBusy}
              />
            </div>
          </div>
          <div className="mt-4">
            <Button disabled={anyBusy} onClick={() => void makePlan()}>
              <Busy on={busy === "plan"} idle="Make plan" busy="Making..." />
            </Button>
          </div>
          <NoticeLine notice={formNotice} />
          {status ? <TechnicalDetails className="mt-4" value={status} /> : null}
        </Section>

        <Section
          id="cicd-plans"
          title="Plans"
          actions={
            <Button variant="ghost" size="sm" disabled={plansLoading || anyBusy} onClick={() => void refresh()}>
              <RefreshCw className={cn(plansLoading && "animate-spin")} aria-hidden />
              {plansLoading ? "Refreshing..." : "Refresh"}
            </Button>
          }
        >
          {plansErr ? (
            <p className="mb-3 text-sm text-danger" role="alert">
              {plansErr}
            </p>
          ) : null}
          {plansLoading && plans.length === 0 ? (
            <p className="flex items-center gap-2 text-sm text-muted-foreground" role="status">
              <Loader2 className="size-3.5 animate-spin" aria-hidden />
              Loading...
            </p>
          ) : plans.length === 0 && !plansErr ? (
            <p className="text-sm text-muted-foreground">No plans yet.</p>
          ) : (
            <ul className="divide-y divide-border rounded-xl border border-border">
              {plans.map((p) => {
                const id = String(p.ship_id || "");
                const open = openId === id;
                const running = busy === `run:${id}`;
                const created = when(p.created_at);
                const folder = folderName(p.project_path);
                const sub = [folder, created, p.executed ? "Tried" : "Not tried"].filter(Boolean).join(" · ");
                const badge = planBadge(p);
                const stepsId = `plan-steps-${id}`;
                return (
                  <li key={id || JSON.stringify(p)} className="p-3 sm:p-4">
                    <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
                      <div className="flex min-w-0 flex-1 items-center gap-2">
                        <p className="min-w-0 truncate text-sm font-medium text-foreground">
                          {p.subdomain || folder || "Untitled plan"}
                        </p>
                        {badge ? (
                          <StatusBadge tone={badge.tone} className="shrink-0">
                            {badge.label}
                          </StatusBadge>
                        ) : null}
                      </div>
                      {id ? (
                        <div className="flex shrink-0 flex-wrap gap-2">
                          <Button
                            variant="ghost"
                            size="sm"
                            onClick={() => setOpenId(open ? "" : id)}
                            aria-expanded={open}
                            aria-controls={stepsId}
                          >
                            {open ? "Hide steps" : "Show steps"}
                          </Button>
                          <Button variant="outline" size="sm" disabled={anyBusy} onClick={() => void tryPlan(id)}>
                            <Busy on={running} idle="Try plan" busy="Trying..." />
                          </Button>
                        </div>
                      ) : null}
                    </div>
                    <p className="mt-0.5 truncate text-xs text-muted-foreground">{sub}</p>

                    <p aria-live="polite" className="text-sm text-foreground empty:hidden [&:not(:empty)]:mt-2">
                      {rowNotice?.id === id ? rowNotice.text : ""}
                    </p>

                    {open ? (
                      <div id={stepsId} className="mt-3">
                        <ol className="divide-y divide-border rounded-lg border border-border bg-background/50">
                          {(p.steps ?? []).map((s, i) => {
                            const badge = stepBadge(s.status);
                            const hint = s.status === "fail" ? PLAN_STEP_FAIL_HINT[s.id || ""] : "";
                            return (
                              <li key={`${s.id}-${i}`} className="flex items-start justify-between gap-3 px-3 py-2.5">
                                <div className="min-w-0">
                                  <p className="text-sm text-foreground">
                                    {PLAN_STEP_TITLE[s.id || ""] || s.title || s.id}
                                  </p>
                                  {hint ? <p className="mt-0.5 text-xs text-muted-foreground">{hint}</p> : null}
                                </div>
                                <StatusBadge tone={badge.tone}>{badge.label}</StatusBadge>
                              </li>
                            );
                          })}
                        </ol>
                        <TechnicalDetails
                          className="mt-2"
                          rows={[["Plan id", id]]}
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
        </Section>

        <Section id="cicd-github" title="GitHub deploys" line="Get a workflow file that deploys on each push.">
          <Button variant="outline" disabled={anyBusy} onClick={() => void loadWorkflow(false)}>
            <Busy on={busy === "workflow"} idle={cicd ? "Reload file" : "Get file"} busy="Loading..." />
          </Button>
          <NoticeLine notice={cicdNotice} />

          {cicd ? (
            <div className="mt-4 space-y-3">
              <p className="text-sm text-muted-foreground">
                {existing.length > 0
                  ? `Already in your project: ${existing.join(", ")}. Check them before adding another.`
                  : "Your project has no workflow yet."}
              </p>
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
                  <div
                    role="group"
                    aria-label="Confirm add file"
                    className="rounded-xl border border-warning-border bg-warning-bg/40 p-3"
                  >
                    <p className="text-sm text-foreground">
                      Add {DEFAULT_WORKFLOW_PATH} to {folderName(path) || "your project"}? A file with that name is
                      replaced.
                    </p>
                    <div className="mt-3 flex flex-wrap gap-2">
                      <Button size="sm" disabled={anyBusy} onClick={() => void loadWorkflow(true)}>
                        <Busy on={busy === "write"} idle="Add file" busy="Adding..." />
                      </Button>
                      <Button size="sm" variant="ghost" disabled={anyBusy} onClick={() => setConfirmWrite(false)}>
                        Cancel
                      </Button>
                    </div>
                  </div>
                ) : (
                  <Button variant="outline" size="sm" disabled={anyBusy} onClick={() => setConfirmWrite(true)}>
                    Add to project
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
          <GitHubAccount />
        </Section>

        <Section id="cicd-aws" title="AWS hosting" line="A setup guide only. Nothing is created.">
          <Button
            variant="outline"
            disabled={anyBusy}
            onClick={() => (aws ? setAws(null) : void loadAws())}
            aria-expanded={aws !== null}
            aria-controls="cicd-aws-guide"
          >
            <Busy on={busy === "aws"} idle={aws ? "Hide guide" : "Show guide"} busy="Loading..." />
          </Button>
          <NoticeLine notice={awsNotice} />

          {aws ? (
            <div id="cicd-aws-guide" className="mt-4">
              {aws.hostname || webAddress.trim() ? (
                <p className="mb-3 break-all text-sm text-muted-foreground">For {aws.hostname || webAddress.trim()}</p>
              ) : null}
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
                        {r.role || r.estimated_usd_hint ? (
                          <p className="mt-0.5 text-xs text-muted-foreground">
                            {[r.role, r.estimated_usd_hint ? `Cost: ${r.estimated_usd_hint}` : ""]
                              .filter(Boolean)
                              .join(" · ")}
                          </p>
                        ) : null}
                      </div>
                      {r.register_or_console ? (
                        <Button asChild variant="ghost" size="sm">
                          <a href={r.register_or_console} target="_blank" rel="noreferrer">
                            Open AWS
                            <ExternalLink aria-hidden />
                            <span className="sr-only">(opens in a new tab)</span>
                          </a>
                        </Button>
                      ) : null}
                    </li>
                  ))}
                </ul>
              ) : null}
              <TechnicalDetails className="mt-3" value={aws} />
            </div>
          ) : null}
        </Section>
      </div>
    </PageContainer>
  );
}
