"use client";

/**
 * One Ship deploy: what happened, each step, and a replay of its log.
 */

import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import Link from "next/link";
import { useParams, useRouter } from "next/navigation";
import {
  ArrowLeft,
  CircleCheck,
  CircleX,
  ExternalLink,
  Loader2,
  RefreshCw,
  Rocket,
  SearchX,
  TriangleAlert,
} from "lucide-react";
import BuildLogPane from "@/components/terminal/BuildLogPane";
import { PageContainer } from "@/components/ui/PageContainer";
import { PageHeader } from "@/components/ui/PageHeader";
import { Button } from "@/components/ui/button";
import { EmptyState, Panel, StatusBadge, StatusBar, type Tone } from "@/components/ui/Panel";
import { LONG_TIMEOUT_MS, apiGet, apiPost, isNotFound } from "@/lib/api/client";
import { buildStreamUrl } from "@/lib/sse/client";
import {
  baseName,
  deployLabel,
  deployTone,
  describeShipError,
  fixForError,
  formatWhen,
  rememberDeploy,
  stepLabel,
  stepTone,
  targetLabel,
  type FixLink,
  type ShipStep,
} from "../../shipShared";

type Deployment = {
  deployment_id?: string;
  target?: string;
  ready?: boolean;
  status?: string;
  public_url?: string;
  project_path?: string;
  hostname?: string;
  github_url?: string;
  mode?: string;
  created_at?: number;
  steps?: ShipStep[];
  blueprint?: { vps_host?: string };
};

type EngineResult = {
  ok?: boolean;
  error?: string;
  deployment?: Deployment;
};

type LoadState = "loading" | "ready" | "missing" | "error";

type Summary = { tone: Tone; icon: ReactNode; title: string; detail: string; fix?: FixLink | null };

function summarize(dep: Deployment): Summary {
  const steps = dep.steps ?? [];
  const failed = steps.find((s) => s.status === "fail");
  const waiting = steps.find((s) => s.id === "host" && s.status === "pending");
  const where = `${targetLabel(dep.target)}${dep.created_at ? ` · ${formatWhen(dep.created_at)}` : ""}`;
  switch (dep.status) {
    case "live":
      return {
        tone: "ok",
        icon: <CircleCheck />,
        title: dep.public_url ? `Live at ${dep.public_url}` : "Live",
        detail: where,
      };
    case "simulated":
      return {
        tone: "info",
        icon: <CircleCheck />,
        title: "Simulated. Nothing was published.",
        detail: `${where}. Pick a real host on Ship to publish.`,
      };
    case "blocked":
      return {
        tone: "warn",
        icon: <TriangleAlert />,
        title: "Blocked before publishing",
        detail: waiting?.detail || "The host step did not run. Finish the host setup on Ship, then deploy again.",
      };
    case "failed":
      return {
        tone: "error",
        icon: <CircleX />,
        title: failed?.title ? `Failed at ${failed.title}` : "Deploy failed",
        detail: failed?.detail || "Check the steps and the log below, fix the cause, then deploy again.",
      };
    default:
      return {
        tone: "neutral",
        icon: <CircleCheck />,
        title: "Planned. Nothing was published yet.",
        detail: where,
      };
  }
}

export default function ShipDeployPage() {
  const params = useParams();
  const router = useRouter();
  const id = String(params?.id || "");
  const [dep, setDep] = useState<Deployment | null>(null);
  const [state, setState] = useState<LoadState>("loading");
  const [err, setErr] = useState("");
  const [redeployBusy, setRedeployBusy] = useState(false);
  const [redeployMsg, setRedeployMsg] = useState<{ text: string; fix: FixLink | null } | null>(null);
  const streamUrl = useMemo(() => (id ? buildStreamUrl(id) : undefined), [id]);

  const load = useCallback(
    async (signal?: { cancelled: boolean }) => {
      if (!id) {
        setState("missing");
        return;
      }
      setState((s) => (s === "ready" ? s : "loading"));
      setErr("");
      try {
        const data = await apiGet<Deployment>(`/api/ship/engine/${encodeURIComponent(id)}`);
        if (signal?.cancelled) return;
        setDep(data);
        setState("ready");
        rememberDeploy(id);
      } catch (e) {
        if (signal?.cancelled) return;
        if (isNotFound(e)) {
          setState("missing");
        } else {
          setErr(describeShipError(e, "Could not load this deploy"));
          setState("error");
        }
      }
    },
    [id],
  );

  useEffect(() => {
    const signal = { cancelled: false };
    void load(signal);
    return () => {
      signal.cancelled = true;
    };
  }, [load]);

  async function deployAgain() {
    if (!dep?.target) return;
    setRedeployBusy(true);
    setRedeployMsg(null);
    try {
      const out = await apiPost<EngineResult>(
        "/api/ship/engine",
        {
          target: dep.target,
          project_path: dep.project_path ?? "",
          github_url: dep.github_url ?? "",
          hostname: dep.hostname ?? "",
          vps_host: dep.blueprint?.vps_host ?? "",
          run_build: false,
        },
        { timeoutMs: LONG_TIMEOUT_MS },
      );
      const nextId = out.deployment?.deployment_id;
      if (nextId) {
        rememberDeploy(nextId);
        router.push(`/ship/deploy/${encodeURIComponent(nextId)}`);
        return;
      }
      setRedeployMsg({
        text:
          out.error === "monthly bill cap exceeded"
            ? "This month's spending cap is used up. Raise it on Ship, then deploy again."
            : out.error
              ? `Deploy refused: ${out.error}.`
              : "Deploy refused. Check the host setup on Ship, then try again.",
        fix: { href: "/ship", label: "Open Ship" },
      });
    } catch (e) {
      setRedeployMsg({ text: describeShipError(e, "Deploy did not start"), fix: fixForError(e) });
    } finally {
      setRedeployBusy(false);
    }
  }

  const summary: Summary | null =
    state === "ready" && dep
      ? redeployMsg
        ? {
            tone: "error",
            icon: <CircleX />,
            title: "Deploy again did not start",
            detail: redeployMsg.text,
            fix: redeployMsg.fix,
          }
        : redeployBusy
          ? {
              tone: "info",
              icon: <Loader2 className="animate-spin" />,
              title: `Deploying to ${targetLabel(dep.target)} again…`,
              detail: "Building and uploading. This can take a few minutes.",
            }
          : summarize(dep)
      : null;

  const title = dep ? `Deploy to ${targetLabel(dep.target)}` : "Deploy";
  const description = dep
    ? `${baseName(dep.project_path) || dep.github_url || "Project"}${dep.hostname ? ` · ${dep.hostname}` : ""}`
    : "Deploy status and log.";

  return (
    <PageContainer>
      <PageHeader
        title={title}
        description={description}
        actions={
          <>
            <Button asChild variant="outline">
              <Link href="/ship">
                <ArrowLeft />
                Ship
              </Link>
            </Button>
            {state === "ready" && dep?.target ? (
              <Button
                variant={dep.public_url ? "outline" : "default"}
                disabled={redeployBusy}
                onClick={() => void deployAgain()}
              >
                {redeployBusy ? <Loader2 className="animate-spin" /> : <Rocket />}
                {redeployBusy ? "Deploying…" : "Deploy again"}
              </Button>
            ) : null}
            {dep?.public_url ? (
              <Button asChild>
                <a href={dep.public_url} target="_blank" rel="noreferrer">
                  Open site
                  <ExternalLink />
                </a>
              </Button>
            ) : null}
          </>
        }
      />

      <div className="max-w-4xl space-y-6">
        {state === "loading" ? (
          <StatusBar
            testId="deploy-status"
            tone="info"
            icon={<Loader2 className="animate-spin" />}
            title="Loading deploy…"
          />
        ) : null}

        {state === "error" ? (
          <StatusBar
            testId="deploy-status"
            tone="error"
            icon={<CircleX />}
            title="Could not load this deploy"
            detail={err}
            actions={
              <Button variant="outline" size="sm" onClick={() => void load()}>
                <RefreshCw />
                Try again
              </Button>
            }
          />
        ) : null}

        {state === "missing" ? (
          <Panel>
            <EmptyState
              icon={<SearchX />}
              title="Deploy not found"
              description="This deploy does not exist on this machine. It may have been removed, or the link is wrong."
              action={
                <Button asChild size="sm">
                  <Link href="/ship">Back to Ship</Link>
                </Button>
              }
            />
          </Panel>
        ) : null}

        {summary ? (
          <StatusBar
            testId="deploy-status"
            tone={summary.tone}
            icon={summary.icon}
            title={<span className="[overflow-wrap:anywhere]">{summary.title}</span>}
            detail={<span className="[overflow-wrap:anywhere]">{summary.detail}</span>}
            actions={
              summary.fix ? (
                <Button asChild variant="outline" size="sm">
                  <Link href={summary.fix.href}>{summary.fix.label}</Link>
                </Button>
              ) : (
                <StatusBadge tone={deployTone(dep?.status)}>{deployLabel(dep?.status)}</StatusBadge>
              )
            }
          />
        ) : null}

        {state === "ready" && dep ? (
          <Panel
            title="Steps"
            description="Each stage of this deploy, in order."
            flush
          >
            {(dep.steps ?? []).length === 0 ? (
              <div className="p-6">
                <EmptyState title="No steps recorded" description="This deploy saved no step results." />
              </div>
            ) : (
              <ol>
                {(dep.steps ?? []).map((step, index) => (
                  <li
                    key={`${step.id ?? "step"}-${index}`}
                    className="flex flex-col gap-1.5 border-b border-border px-6 py-3 last:border-b-0 sm:flex-row sm:items-start sm:justify-between sm:gap-4"
                  >
                    <div className="min-w-0">
                      <p className="text-sm font-medium text-foreground">
                        <span className="mr-2 tabular-nums text-muted-foreground">{index + 1}</span>
                        {step.title || step.id || "Step"}
                      </p>
                      {step.detail ? (
                        <p className="mt-0.5 text-xs text-muted-foreground [overflow-wrap:anywhere]">
                          {step.detail}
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
        ) : null}

        {state !== "missing" && streamUrl ? (
          <Panel title="Log" description="A replay of this deploy's output.">
            <BuildLogPane streamUrl={streamUrl} autoStart height="420px" />
          </Panel>
        ) : null}

        {state === "ready" && dep ? (
          <details className="rounded-xl border border-border bg-card px-6 py-4 text-xs text-muted-foreground">
            <summary className="w-fit cursor-pointer select-none text-sm font-medium text-foreground">
              Details
            </summary>
            <dl className="mt-3 grid gap-x-4 gap-y-2 sm:grid-cols-[9rem_minmax(0,1fr)]">
              <dt>Deploy id</dt>
              <dd className="font-mono text-foreground [overflow-wrap:anywhere]">{dep.deployment_id || id}</dd>
              <dt>Host</dt>
              <dd className="font-mono text-foreground">{dep.target || "unknown"}</dd>
              <dt>Mode</dt>
              <dd className="font-mono text-foreground">{dep.mode || "unknown"}</dd>
              <dt>Project folder</dt>
              <dd className="font-mono text-foreground [overflow-wrap:anywhere]">{dep.project_path || "none"}</dd>
              {dep.github_url ? (
                <>
                  <dt>GitHub</dt>
                  <dd className="font-mono text-foreground [overflow-wrap:anywhere]">{dep.github_url}</dd>
                </>
              ) : null}
              <dt>Custom domain</dt>
              <dd className="text-foreground">{dep.hostname || "none"}</dd>
              {dep.created_at ? (
                <>
                  <dt>Started</dt>
                  <dd className="text-foreground">{formatWhen(dep.created_at)}</dd>
                </>
              ) : null}
            </dl>
          </details>
        ) : null}
      </div>
    </PageContainer>
  );
}
