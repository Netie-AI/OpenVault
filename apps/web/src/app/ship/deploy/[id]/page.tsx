"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { useParams } from "next/navigation";
import { ExternalLink, Loader2, SearchX } from "lucide-react";
import BuildLogPane from "@/components/terminal/BuildLogPane";
import { TechnicalDetails } from "@/components/shared/TechnicalDetails";
import { PageContainer } from "@/components/ui/PageContainer";
import { PageHeader } from "@/components/ui/PageHeader";
import { StatusBadge, type StatusTone } from "@/components/ui/StatusBadge";
import { WarningCallout } from "@/components/ui/WarningCallout";
import { Button } from "@/components/ui/button";
import { apiGet, isApiError, isNotFound } from "@/lib/api/client";
import { frameworks } from "@/lib/frameworks";
import { deliveredEnvNames, isRunning } from "@/lib/ship/deploy";
import { buildStreamUrl } from "@/lib/sse/client";

type EngineStep = {
  id?: string;
  title?: string;
  status?: string;
  detail?: string;
  env_delivered?: string[];
};

type Deployment = {
  deployment_id?: string;
  target?: string;
  ready?: boolean;
  status?: string;
  public_url?: string;
  project_path?: string;
  hostname?: string;
  mode?: string;
  created_at?: number;
  stack?: { framework?: string; primary?: string };
  steps?: EngineStep[];
};

type Load =
  | { state: "loading" }
  | { state: "found"; dep: Deployment }
  | { state: "notFound" }
  | { state: "error"; message: string };

/** Plain names for the host ids the engine stores. */
const TARGET_NAME: Record<string, string> = {
  spaceship_ftp: "Spaceship",
  cloudflare_pages: "Cloudflare Pages",
  coolify: "Coolify",
  netlify: "Netlify",
  vps_ssh: "your own server",
  aws_guide: "AWS",
  local_demo: "this computer",
};

function appType(dep: Deployment): string {
  const id = dep.stack?.framework || dep.stack?.primary || "";
  if (id === "static") return "plain website";
  const known = frameworks.find((fw) => fw.id === id);
  return known ? `${known.name} project` : "";
}

function outcome(dep: Deployment): { tone: StatusTone; label: string; text: string } {
  switch (dep.status) {
    case "running":
      return { tone: "info", label: "Running", text: "The log below follows it live." };
    case "interrupted":
      return {
        tone: "warning",
        label: "Interrupted",
        text: "OpenVault stopped while this deploy was running. Start it again from the Ship page.",
      };
    case "failed":
      return { tone: "danger", label: "Failed", text: "The failed step below says what went wrong." };
    case "blocked":
      return { tone: "warning", label: "Not finished", text: "Something needs setting up first. See the steps below." };
    case "live":
      return { tone: "success", label: "Live", text: "" };
    case "simulated":
      return { tone: "info", label: "Practice done", text: "Nothing was put online." };
    case "planned":
      return { tone: "muted", label: "Planned", text: "Nothing was put online yet." };
    default:
      return dep.ready
        ? { tone: "success", label: "Finished", text: "" }
        : { tone: "muted", label: "Unknown", text: "We couldn't tell how this deploy ended." };
  }
}

function stepBadge(step: EngineStep): { tone: StatusTone; label: string } {
  switch (step.status) {
    case "pass":
      return { tone: "success", label: "Done" };
    case "fail":
      return { tone: "danger", label: "Failed" };
    case "simulated":
      return { tone: "info", label: "Practice" };
    case "running":
      return { tone: "info", label: "Running" };
    case "skipped":
      return { tone: "muted", label: "Skipped" };
    case "pending":
      return step.id === "host"
        ? { tone: "warning", label: "Needs setup" }
        : { tone: "muted", label: "Not set up" };
    default:
      return { tone: "muted", label: "Unknown" };
  }
}

function stepCopy(
  step: EngineStep,
  dep: Deployment,
): { title: string; text: string; link?: { href: string; label: string } } {
  const s = step.status;
  const detail = (step.detail || "").toLowerCase();
  switch (step.id) {
    case "source":
      return {
        title: "Project",
        text: s === "fail" ? "Couldn't open the project. Check the folder still exists." : "Found.",
      };
    case "detect": {
      const kind = appType(dep);
      return {
        title: "App type",
        text:
          s === "fail" || !kind ? "Couldn't tell what kind of app this is." : `Looks like a ${kind}.`,
      };
    }
    case "cicd":
      return s === "pass"
        ? { title: "Auto-deploy from GitHub", text: "Set up." }
        : {
            title: "Auto-deploy from GitHub",
            text: "Optional. Not set up.",
            link: { href: "/ship/cicd", label: "Get workflow file" },
          };
    case "domain":
      return s === "pass"
        ? { title: "Web address", text: `Uses ${dep.hostname}.` }
        : { title: "Web address", text: "None given. You can add one on the Ship page." };
    case "build":
      if (s === "fail") {
        return {
          title: "Build",
          text: detail.includes("unknown stack")
            ? "Couldn't work out how to build this project."
            : "The build failed. The log below shows the error.",
        };
      }
      if (s === "running") return { title: "Build", text: "Building..." };
      return {
        title: "Build",
        text: detail.includes("no compile step") ? "No build needed." : "Ready.",
      };
    case "host": {
      const where = TARGET_NAME[dep.target || ""] || "the host";
      const title = dep.target === "local_demo" ? "Practice publish" : `Publish to ${where}`;
      if (s === "simulated") return { title, text: "Practice only. Nothing went online." };
      if (s === "pass") {
        return { title, text: "Published." };
      }
      if (s === "pending") return { title, text: "Waiting for host setup. Technical details say what is missing." };
      if (s === "fail") return { title, text: "Publishing failed. Technical details say why." };
      return { title, text: "" };
    }
    default:
      return { title: step.title || "Step", text: "" };
  }
}

function startedAt(epochSeconds?: number): string {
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

function describeError(e: unknown): string {
  if (isApiError(e)) {
    if (e.kind === "network") return "OpenVault is not answering. Check it is running, then try again.";
    if (e.kind === "timeout") return "OpenVault took too long to answer. Try again.";
    if (e.status >= 500) return "Something went wrong in OpenVault. Try again.";
    return e.message;
  }
  return e instanceof Error ? e.message : String(e);
}

const linkClass =
  "rounded text-primary underline-offset-4 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40";

export default function ShipDeployPage() {
  const params = useParams();
  const id = String(params?.id || "");
  const [load, setLoad] = useState<Load>({ state: "loading" });
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (!id) {
      setLoad({ state: "notFound" });
      return;
    }
    let cancelled = false;
    setLoad({ state: "loading" });
    void (async () => {
      try {
        const dep = await apiGet<Deployment>(`/api/ship/engine/${encodeURIComponent(id)}`);
        if (!cancelled) setLoad({ state: "found", dep });
      } catch (e) {
        if (cancelled) return;
        setLoad(isNotFound(e) ? { state: "notFound" } : { state: "error", message: describeError(e) });
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [id, attempt]);

  const retry = useCallback(() => setAttempt((n) => n + 1), []);

  /** Re-read the record without leaving the page (the log pane stays open). */
  const refresh = useCallback(async () => {
    if (!id) return;
    try {
      const dep = await apiGet<Deployment>(`/api/ship/engine/${encodeURIComponent(id)}`);
      setLoad((prev) => (prev.state === "found" ? { state: "found", dep } : prev));
    } catch {
      /* the next tick, or the stream's end, tries again */
    }
  }, [id]);

  // While the engine works, keep the step list current. The log pane follows
  // the stream on its own; this is for the badges above it.
  const running = load.state === "found" && isRunning(load.dep.status);
  useEffect(() => {
    if (!running) return;
    const timer = window.setInterval(() => void refresh(), 3000);
    return () => window.clearInterval(timer);
  }, [running, refresh]);

  // Only open the log stream once we know the deploy exists.
  const streamUrl = useMemo(
    () => (load.state === "found" && id ? buildStreamUrl(id) : undefined),
    [load.state, id],
  );

  if (load.state === "loading") {
    return (
      <PageContainer>
        <PageHeader title="Deploy" />
        <p className="flex items-center gap-2 text-sm text-muted-foreground" role="status">
          <Loader2 className="size-4 animate-spin" aria-hidden />
          Loading...
        </p>
      </PageContainer>
    );
  }

  if (load.state === "notFound") {
    return (
      <PageContainer>
        <PageHeader title="Deploy" />
        <div className="mx-auto max-w-lg py-6 text-center">
          <div className="mx-auto mb-3 flex size-10 items-center justify-center rounded-xl bg-muted">
            <SearchX className="size-5 text-muted-foreground" aria-hidden />
          </div>
          <h2 className="text-lg font-semibold text-foreground">Deploy not found</h2>
          <p className="mt-1.5 text-sm text-muted-foreground">
            The link may be wrong, or the deploy was removed.
          </p>
          <Button asChild className="mt-5">
            <Link href="/ship">Back to Deploy</Link>
          </Button>
        </div>
      </PageContainer>
    );
  }

  if (load.state === "error") {
    return (
      <PageContainer>
        <PageHeader title="Deploy" />
        <div role="alert">
          <WarningCallout
            tone="danger"
            title="Couldn't load this deploy"
            description={load.message}
            actions={
              <Button size="sm" onClick={retry}>
                Try again
              </Button>
            }
          />
        </div>
      </PageContainer>
    );
  }

  const dep = load.dep;
  const result = outcome(dep);
  const practice = dep.mode === "simulated" || dep.target === "local_demo";
  const where = TARGET_NAME[dep.target || ""] || "the host";
  const when = startedAt(dep.created_at);
  const what =
    dep.target === "local_demo"
      ? "Practice run on this computer"
      : practice
        ? `Practice run for ${where}`
        : `Deploy to ${where}`;
  const description = `${what}${when ? `, started ${when}` : ""}.`;
  const steps = dep.steps ?? [];
  // Only what the host step reports it delivered, never what was selected.
  const delivered = deliveredEnvNames(dep);

  return (
    <PageContainer>
      <PageHeader title="Deploy" description={description} />

      <div className="space-y-6">
        <section
          data-glass
          aria-labelledby="deploy-result"
          className="rounded-2xl border border-border bg-card p-5 sm:p-6"
        >
          <h2 id="deploy-result" className="sr-only">
            Result
          </h2>
          {/* The header line already says when this was a practice run. */}
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1" aria-live="polite">
            <StatusBadge tone={result.tone}>{result.label}</StatusBadge>
            {result.text ? <span className="min-w-0 text-sm text-foreground">{result.text}</span> : null}
          </div>

          {dep.public_url ? (
            <a
              className={`mt-2 inline-flex max-w-full items-center gap-1 break-all text-sm ${linkClass}`}
              href={dep.public_url}
              target="_blank"
              rel="noreferrer"
            >
              {dep.public_url}
              <ExternalLink className="size-3 shrink-0" aria-hidden />
            </a>
          ) : null}

          {delivered.length ? (
            <p className="mt-2 text-sm text-muted-foreground">
              App settings placed on the host: <span className="font-mono">{delivered.join(", ")}</span>
            </p>
          ) : null}

          {steps.length > 0 ? (
            <ol className="mt-4 divide-y divide-border border-t border-border">
              {steps.map((step, i) => {
                const copy = stepCopy(step, dep);
                const badge = stepBadge(step);
                return (
                  <li key={`${step.id}-${i}`} className="flex items-start justify-between gap-3 py-3">
                    <div className="min-w-0">
                      <p className="text-sm font-medium text-foreground">{copy.title}</p>
                      {copy.text ? (
                        <p className="mt-0.5 break-words text-xs text-muted-foreground">{copy.text}</p>
                      ) : null}
                      {copy.link ? (
                        <Link href={copy.link.href} className={`mt-1 inline-block text-xs ${linkClass}`}>
                          {copy.link.label}
                        </Link>
                      ) : null}
                    </div>
                    <StatusBadge tone={badge.tone}>{badge.label}</StatusBadge>
                  </li>
                );
              })}
            </ol>
          ) : (
            <p className="mt-4 text-sm text-muted-foreground">No steps were recorded.</p>
          )}

          <TechnicalDetails
            className="mt-4"
            value={{
              deployment_id: dep.deployment_id,
              target: dep.target,
              mode: dep.mode,
              status: dep.status,
              project_path: dep.project_path,
              hostname: dep.hostname,
              steps: steps.map((s) => ({ id: s.id, title: s.title, status: s.status, detail: s.detail })),
            }}
          />
        </section>

        <section
          data-glass
          aria-labelledby="deploy-log"
          className="rounded-2xl border border-border bg-card p-5 sm:p-6"
        >
          <h2 id="deploy-log" className="mb-4 text-sm font-semibold text-foreground">
            Log
          </h2>
          <BuildLogPane
            streamUrl={streamUrl}
            autoStart
            height="360px"
            onSuccess={() => void refresh()}
            onFailure={() => void refresh()}
          />
        </section>
      </div>
    </PageContainer>
  );
}
