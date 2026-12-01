"use client";

import { useCallback, useEffect, useRef, useState, type HTMLAttributes, type ReactNode } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Check, Copy, ExternalLink, FolderOpen, Loader2, Rocket, Upload } from "lucide-react";
import {
  LONG_TIMEOUT_MS,
  apiFetch,
  apiGet,
  apiPost,
  isApiError,
  ovUrl,
} from "@/lib/api/client";
import { AdminRequiredNotice } from "@/components/shared/AdminRequiredNotice";
import { TechnicalDetails } from "@/components/shared/TechnicalDetails";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { PageContainer } from "@/components/ui/PageContainer";
import { PageHeader } from "@/components/ui/PageHeader";
import { StatusBadge } from "@/components/ui/StatusBadge";
import { WarningCallout } from "@/components/ui/WarningCallout";
import { frameworks } from "@/lib/frameworks";
import { cn } from "@/lib/utils";

type Stack = {
  primary?: string;
  framework?: string;
  category?: string;
  package_manager?: string;
  install_command?: string;
  build_command?: string;
  start_command?: string;
  root_directory?: string;
  output_directory?: string;
  confidence?: number;
  signals?: string[];
};

type Recommend = {
  target?: string;
  reason?: string;
  real_publish?: boolean;
};

type Preflight = {
  ready?: boolean;
  blocker?: string;
  facts?: Record<string, string>;
  real_publish?: boolean;
  target?: string;
};

type TargetCard = {
  id: string;
  title: string;
  blurb: string;
  instant_host?: boolean;
  estimated_min_usd?: number;
  sponsored?: boolean;
  needs?: string[];
};

type GitHubStatus = {
  connected?: boolean;
  mode?: string;
  login?: string | null;
  scopes?: string[];
  detail?: string;
};

type Notice = { tone: "info" | "success" | "danger"; text: string } | null;

/** What the page is busy with, so the right button can say so. */
type Task = "folder" | "zip" | "detect" | "host" | "deploy";

type GhTask = "connect" | "save" | "remove";

const TARGET_LABEL: Record<string, string> = {
  spaceship_ftp: "Spaceship",
  cloudflare_pages: "Cloudflare Pages",
  coolify: "Coolify",
  netlify: "Netlify",
  vps_ssh: "Your own server",
  aws_guide: "AWS (guide only)",
  local_demo: "Practice run",
};

const TARGET_TEXT: Record<string, string> = {
  spaceship_ftp: "Uploads to the Spaceship hosting you already pay for.",
  cloudflare_pages: "Free website hosting. Needs a Cloudflare account and token.",
  coolify: "Deploys to a Coolify server you run.",
  netlify: "Free website hosting. Needs a Netlify account and token.",
  vps_ssh: "We set up a server you rent and run your app there.",
  aws_guide: "A setup guide only. Nothing deploys from here yet.",
  local_demo: "Runs the steps on this computer. Nothing goes online.",
};

type NextStep = {
  text: string;
  links?: Array<{ href: string; label: string; external?: boolean }>;
};

const KEYS_LINK = { href: "/keys", label: "Open Keys" };
const CLOUDFLARE_TOKEN_LINK = {
  href: "https://dash.cloudflare.com/profile/api-tokens",
  label: "Create Cloudflare token",
  external: true,
};

const NEXT_STEP: Record<string, NextStep> = {
  cloudflare_pages: {
    text: "Create a Cloudflare token with Pages edit access, save it in Keys, then check again.",
    links: [CLOUDFLARE_TOKEN_LINK, KEYS_LINK],
  },
  netlify: {
    text: "Save your Netlify token in Keys, then check again.",
    links: [KEYS_LINK],
  },
  coolify: {
    text: "Coolify is not set up on this computer. Technical details list what it needs.",
  },
  spaceship_ftp: {
    text: "Spaceship is not set up on this computer. Technical details list what it needs.",
  },
  vps_ssh: {
    text: "Enter your server address above, then press Check server.",
  },
  aws_guide: {
    text: "Use the AWS guide instead.",
    links: [{ href: "/ship/cicd", label: "Open AWS guide" }],
  },
};

/** Cloudflare can be blocked by more than a missing token; match the advice to the blocker. */
function nextStep(target: string, blocker = ""): NextStep | undefined {
  if (target === "cloudflare_pages") {
    const b = blocker.toLowerCase();
    if (b.includes("account id")) {
      return {
        text: "Cloudflare also needs your account ID. It is on any domain's Overview page in Cloudflare. Technical details name the setting.",
      };
    }
    if (b.includes("wrangler")) {
      return {
        text: "Install Cloudflare's upload tool with npm install -g wrangler, then check again.",
      };
    }
    if (b.includes("rejected")) {
      return {
        text: "Cloudflare rejected the saved token. Create a new one with Pages edit access and save it in Keys.",
        links: [CLOUDFLARE_TOKEN_LINK, KEYS_LINK],
      };
    }
  }
  return NEXT_STEP[target];
}

const CATEGORY_TEXT: Record<string, string> = {
  static: "Website",
  frontend: "Website with a build step",
  backend: "Server app",
  fullstack: "Website and server",
};

function appTypeName(stack: Stack): string {
  const id = stack.framework || stack.primary || "";
  if (id === "static") return "Plain website";
  if (!id || id === "unknown") return "Not sure";
  return frameworks.find((fw) => fw.id === id)?.name || id;
}

function isAbsolutePath(p: string): boolean {
  return /^[a-zA-Z]:[\\/]/.test(p) || p.startsWith("/") || p.startsWith("\\\\");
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

function Step({
  n,
  title,
  hint,
  children,
  className,
  ...rest
}: {
  n: number;
  title: string;
  hint?: ReactNode;
  children: ReactNode;
  className?: string;
} & HTMLAttributes<HTMLElement>) {
  const headingId = `ship-step-${n}`;
  return (
    <section aria-labelledby={headingId} className={cn("p-5 sm:p-6", className)} {...rest}>
      <div className="mb-4 flex items-start gap-3">
        <span
          aria-hidden
          className="flex size-6 shrink-0 items-center justify-center rounded-full bg-muted text-xs font-semibold text-foreground"
        >
          {n}
        </span>
        <div className="min-w-0">
          <h2 id={headingId} className="text-sm font-semibold text-foreground">
            {title}
          </h2>
          {hint ? (
            <p className="mt-0.5 text-sm text-muted-foreground" aria-live="polite">
              {hint}
            </p>
          ) : null}
        </div>
      </div>
      <div className="sm:pl-9">{children}</div>
    </section>
  );
}

function Working({ text }: { text: string }) {
  return (
    <p className="mt-3 flex items-center gap-2 text-sm text-muted-foreground" role="status">
      <Loader2 className="size-3.5 animate-spin" aria-hidden />
      {text}
    </p>
  );
}

function NoticeLine({ notice }: { notice: Notice }) {
  if (!notice) return null;
  const tone =
    notice.tone === "danger" ? "text-danger" : notice.tone === "success" ? "text-success" : "text-muted-foreground";
  return (
    <p className={`mt-3 text-sm ${tone}`} role={notice.tone === "danger" ? "alert" : "status"}>
      {notice.text}
    </p>
  );
}

function Spin() {
  return <Loader2 className="animate-spin" aria-hidden />;
}

export default function ShipPage() {
  const router = useRouter();
  const [path, setPath] = useState("");
  const [zipName, setZipName] = useState("");
  const [hostname, setHostname] = useState("");
  // Only the vps_ssh target uses this — the box we manage on the user's behalf.
  const [vpsHost, setVpsHost] = useState("");
  const [stack, setStack] = useState<Stack | null>(null);
  const [recommend, setRecommend] = useState<Recommend | null>(null);
  const [target, setTarget] = useState("cloudflare_pages");
  const [targets, setTargets] = useState<TargetCard[]>([]);
  const [preflight, setPreflight] = useState<Preflight | null>(null);
  const [deployOut, setDeployOut] = useState<Record<string, unknown> | null>(null);
  const [projectNotice, setProjectNotice] = useState<Notice>(null);
  const [hostErr, setHostErr] = useState("");
  const [deployErr, setDeployErr] = useState("");
  const [deployNeedsAdmin, setDeployNeedsAdmin] = useState(false);
  const [phase, setPhase] = useState<{ step: 1 | 2 | 3; task: Task; text: string } | null>(null);
  const [dragOver, setDragOver] = useState(false);
  const busy = phase !== null;

  const [gh, setGh] = useState<GitHubStatus | null>(null);
  const [ghLoading, setGhLoading] = useState(true);
  const [ghTask, setGhTask] = useState<GhTask | null>(null);
  const [ghNotice, setGhNotice] = useState<Notice>(null);
  const [ghNeedsAdmin, setGhNeedsAdmin] = useState(false);
  const [ghCommand, setGhCommand] = useState("");
  const [copied, setCopied] = useState(false);
  const [pat, setPat] = useState("");
  const [confirmRemove, setConfirmRemove] = useState(false);
  const ghBusy = ghTask !== null;

  const zipInputRef = useRef<HTMLInputElement>(null);
  /** The token action a sign-in should retry. */
  const ghRetryRef = useRef<GhTask | null>(null);
  /** The path we last ran detection for; pressing Check folder again on it must not redo it. */
  const detectedPathRef = useRef("");
  /** Once the user picks a host we stop replacing it with our suggestion. */
  const userPickedRef = useRef(false);
  const targetRef = useRef(target);
  targetRef.current = target;
  const vpsRef = useRef(vpsHost);
  vpsRef.current = vpsHost;

  const loadTargets = useCallback(async () => {
    try {
      const data = await apiGet<{ targets?: TargetCard[] }>("/api/ship/targets");
      setTargets(data.targets || []);
    } catch {
      /* the chips fall back to the built-in list below */
    }
  }, []);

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
    void loadTargets();
    void loadGitHub();
  }, [loadTargets, loadGitHub]);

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

  async function runPreflight(nextTarget: string): Promise<void> {
    setHostErr("");
    try {
      const pre = await apiPost<Preflight>(
        "/api/ship/preflight",
        { target: nextTarget, vps_host: vpsRef.current.trim() },
        { timeoutMs: 60_000 },
      );
      // A slower answer for a host the user has since moved away from is stale.
      if (targetRef.current === nextTarget) setPreflight(pre);
    } catch (e) {
      setPreflight(null);
      setHostErr(`Couldn't check the host. ${describeError(e)}`);
    }
  }

  async function afterPath(projectPath: string, detected?: Stack, force = false) {
    const p = projectPath.trim();
    if (!p) return;
    if (!force && p === detectedPathRef.current && stack) return;
    setPath(p);
    setProjectNotice(null);
    setDeployErr("");
    setDeployNeedsAdmin(false);
    setDeployOut(null);
    if (!isAbsolutePath(p)) {
      detectedPathRef.current = "";
      setStack(null);
      setRecommend(null);
      setProjectNotice({
        tone: "danger",
        text: "Enter the full folder path, for example C:\\Users\\you\\my-app.",
      });
      return;
    }
    setPhase({ step: 1, task: "detect", text: "Checking your project..." });
    try {
      const st =
        detected ||
        (await apiPost<Stack>("/api/detect", { project_path: p }, { timeoutMs: 60_000 }));
      if (st.signals?.includes("path_missing_or_not_dir")) {
        detectedPathRef.current = "";
        setStack(null);
        setRecommend(null);
        setProjectNotice({
          tone: "danger",
          text: "We can't find that folder. Check the path and try again.",
        });
        return;
      }
      setStack(st);
      detectedPathRef.current = p;
      setPhase({ step: 2, task: "host", text: "Choosing a host..." });
      const rec = await apiPost<Recommend>("/api/ship/recommend", {
        project_path: p,
        stack: st,
        vps_host: vpsRef.current.trim(),
      });
      setRecommend(rec);
      const nextTarget = userPickedRef.current
        ? targetRef.current
        : rec.target || "cloudflare_pages";
      setTarget(nextTarget);
      targetRef.current = nextTarget;
      setPhase({ step: 2, task: "host", text: "Checking the host..." });
      await runPreflight(nextTarget);
    } catch (e) {
      detectedPathRef.current = "";
      setStack(null);
      setRecommend(null);
      setPreflight(null);
      setProjectNotice({ tone: "danger", text: `Couldn't check this project. ${describeError(e)}` });
    } finally {
      setPhase(null);
    }
  }

  async function pickFolder() {
    setProjectNotice(null);
    setPhase({ step: 1, task: "folder", text: "Pick a folder in the window that opened." });
    let picked = "";
    try {
      // The backend keeps its dialog open for 300s; wait a little longer so
      // we never give up while the window is still on screen.
      const data = await apiPost<{ ok?: boolean; path?: string; error?: string | null }>(
        "/api/ship/pick-folder",
        undefined,
        { timeoutMs: 310_000 },
      );
      if (data.ok && data.path) {
        picked = data.path;
      } else if (!data.error || data.error === "cancelled") {
        setProjectNotice({ tone: "info", text: "No folder picked." });
      } else {
        setProjectNotice({
          tone: "danger",
          text: `The folder window failed (${data.error}). Type the path instead.`,
        });
      }
    } catch (e) {
      setProjectNotice({ tone: "danger", text: `Couldn't open the folder window. ${describeError(e)}` });
    } finally {
      setPhase(null);
    }
    if (picked) {
      setZipName("");
      await afterPath(picked, undefined, true);
    }
  }

  async function onZip(file: File) {
    if (!file.name.toLowerCase().endsWith(".zip")) {
      setProjectNotice({ tone: "danger", text: "That is not a .zip file. Zip your project folder and try again." });
      return;
    }
    setProjectNotice(null);
    setPhase({ step: 1, task: "zip", text: `Uploading ${file.name}...` });
    let staged: { dir: string; stack?: Stack } | null = null;
    try {
      const session = await apiPost<{ session_id: string }>("/api/ship/library/upload-session");
      const form = new FormData();
      form.append("file", file, file.name);
      const res = await fetch(
        ovUrl(`/api/ship/library/upload-session/${session.session_id}/files`),
        { method: "POST", body: form, cache: "no-store" },
      );
      const body = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        detail?: unknown;
        results?: Array<{ ok?: boolean; error?: string }>;
      };
      if (!res.ok) {
        throw new Error("The upload failed. Try again, or choose the folder instead.");
      }
      if (body.ok === false) {
        const reason = body.results?.find((r) => r.ok === false)?.error || "";
        throw new Error(
          reason.toLowerCase().includes("zip")
            ? "That file is not a valid zip. Zip your project folder and try again."
            : `The upload failed${reason ? ` (${reason})` : ""}. Try again, or choose the folder instead.`,
        );
      }
      setPhase({ step: 1, task: "zip", text: "Reading the zip..." });
      const scan = await apiPost<{ ok?: boolean; staging_dir?: string; stack?: Stack; error?: string }>(
        `/api/ship/library/upload-session/${session.session_id}/scan`,
      );
      if (!scan.ok || !scan.staging_dir) {
        throw new Error("We couldn't read that zip. Check it is a .zip of your project folder.");
      }
      staged = { dir: scan.staging_dir, stack: scan.stack };
    } catch (e) {
      setProjectNotice({
        tone: "danger",
        text: isApiError(e) ? `The upload failed. ${describeError(e)}` : e instanceof Error ? e.message : String(e),
      });
    } finally {
      setPhase(null);
    }
    if (staged) {
      setZipName(file.name);
      await afterPath(staged.dir, staged.stack, true);
    }
  }

  async function changeTarget(next: string) {
    if (next === targetRef.current && preflight) return;
    userPickedRef.current = true;
    setTarget(next);
    targetRef.current = next;
    setDeployOut(null);
    setDeployErr("");
    setDeployNeedsAdmin(false);
    setPreflight(null);
    setPhase({ step: 2, task: "host", text: "Checking the host..." });
    try {
      await runPreflight(next);
    } finally {
      setPhase(null);
    }
  }

  async function recheckHost() {
    setPhase({ step: 2, task: "host", text: target === "vps_ssh" ? "Checking your server..." : "Checking the host..." });
    try {
      await runPreflight(target);
    } finally {
      setPhase(null);
    }
  }

  async function deploy() {
    if (!path.trim() || !stack) {
      setDeployErr("Choose a project first.");
      return;
    }
    if (!preflight?.ready) {
      setDeployErr("The host is not ready. Fix it in step 2 first.");
      return;
    }
    setDeployErr("");
    setDeployNeedsAdmin(false);
    setDeployOut(null);
    setPhase({ step: 3, task: "deploy", text: "This can take a few minutes." });
    try {
      const out = await apiPost<Record<string, unknown>>(
        "/api/ship/engine",
        {
          target,
          project_path: path.trim(),
          hostname: hostname.trim(),
          vps_host: vpsHost.trim(),
          // The engine asks the adapter whether this machine has to build.
          // This used to be `target === "cloudflare_pages"`, which left Netlify
          // -- which also uploads a built directory -- permanently unable to
          // publish from here.
          run_build: false,
        },
        { timeoutMs: LONG_TIMEOUT_MS },
      );
      const dep = out.deployment as { deployment_id?: string } | undefined;
      const depId =
        (typeof dep?.deployment_id === "string" && dep.deployment_id) ||
        (typeof out.deployment_id === "string" ? out.deployment_id : "");
      if (depId) {
        // The detail page shows the result, failed or not, step by step.
        router.push(`/ship/deploy/${encodeURIComponent(depId)}`);
        return;
      }
      setDeployOut(out);
      const reason = String(out.error || "");
      setDeployErr(
        reason === "monthly bill cap exceeded"
          ? "Your monthly hosting spend limit is reached, so the deploy didn't start."
          : `The deploy didn't start.${reason ? ` ${reason}.` : ""} Technical details below have more.`,
      );
    } catch (e) {
      if (isApiError(e) && e.status === 409) {
        setDeployErr("A deploy for this project is already running. Wait for it to finish.");
      } else if (isApiError(e) && e.status === 401) {
        setDeployNeedsAdmin(true);
      } else {
        setDeployErr(`The deploy didn't start. ${describeError(e)}`);
      }
    } finally {
      setPhase(null);
    }
  }

  const ready = Boolean(preflight?.ready);
  const chips: TargetCard[] = targets.length
    ? targets
    : Object.keys(TARGET_LABEL).map((id) => ({ id, title: TARGET_LABEL[id], blurb: "" }));
  const targetLabel = TARGET_LABEL[target] || chips.find((c) => c.id === target)?.title || target;
  const practice = preflight ? preflight.real_publish === false : target === "local_demo";
  const next = nextStep(target, preflight?.blocker);
  const ghSealed = !gh?.connected && /sealed/i.test(gh?.detail || "");
  const task = phase?.task;

  let deployHint = "";
  if (!stack) deployHint = path.trim() ? "Press Check folder first." : "Choose a project first.";
  else if (!preflight) deployHint = "Choose a host first.";
  else if (!ready) deployHint = "Fix the host in step 2 first.";
  else if (practice) deployHint = "Press Deploy for a practice run.";
  else deployHint = `Puts your project online with ${targetLabel}.`;

  return (
    <PageContainer>
      <PageHeader title="Ship" description="Put a project from this computer online." />

      <div className="space-y-6">
        <div data-glass className="divide-y divide-border rounded-2xl border border-border bg-card">
          {/* 1. Project */}
          <Step
            n={1}
            title="Project"
            hint="Choose a folder, or upload or drop a .zip."
            className={cn("rounded-t-2xl", dragOver && "ring-2 ring-inset ring-ring/40")}
            onDragOver={(e) => {
              if (busy) return;
              e.preventDefault();
              setDragOver(true);
            }}
            onDragLeave={() => setDragOver(false)}
            onDrop={(e) => {
              e.preventDefault();
              setDragOver(false);
              if (busy) return;
              const f = e.dataTransfer.files?.[0];
              if (f) void onZip(f);
            }}
          >
            <div className="flex flex-wrap gap-2">
              <Button onClick={() => void pickFolder()} disabled={busy}>
                {task === "folder" ? <Spin /> : <FolderOpen />}
                {task === "folder" ? "Choosing..." : "Choose folder"}
              </Button>
              <Button variant="outline" disabled={busy} onClick={() => zipInputRef.current?.click()}>
                {task === "zip" ? <Spin /> : <Upload />}
                {task === "zip" ? "Uploading..." : "Upload zip"}
              </Button>
              <input
                ref={zipInputRef}
                type="file"
                accept=".zip,application/zip"
                className="hidden"
                tabIndex={-1}
                aria-hidden
                onChange={(e) => {
                  const f = e.target.files?.[0];
                  if (f) void onZip(f);
                  e.target.value = "";
                }}
              />
            </div>

            <div className="mt-4 space-y-2">
              <Label htmlFor="ship-path">Or type the folder path</Label>
              <div className="flex flex-wrap gap-2 sm:flex-nowrap">
                <Input
                  id="ship-path"
                  value={path}
                  onChange={(e) => {
                    setPath(e.target.value);
                    setZipName("");
                    // Deploy sends this path, so a checked project no longer matches once it is edited.
                    if (stack && e.target.value.trim() !== detectedPathRef.current) {
                      setStack(null);
                      setRecommend(null);
                      setDeployOut(null);
                      setDeployErr("");
                    }
                  }}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && !busy) void afterPath(path, undefined, true);
                  }}
                  placeholder="C:\Users\you\my-app"
                  disabled={busy}
                  className="min-w-0"
                />
                <Button
                  variant="outline"
                  disabled={busy || !path.trim()}
                  onClick={() => void afterPath(path, undefined, true)}
                >
                  {task === "detect" ? <Spin /> : null}
                  {task === "detect" ? "Checking..." : "Check folder"}
                </Button>
              </div>
            </div>

            {phase?.step === 1 ? <Working text={phase.text} /> : null}
            <NoticeLine notice={projectNotice} />

            {stack ? (
              <div className="mt-4">
                <div className="flex flex-wrap items-center gap-2">
                  <StatusBadge tone="success">Found</StatusBadge>
                  {zipName ? <span className="text-xs text-muted-foreground">From {zipName}</span> : null}
                </div>
                <dl className="mt-3 grid gap-3 text-sm sm:grid-cols-3">
                  <div>
                    <dt className="text-xs text-muted-foreground">App</dt>
                    <dd className="font-medium text-foreground">{appTypeName(stack)}</dd>
                  </div>
                  <div>
                    <dt className="text-xs text-muted-foreground">Kind</dt>
                    <dd className="font-medium text-foreground">
                      {CATEGORY_TEXT[stack.category || ""] || "Not sure"}
                    </dd>
                  </div>
                  <div>
                    <dt className="text-xs text-muted-foreground">Build</dt>
                    <dd className="break-all font-mono text-xs text-foreground">
                      {stack.build_command || <span className="font-sans text-sm">None needed</span>}
                    </dd>
                  </div>
                </dl>
                <TechnicalDetails className="mt-3" value={stack} />
              </div>
            ) : null}
          </Step>

          {/* 2. Host */}
          <Step n={2} title="Host" hint={TARGET_TEXT[target] || chips.find((c) => c.id === target)?.blurb}>
            <div className="flex flex-wrap gap-2" role="radiogroup" aria-label="Host">
              {chips.map((t) => {
                const selected = target === t.id;
                const suggested = recommend?.target === t.id;
                return (
                  <button
                    key={t.id}
                    type="button"
                    role="radio"
                    aria-checked={selected}
                    disabled={busy}
                    onClick={() => void changeTarget(t.id)}
                    className={cn(
                      "inline-flex items-center gap-1.5 rounded-full border px-3 py-1.5 text-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 disabled:opacity-50",
                      selected
                        ? "border-primary bg-primary/10 font-medium text-foreground"
                        : "border-border text-muted-foreground hover:bg-muted",
                    )}
                  >
                    {TARGET_LABEL[t.id] || t.title || t.id}
                    {suggested ? (
                      <span className="rounded-full bg-muted px-1.5 text-[10px] text-muted-foreground">
                        Suggested
                      </span>
                    ) : null}
                    {t.sponsored ? (
                      <span className="rounded-full bg-muted px-1.5 text-[10px] text-muted-foreground">
                        Sponsored
                      </span>
                    ) : null}
                  </button>
                );
              })}
            </div>

            {target === "vps_ssh" ? (
              <div className="mt-4 space-y-2">
                <Label htmlFor="ship-vps">Server address</Label>
                <div className="flex flex-wrap gap-2 sm:flex-nowrap">
                  <Input
                    id="ship-vps"
                    value={vpsHost}
                    onChange={(e) => setVpsHost(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" && vpsHost.trim() && !busy) void recheckHost();
                    }}
                    placeholder="203.0.113.10"
                    disabled={busy}
                    aria-describedby="ship-vps-hint"
                    className="min-w-0"
                  />
                  <Button
                    variant="outline"
                    disabled={busy || !vpsHost.trim()}
                    onClick={() => void recheckHost()}
                  >
                    {task === "host" ? <Spin /> : null}
                    {task === "host" ? "Checking..." : "Check server"}
                  </Button>
                </div>
                <p id="ship-vps-hint" className="text-xs text-muted-foreground">
                  Uses your SSH key. HTTPS turns on once your domain points here.
                </p>
              </div>
            ) : null}

            {phase?.step === 2 ? <Working text={phase.text} /> : null}
            {hostErr ? (
              <p className="mt-3 text-sm text-danger" role="alert">
                {hostErr}
              </p>
            ) : null}

            {preflight && phase?.step !== 2 ? (
              <div className="mt-4 space-y-2">
                <div className="flex flex-wrap items-center gap-2" aria-live="polite">
                  <StatusBadge tone={ready ? "success" : "warning"}>
                    {ready ? (practice ? "Ready for practice" : "Ready") : "Not ready"}
                  </StatusBadge>
                  {target !== "vps_ssh" ? (
                    <Button variant="ghost" size="sm" disabled={busy} onClick={() => void recheckHost()}>
                      Check again
                    </Button>
                  ) : null}
                </div>
                {!ready ? (
                  <div className="text-sm text-foreground">
                    <p>{next?.text || "This host is not set up. Technical details say what is missing."}</p>
                    {next?.links?.length ? (
                      <div className="mt-1 flex flex-wrap gap-x-4 gap-y-1">
                        {next.links.map((l) =>
                          l.external ? (
                            <a
                              key={l.href}
                              href={l.href}
                              target="_blank"
                              rel="noreferrer"
                              className="inline-flex items-center gap-1 rounded text-sm text-primary underline-offset-4 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
                            >
                              {l.label}
                              <ExternalLink className="size-3" aria-hidden />
                            </a>
                          ) : (
                            <Link
                              key={l.href}
                              href={l.href}
                              className="inline-block rounded text-sm text-primary underline-offset-4 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
                            >
                              {l.label}
                            </Link>
                          ),
                        )}
                      </div>
                    ) : null}
                  </div>
                ) : null}
                <TechnicalDetails
                  value={{
                    target: preflight.target || target,
                    ready: preflight.ready,
                    blocker: preflight.blocker || undefined,
                    facts: preflight.facts,
                    needs: chips.find((c) => c.id === target)?.needs,
                    suggestion: recommend?.reason,
                  }}
                />
              </div>
            ) : null}
          </Step>

          {/* 3. Deploy */}
          <Step n={3} title="Deploy" hint={deployHint} className="rounded-b-2xl">
            <div className="space-y-2">
              <Label htmlFor="ship-host">Web address (optional)</Label>
              <Input
                id="ship-host"
                value={hostname}
                onChange={(e) => setHostname(e.target.value)}
                placeholder="app.yourdomain.com"
                disabled={busy}
                aria-describedby="ship-host-hint"
              />
              <p id="ship-host-hint" className="text-xs text-muted-foreground">
                Leave empty to use the host&apos;s address.
              </p>
            </div>
            <div className="mt-4">
              <Button disabled={busy || !stack || !ready} onClick={() => void deploy()}>
                {task === "deploy" ? <Spin /> : <Rocket />}
                {task === "deploy" ? "Deploying..." : "Deploy"}
              </Button>
            </div>
            {phase?.step === 3 ? <Working text={phase.text} /> : null}
            {deployErr ? (
              <p className="mt-3 text-sm text-danger" role="alert">
                {deployErr}
              </p>
            ) : null}
            {deployNeedsAdmin ? (
              <AdminRequiredNotice
                className="mt-4"
                title="Sign in to deploy"
                message="Deploying needs a signed-in browser."
                onSignedIn={() => {
                  setDeployNeedsAdmin(false);
                  if (!busy) void deploy();
                }}
              />
            ) : null}
            {deployOut ? <TechnicalDetails className="mt-3" value={deployOut} /> : null}
          </Step>
        </div>

        {/* GitHub (optional) */}
        <section
          data-glass
          aria-labelledby="ship-github"
          className="rounded-2xl border border-border bg-card p-5 sm:p-6"
        >
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="min-w-0">
              <h2 id="ship-github" className="text-sm font-semibold text-foreground">
                GitHub
              </h2>
              <p className="mt-0.5 text-sm text-muted-foreground">
                Optional. Lets Ship add a deploy workflow to your repos.
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2" aria-live="polite">
              {ghLoading ? (
                <StatusBadge tone="muted">Checking...</StatusBadge>
              ) : gh?.connected ? (
                <StatusBadge tone="success">Connected as {gh.login || "your account"}</StatusBadge>
              ) : ghSealed ? (
                <StatusBadge tone="warning">Locked</StatusBadge>
              ) : (
                <StatusBadge tone="muted">Not connected</StatusBadge>
              )}
              <Button variant="ghost" size="sm" disabled={ghBusy || ghLoading} onClick={() => void loadGitHub()}>
                {ghLoading ? "Checking..." : "Check again"}
              </Button>
            </div>
          </div>

          {!ghLoading && gh?.connected ? (
            gh.mode === "pat" ? (
              <div className="mt-4 flex flex-wrap items-center gap-2">
                <p className="text-sm text-muted-foreground">Uses a saved token.</p>
                {confirmRemove ? (
                  <>
                    <span className="text-sm text-foreground">Remove the saved token?</span>
                    <Button variant="destructive" size="sm" disabled={ghBusy} onClick={() => void clearGhPat()}>
                      Remove
                    </Button>
                    <Button variant="ghost" size="sm" disabled={ghBusy} onClick={() => setConfirmRemove(false)}>
                      Cancel
                    </Button>
                  </>
                ) : (
                  <Button variant="outline" size="sm" disabled={ghBusy} onClick={() => setConfirmRemove(true)}>
                    {ghTask === "remove" ? <Spin /> : null}
                    {ghTask === "remove" ? "Removing..." : "Remove token"}
                  </Button>
                )}
              </div>
            ) : gh.mode === "env" ? (
              <p className="mt-4 text-sm text-muted-foreground">
                Uses a token from this computer&apos;s settings. Remove it there and restart OpenVault
                to disconnect.
              </p>
            ) : gh.mode === "gh_cli" ? (
              <p className="mt-4 text-sm text-muted-foreground">
                Signed in with the GitHub CLI. To sign out, run{" "}
                <code className="rounded bg-muted px-1 text-foreground">gh auth logout</code>.
              </p>
            ) : null
          ) : null}

          {!ghLoading && ghSealed ? (
            <WarningCallout
              className="mt-4"
              title="Unlock to use your saved token"
              description="The vault is locked. GitHub CLI sign-in still works."
              actions={
                <Button asChild variant="outline" size="sm">
                  <Link href="/keys">Open Keys</Link>
                </Button>
              }
            />
          ) : null}

          {!ghLoading && !gh?.connected ? (
            <div className="mt-4 space-y-4">
              <div>
                <Button disabled={ghBusy} onClick={() => void connectGhCli()}>
                  {ghTask === "connect" ? <Spin /> : null}
                  {ghTask === "connect" ? "Starting..." : "Sign in with GitHub CLI"}
                </Button>
                {ghCommand ? (
                  <div className="mt-3 flex items-start gap-2 rounded-xl bg-muted/50 p-3">
                    <code className="min-w-0 flex-1 break-all font-mono text-xs text-foreground">
                      {ghCommand}
                    </code>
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
                    {ghTask === "save" ? <Spin /> : null}
                    {ghTask === "save" ? "Saving..." : "Save token"}
                  </Button>
                </div>
                <p id="gh-pat-hint" className="text-xs text-muted-foreground">
                  Create one at{" "}
                  <a
                    className="rounded text-primary underline-offset-4 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
                    href="https://github.com/settings/tokens?type=beta"
                    target="_blank"
                    rel="noreferrer"
                  >
                    github.com/settings/tokens
                  </a>{" "}
                  with repo and workflow access.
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
              className="mt-4"
              value={{
                mode: gh.mode,
                login: gh.login,
                scopes: gh.scopes,
                detail: gh.detail,
                token_from:
                  gh.mode === "env" ? "GITHUB_TOKEN, GH_TOKEN or OPENVAULT_GITHUB_TOKEN" : undefined,
              }}
            />
          ) : null}
        </section>
      </div>
    </PageContainer>
  );
}
