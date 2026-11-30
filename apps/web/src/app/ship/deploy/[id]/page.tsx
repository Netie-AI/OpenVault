"use client";

import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import Link from "next/link";
import { useParams } from "next/navigation";
import { ArrowLeft, Loader2, SearchX } from "lucide-react";
import BuildLogPane from "@/components/terminal/BuildLogPane";
import { PageContainer } from "@/components/ui/PageContainer";
import { PageHeader } from "@/components/ui/PageHeader";
import { WarningCallout } from "@/components/ui/WarningCallout";
import { Button } from "@/components/ui/button";
import { apiGet, isApiError, isNotFound } from "@/lib/api/client";
import { frameworks } from "@/lib/frameworks";
import { buildStreamUrl } from "@/lib/sse/client";

type EngineStep = { id?: string; title?: string; status?: string; detail?: string };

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

function TechnicalDetails({ value }: { value: unknown }) {
  return (
    <details className="text-xs text-muted-foreground">
      <summary className="cursor-pointer select-none hover:text-foreground">Technical details</summary>
      <pre className="mt-2 max-h-72 overflow-auto whitespace-pre-wrap break-all rounded-lg border border-border bg-background p-3 font-mono text-[11px]">
        {typeof value === "string" ? value : JSON.stringify(value, null, 2)}
      </pre>
    </details>
  );
}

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
  return known ? `${known.name} project` : "project we could not identify";
}

function outcome(dep: Deployment): { tone: Tone; label: string; text: string } {
  switch (dep.status) {
    case "failed":
      return {
        tone: "danger",
        label: "Failed",
        text: "The deploy did not finish. The step marked Failed below says what went wrong.",
      };
    case "blocked":
      return {
        tone: "warning",
        label: "Not finished",
        text: "Something has to be set up before this can go online. See the steps below.",
      };
    case "live":
      return { tone: "success", label: "Live", text: "Your site is online." };
    case "simulated":
      return {
        tone: "info",
        label: "Practice run done",
        text: "The steps ran as a practice. Nothing was put online.",
      };
    case "planned":
      return {
        tone: "muted",
        label: "Planned",
        text: "The steps are planned. Nothing was put online yet.",
      };
    default:
      return dep.ready
        ? { tone: "success", label: "Finished", text: "The deploy finished." }
        : { tone: "muted", label: "Unknown", text: "We could not tell how this deploy ended." };
  }
}

function stepPill(step: EngineStep): { tone: Tone; label: string } {
  switch (step.status) {
    case "pass":
      return { tone: "success", label: "Done" };
    case "fail":
      return { tone: "danger", label: "Failed" };
    case "simulated":
      return { tone: "info", label: "Practice only" };
    case "running":
      return { tone: "info", label: "Running" };
    case "skipped":
      return { tone: "muted", label: "Skipped" };
    case "pending":
      return step.id === "host"
        ? { tone: "warning", label: "Needs setup" }
        : { tone: "muted", label: "Not set up" };
    default:
      return { tone: "muted", label: step.status || "Unknown" };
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
        title: "Find your project",
        text: s === "fail" ? "We could not open the project. Check the folder still exists." : "Found the project.",
      };
    case "detect":
      return {
        title: "Work out the app type",
        text: s === "fail" ? "We could not tell what kind of app this is." : `This looks like a ${appType(dep)}.`,
      };
    case "cicd":
      return s === "pass"
        ? { title: "Automatic deploys from GitHub", text: "Your project already has a deploy workflow." }
        : {
            title: "Automatic deploys from GitHub",
            text: "Not set up. This is optional.",
            link: { href: "/ship/cicd", label: "Get a workflow file" },
          };
    case "domain":
      return s === "pass"
        ? { title: "Web address", text: `Uses ${dep.hostname}.` }
        : {
            title: "Web address",
            text: "No web address was given. Add one on the Ship page if you want your own domain.",
          };
    case "build":
      if (s === "fail") {
        return {
          title: "Build",
          text: detail.includes("unknown stack")
            ? "We could not work out how to build this project."
            : "The build failed. The log below shows the error.",
        };
      }
      if (s === "running") return { title: "Build", text: "Building…" };
      return {
        title: "Build",
        text: detail.includes("no compile step")
          ? "No build needed. The folder is published as it is."
          : "The build step is ready.",
      };
    case "host": {
      const where = TARGET_NAME[dep.target || ""] || dep.target || "the host";
      const title = dep.target === "local_demo" ? "Practice publish" : `Publish to ${where}`;
      if (s === "simulated") return { title, text: "Practice run only. Nothing was put online." };
      if (s === "pass") {
        return { title, text: dep.public_url ? `Published at ${dep.public_url}.` : "Published." };
      }
      if (s === "pending") {
        return { title, text: "Waiting for the host to be set up. The technical details say what is missing." };
      }
      if (s === "fail") return { title, text: "Publishing failed. The technical details say why." };
      return { title, text: "" };
    }
    default:
      return { title: step.title || step.id || "Step", text: "" };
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
    if (e.status >= 500) return `Something went wrong inside OpenVault (error ${e.status}). Try again.`;
    return e.message;
  }
  return e instanceof Error ? e.message : String(e);
}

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

  // Only open the log stream once we know the deploy exists.
  const streamUrl = useMemo(
    () => (load.state === "found" && id ? buildStreamUrl(id) : undefined),
    [load.state, id],
  );

  const back = (
    <Link
      href="/ship"
      className="mb-4 inline-flex items-center gap-1.5 text-xs text-muted-foreground hover:text-foreground"
    >
      <ArrowLeft className="size-3.5" />
      Back to Ship
    </Link>
  );

  if (load.state === "loading") {
    return (
      <PageContainer>
        {back}
        <PageHeader title="Deploy details" />
        <div className="flex items-center gap-2 rounded-2xl border border-border bg-card p-5 text-sm text-muted-foreground">
          <Loader2 className="size-4 animate-spin" aria-hidden />
          Loading deploy…
        </div>
      </PageContainer>
    );
  }

  if (load.state === "notFound") {
    return (
      <PageContainer>
        {back}
        <div className="mx-auto max-w-lg rounded-2xl border border-border bg-card p-6 text-center">
          <div className="mx-auto mb-3 flex size-10 items-center justify-center rounded-xl bg-muted">
            <SearchX className="size-5 text-muted-foreground" aria-hidden />
          </div>
          <h1 className="text-lg font-semibold text-foreground">We can&apos;t find this deploy</h1>
          <p className="mt-1.5 text-sm text-muted-foreground">
            The link may be wrong, or the deploy was removed. Start a new deploy from the Ship page.
          </p>
          <Button asChild className="mt-5">
            <Link href="/ship">Back to Ship</Link>
          </Button>
        </div>
      </PageContainer>
    );
  }

  if (load.state === "error") {
    return (
      <PageContainer>
        {back}
        <PageHeader title="Deploy details" />
        <WarningCallout
          tone="danger"
          title="Could not load this deploy"
          description={load.message}
          actions={
            <Button size="sm" onClick={retry}>
              Try again
            </Button>
          }
        />
      </PageContainer>
    );
  }

  const dep = load.dep;
  const result = outcome(dep);
  const practice = dep.mode === "simulated" || dep.target === "local_demo";
  const where = TARGET_NAME[dep.target || ""] || dep.target || "the host";
  const when = startedAt(dep.created_at);
  const what =
    dep.target === "local_demo"
      ? "Practice run on this computer"
      : practice
        ? `Practice run for ${where}`
        : `Deploy to ${where}`;
  const description = `${what}.${when ? ` Started ${when}.` : ""}`;
  const steps = dep.steps ?? [];

  return (
    <PageContainer>
      {back}
      <PageHeader title="Deploy details" description={description} />

      <section className="mb-5 rounded-2xl border border-border bg-card p-5">
        <div className="flex flex-wrap items-center gap-2">
          <Pill tone={result.tone}>{result.label}</Pill>
          {practice && dep.status !== "simulated" ? <Pill tone="muted">Practice run</Pill> : null}
        </div>
        <p className="mt-2 text-sm text-foreground">{result.text}</p>

        {dep.public_url ? (
          <p className="mt-2 text-sm text-foreground">
            Your site is live at{" "}
            <a
              className="break-all text-primary underline"
              href={dep.public_url}
              target="_blank"
              rel="noreferrer"
            >
              {dep.public_url}
            </a>
          </p>
        ) : null}

        {steps.length > 0 ? (
          <ol className="mt-4 divide-y divide-border rounded-xl border border-border">
            {steps.map((step, i) => {
              const copy = stepCopy(step, dep);
              const pill = stepPill(step);
              return (
                <li key={`${step.id}-${i}`} className="flex items-start justify-between gap-3 px-4 py-3">
                  <div className="min-w-0">
                    <p className="text-sm font-medium text-foreground">{copy.title}</p>
                    {copy.text ? (
                      <p className="mt-0.5 break-words text-xs text-muted-foreground">{copy.text}</p>
                    ) : null}
                    {copy.link ? (
                      <Link
                        href={copy.link.href}
                        className="mt-1 inline-block text-xs text-primary underline-offset-4 hover:underline"
                      >
                        {copy.link.label}
                      </Link>
                    ) : null}
                  </div>
                  <Pill tone={pill.tone}>{pill.label}</Pill>
                </li>
              );
            })}
          </ol>
        ) : (
          <p className="mt-4 text-sm text-muted-foreground">No steps were recorded for this deploy.</p>
        )}

        <div className="mt-4">
          <TechnicalDetails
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
        </div>
      </section>

      <section className="rounded-2xl border border-border bg-card p-5">
        <h2 className="text-sm font-semibold text-foreground">Deploy log</h2>
        <p className="mb-4 mt-0.5 text-xs text-muted-foreground">
          Every line the deploy wrote, played back from the start.
        </p>
        <BuildLogPane streamUrl={streamUrl} autoStart height="360px" />
      </section>
    </PageContainer>
  );
}
