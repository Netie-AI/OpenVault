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
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { PageContainer } from "@/components/ui/PageContainer";
import { PageHeader } from "@/components/ui/PageHeader";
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

/** Short chip names. The backend titles are long and full of jargon. */
const TARGET_LABEL: Record<string, string> = {
  spaceship_ftp: "Spaceship",
  cloudflare_pages: "Cloudflare Pages",
  coolify: "Coolify",
  netlify: "Netlify",
  vps_ssh: "Your own server",
  aws_guide: "AWS (guide only)",
  local_demo: "Practice run",
};

/** One plain sentence per host, shown under the chips. */
const TARGET_TEXT: Record<string, string> = {
  spaceship_ftp: "Uploads your site to the Spaceship hosting you already pay for.",
  cloudflare_pages: "Free hosting for websites. You need a Cloudflare account and an API token.",
  coolify: "Deploys to a Coolify server you run yourself.",
  netlify: "Free hosting for websites. You need a Netlify account and an access token.",
  vps_ssh:
    "We sign in to a server you rent (for example Hetzner or DigitalOcean), set it up and run your app there.",
  aws_guide: "A step-by-step guide for hosting on AWS. Nothing is deployed from here yet.",
  local_demo: "Runs the deploy steps on this computer as a practice. Nothing goes online.",
};

type NextStep = {
  text: string;
  links?: Array<{ href: string; label: string; external?: boolean }>;
};

const KEYS_LINK = { href: "/keys", label: "Open Keys" };
const CLOUDFLARE_TOKEN_LINK = {
  href: "https://dash.cloudflare.com/profile/api-tokens",
  label: "Create a Cloudflare token",
  external: true,
};

/** What to do when a host is not ready, in words a non-engineer can act on. */
const NEXT_STEP: Record<string, NextStep> = {
  cloudflare_pages: {
    text: "Create a Cloudflare API token with the Cloudflare Pages: Edit permission, save it on the Keys page, then press Check again.",
    links: [CLOUDFLARE_TOKEN_LINK, KEYS_LINK],
  },
  netlify: {
    text: "Add your Netlify access token on the Keys page, then press Check again.",
    links: [KEYS_LINK],
  },
  coolify: {
    text: "Coolify is not set up on this computer yet. It needs your Coolify server address and an access token. The technical details list the settings.",
  },
  spaceship_ftp: {
    text: "Spaceship hosting is not set up on this computer yet. It needs your FTP host, user name and password. The technical details list the settings.",
  },
  vps_ssh: {
    text: "Type your server's IP address or name in the box above, then press Check this server.",
  },
  aws_guide: {
    text: "AWS cannot be deployed from here yet. Open the AWS setup guide instead.",
    links: [{ href: "/ship/cicd", label: "Open the AWS guide" }],
  },
};

/** Cloudflare can be blocked by more than a missing token; match the advice to the blocker. */
function nextStep(target: string, blocker = ""): NextStep | undefined {
  if (target === "cloudflare_pages") {
    const b = blocker.toLowerCase();
    if (b.includes("account id")) {
      return {
        text: "Cloudflare also needs your account ID on this computer. Open any domain in the Cloudflare dashboard; the account ID is on its Overview page. The technical details name the setting.",
      };
    }
    if (b.includes("wrangler")) {
      return {
        text: "Cloudflare's upload tool (wrangler) is not installed on this computer. Install it with npm install -g wrangler, then press Check again.",
      };
    }
    if (b.includes("rejected")) {
      return {
        text: "Cloudflare did not accept the saved token. Create a new one with the Cloudflare Pages: Edit permission, save it on the Keys page, then press Check again.",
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
  fullstack: "Full app (website and server)",
};

function appTypeName(stack: Stack): string {
  const id = stack.framework || stack.primary || "";
  if (id === "static") return "Plain website";
  if (!id || id === "unknown") return "Not sure yet";
  return frameworks.find((fw) => fw.id === id)?.name || id;
}

function suggestionText(rec: Recommend, stack: Stack | null): string {
  const label = TARGET_LABEL[rec.target || ""] || rec.target || "this host";
  const kind = stack?.category || stack?.primary;
  if (rec.target === "cloudflare_pages" && kind === "static") {
    return "We suggest Cloudflare Pages because your project is a plain website, and it hosts websites for free.";
  }
  if (rec.target === "local_demo") {
    return "We suggest a practice run first. Nothing goes online.";
  }
  return `We suggest ${label} for this kind of project.`;
}

function isAbsolutePath(p: string): boolean {
  return /^[a-zA-Z]:[\\/]/.test(p) || p.startsWith("/") || p.startsWith("\\\\");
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
    <details className="mt-3 text-xs text-muted-foreground">
      <summary className="cursor-pointer select-none hover:text-foreground">Technical details</summary>
      <pre className="mt-2 max-h-64 overflow-auto whitespace-pre-wrap break-all rounded-lg border border-border bg-background p-3 font-mono text-[11px]">
        {typeof value === "string" ? value : JSON.stringify(value, null, 2)}
      </pre>
    </details>
  );
}

function StepCard({
  n,
  title,
  description,
  children,
  className,
  ...rest
}: {
  n?: number;
  title: string;
  description?: ReactNode;
  children: ReactNode;
  className?: string;
} & HTMLAttributes<HTMLElement>) {
  return (
    <section
      data-glass
      className={cn("rounded-2xl border border-border bg-card p-5", className)}
      {...rest}
    >
      <div className="mb-4 flex items-start gap-3">
        {n ? (
          <span className="flex size-6 shrink-0 items-center justify-center rounded-full bg-muted text-xs font-semibold text-foreground">
            {n}
          </span>
        ) : null}
        <div className="min-w-0">
          <h2 className="text-sm font-semibold text-foreground">{title}</h2>
          {description ? (
            <p className="mt-0.5 text-xs text-muted-foreground">{description}</p>
          ) : null}
        </div>
      </div>
      {children}
    </section>
  );
}

function Working({ text }: { text: string }) {
  return (
    <p className="mt-3 flex items-center gap-2 text-xs text-muted-foreground" role="status">
      <Loader2 className="size-3.5 animate-spin" aria-hidden />
      {text}
    </p>
  );
}

function NoticeLine({ notice }: { notice: Notice }) {
  if (!notice) return null;
  const tone =
    notice.tone === "danger" ? "text-danger" : notice.tone === "success" ? "text-success" : "text-muted-foreground";
  return <p className={`mt-3 text-sm ${tone}`}>{notice.text}</p>;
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
  const [busy, setBusy] = useState(false);
  const [phase, setPhase] = useState<{ card: 1 | 2 | 3; text: string } | null>(null);
  const [dragOver, setDragOver] = useState(false);

  const [gh, setGh] = useState<GitHubStatus | null>(null);
  const [ghLoading, setGhLoading] = useState(true);
  const [ghBusy, setGhBusy] = useState(false);
  const [ghNotice, setGhNotice] = useState<Notice>(null);
  const [ghNeedsAdmin, setGhNeedsAdmin] = useState(false);
  const [ghCommand, setGhCommand] = useState("");
  const [copied, setCopied] = useState(false);
  const [pat, setPat] = useState("");

  /** The path we last ran detection for; leaving the field unchanged must not redo it. */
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
    try {
      const data = await apiGet<GitHubStatus>("/api/ship/github/status", { timeoutMs: 30_000 });
      setGh(data);
    } catch (e) {
      setGh(null);
      setGhNotice({ tone: "danger", text: `Could not check GitHub. ${describeError(e)}` });
    } finally {
      setGhLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadTargets();
    void loadGitHub();
  }, [loadTargets, loadGitHub]);

  async function connectGhCli() {
    setGhBusy(true);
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
          text: "Run this command in a terminal on this computer. A browser window opens so you can sign in to GitHub. Then press Check again.",
        });
      } else {
        setGhCommand("");
        const missing = (out.error || "").toLowerCase().includes("not found");
        setGhNotice({
          tone: "danger",
          text: missing
            ? "The GitHub CLI is not installed on this computer. Install it from cli.github.com, or paste a GitHub access token below."
            : `Could not start the GitHub sign-in. ${out.error || "Try again."}`,
        });
      }
    } catch (e) {
      setGhNotice({ tone: "danger", text: describeError(e) });
    } finally {
      setGhBusy(false);
    }
  }

  async function copyCommand() {
    try {
      await navigator.clipboard.writeText(ghCommand);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    } catch {
      setCopied(false);
    }
  }

  function ghActionError(e: unknown, action: string) {
    if (isApiError(e) && e.status === 401) {
      setGhNeedsAdmin(true);
      return;
    }
    if (isApiError(e) && e.status === 403) {
      setGhNotice({
        tone: "danger",
        text: `Could not ${action}: the vault is locked. Unlock it on the Keys page, then try again.`,
      });
      return;
    }
    if (isApiError(e) && e.status === 400) {
      setGhNotice({ tone: "danger", text: `GitHub did not accept that token: ${e.message}` });
      return;
    }
    setGhNotice({ tone: "danger", text: `Could not ${action}. ${describeError(e)}` });
  }

  async function saveGhPat() {
    if (!pat.trim()) {
      setGhNotice({ tone: "danger", text: "Paste a GitHub access token first." });
      return;
    }
    setGhBusy(true);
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
          ? { tone: "success", text: `Token saved. Connected to GitHub as ${out.login || "your account"}.` }
          : { tone: "danger", text: "Token saved, but GitHub did not accept it. Check the token and try again." },
      );
    } catch (e) {
      ghActionError(e, "save the token");
    } finally {
      setGhBusy(false);
    }
  }

  async function clearGhPat() {
    setGhBusy(true);
    setGhNotice(null);
    setGhNeedsAdmin(false);
    try {
      const out = await apiFetch<GitHubStatus>("/api/ship/github/pat", { method: "DELETE" });
      setGh(out);
      setGhNotice({ tone: "success", text: "Saved GitHub token removed." });
    } catch (e) {
      ghActionError(e, "remove the token");
    } finally {
      setGhBusy(false);
    }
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
      setHostErr(`Could not check the host. ${describeError(e)}`);
    }
  }

  async function afterPath(projectPath: string, detected?: Stack, force = false) {
    const p = projectPath.trim();
    if (!p) return;
    if (!force && p === detectedPathRef.current && stack) return;
    setPath(p);
    setProjectNotice(null);
    setDeployErr("");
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
    setBusy(true);
    setPhase({ card: 1, text: "Checking your project…" });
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
      setPhase({ card: 2, text: "Choosing where to host it…" });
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
      setPhase({ card: 2, text: "Checking the host is ready…" });
      await runPreflight(nextTarget);
    } catch (e) {
      detectedPathRef.current = "";
      setStack(null);
      setRecommend(null);
      setPreflight(null);
      setProjectNotice({ tone: "danger", text: `Could not check this project. ${describeError(e)}` });
    } finally {
      setBusy(false);
      setPhase(null);
    }
  }

  async function pickFolder() {
    setBusy(true);
    setProjectNotice(null);
    setPhase({ card: 1, text: "Pick a folder in the window that opened…" });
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
        setProjectNotice({
          tone: "info",
          text: "No folder picked. Paste the folder path or upload a zip instead.",
        });
      } else {
        setProjectNotice({
          tone: "danger",
          text: `The folder window did not work (${data.error}). Paste the folder path instead.`,
        });
      }
    } catch (e) {
      setProjectNotice({ tone: "danger", text: `Could not open the folder window. ${describeError(e)}` });
    } finally {
      setBusy(false);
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
    setBusy(true);
    setProjectNotice(null);
    setPhase({ card: 1, text: `Uploading ${file.name}…` });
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
        throw new Error(`The upload failed (error ${res.status}). Try again, or pick the folder instead.`);
      }
      if (body.ok === false) {
        const reason = body.results?.find((r) => r.ok === false)?.error || "";
        throw new Error(
          reason.toLowerCase().includes("zip")
            ? "That file is not a valid zip. Zip your project folder and try again."
            : `The upload failed${reason ? ` (${reason})` : ""}. Try again, or pick the folder instead.`,
        );
      }
      setPhase({ card: 1, text: "Reading the zip…" });
      const scan = await apiPost<{ ok?: boolean; staging_dir?: string; stack?: Stack; error?: string }>(
        `/api/ship/library/upload-session/${session.session_id}/scan`,
      );
      if (!scan.ok || !scan.staging_dir) {
        throw new Error("We could not read that zip. Check it is a .zip of your project folder.");
      }
      staged = { dir: scan.staging_dir, stack: scan.stack };
    } catch (e) {
      setProjectNotice({
        tone: "danger",
        text: isApiError(e) ? `The upload failed. ${describeError(e)}` : e instanceof Error ? e.message : String(e),
      });
    } finally {
      setBusy(false);
      setPhase(null);
    }
    if (staged) {
      setZipName(file.name);
      await afterPath(staged.dir, staged.stack, true);
    }
  }

  async function changeTarget(next: string) {
    userPickedRef.current = true;
    setTarget(next);
    targetRef.current = next;
    setDeployOut(null);
    setDeployErr("");
    setPreflight(null);
    setBusy(true);
    setPhase({ card: 2, text: "Checking the host is ready…" });
    try {
      await runPreflight(next);
    } finally {
      setBusy(false);
      setPhase(null);
    }
  }

  async function recheckHost() {
    setBusy(true);
    setPhase({ card: 2, text: target === "vps_ssh" ? "Checking your server…" : "Checking the host is ready…" });
    try {
      await runPreflight(target);
    } finally {
      setBusy(false);
      setPhase(null);
    }
  }

  async function deploy() {
    if (!path.trim() || !stack) {
      setDeployErr("Pick a folder or upload a zip first.");
      return;
    }
    if (!preflight?.ready) {
      setDeployErr("The host is not ready yet. Fix the item in step 2, then deploy.");
      return;
    }
    setBusy(true);
    setDeployErr("");
    setDeployOut(null);
    setPhase({ card: 3, text: "Deploying… this can take a few minutes." });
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
          ? "Your monthly hosting spend limit has been reached, so the deploy did not start."
          : `The deploy did not start.${reason ? ` ${reason}.` : ""} The technical details below have more.`,
      );
    } catch (e) {
      if (isApiError(e) && e.status === 409) {
        setDeployErr("A deploy for this project is already running. Wait for it to finish, then try again.");
      } else if (isApiError(e) && e.status === 401) {
        setDeployErr(
          "This deploy needs the admin token. Paste it on the Providers page, then press Deploy again.",
        );
      } else {
        setDeployErr(`The deploy did not start. ${describeError(e)}`);
      }
    } finally {
      setBusy(false);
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

  let deployHint = "";
  if (!stack) deployHint = "Pick your project in step 1 first.";
  else if (!preflight) deployHint = "Choose where to host it in step 2 first.";
  else if (!ready) deployHint = "The host is not ready yet. Fix the item in step 2, then deploy.";
  else if (practice) deployHint = "This is a practice run. Nothing goes online.";
  else deployHint = `This puts your project online with ${targetLabel}.`;

  return (
    <PageContainer>
      <PageHeader
        title="Ship"
        description="Put a website or app from this computer online. Pick the project folder, check the host is ready, then press Deploy."
      />

      <div className="space-y-5">
        {/* 1. Project */}
        <StepCard
          n={1}
          title="Pick your project"
          description="Choose the folder your app lives in, or upload it as a .zip. You can also drop a .zip on this card."
          className={cn(dragOver && "ring-2 ring-ring/40")}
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
              <FolderOpen />
              Choose folder
            </Button>
            <Button
              asChild
              variant="outline"
              className={cn(busy && "pointer-events-none opacity-50")}
            >
              <label aria-disabled={busy}>
                <Upload />
                Upload zip
                <input
                  type="file"
                  accept=".zip,application/zip"
                  className="hidden"
                  disabled={busy}
                  onChange={(e) => {
                    const f = e.target.files?.[0];
                    if (f) void onZip(f);
                    e.target.value = "";
                  }}
                />
              </label>
            </Button>
          </div>

          <div className="mt-4 space-y-2">
            <Label htmlFor="ship-path">Or type the project folder</Label>
            <div className="flex flex-wrap gap-2 sm:flex-nowrap">
              <Input
                id="ship-path"
                value={path}
                onChange={(e) => {
                  setPath(e.target.value);
                  setZipName("");
                }}
                onBlur={() => void afterPath(path)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") void afterPath(path);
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
                Use this folder
              </Button>
            </div>
          </div>

          {phase?.card === 1 ? <Working text={phase.text} /> : null}
          <NoticeLine notice={projectNotice} />

          {stack ? (
            <div className="mt-4 rounded-xl border border-border bg-background/50 p-4">
              <div className="flex flex-wrap items-center gap-2">
                <Pill tone="success">Project found</Pill>
                {zipName ? <span className="text-xs text-muted-foreground">From {zipName}</span> : null}
              </div>
              <dl className="mt-3 grid gap-3 text-sm sm:grid-cols-3">
                <div>
                  <dt className="text-xs text-muted-foreground">App type</dt>
                  <dd className="font-medium text-foreground">{appTypeName(stack)}</dd>
                </div>
                <div>
                  <dt className="text-xs text-muted-foreground">Kind</dt>
                  <dd className="font-medium text-foreground">
                    {CATEGORY_TEXT[stack.category || ""] || "Not sure yet"}
                  </dd>
                </div>
                <div>
                  <dt className="text-xs text-muted-foreground">Build command</dt>
                  <dd className="break-all font-mono text-xs text-foreground">
                    {stack.build_command || <span className="font-sans text-sm">None needed</span>}
                  </dd>
                </div>
              </dl>
              <TechnicalDetails value={stack} />
            </div>
          ) : !projectNotice && phase?.card !== 1 ? (
            <p className="mt-4 text-sm text-muted-foreground">
              We work out what kind of app it is, suggest where to host it, and check the host is
              ready before you deploy.
            </p>
          ) : null}
        </StepCard>

        {/* 2. Host */}
        <StepCard
          n={2}
          title="Where to host it"
          description={
            recommend ? suggestionText(recommend, stack) : "Pick a host. We check it is ready before you deploy."
          }
        >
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
                    "inline-flex items-center gap-1.5 rounded-full border px-3 py-1.5 text-xs transition-colors disabled:opacity-50",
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

          <p className="mt-3 text-sm text-muted-foreground">
            {TARGET_TEXT[target] || chips.find((c) => c.id === target)?.blurb}
          </p>

          {target === "vps_ssh" ? (
            <div className="mt-4 space-y-2">
              <Label htmlFor="ship-vps">Your server (IP address or name)</Label>
              <div className="flex flex-wrap gap-2 sm:flex-nowrap">
                <Input
                  id="ship-vps"
                  value={vpsHost}
                  onChange={(e) => setVpsHost(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && vpsHost.trim()) void recheckHost();
                  }}
                  placeholder="203.0.113.10"
                  disabled={busy}
                  className="min-w-0"
                />
                <Button
                  variant="outline"
                  disabled={busy || !vpsHost.trim()}
                  onClick={() => void recheckHost()}
                >
                  Check this server
                </Button>
              </div>
              <p className="text-xs text-muted-foreground">
                We sign in with your SSH key, set the server up, build your app there and turn on
                HTTPS once your domain points to this address.
              </p>
            </div>
          ) : null}

          {target === "spaceship_ftp" ? (
            <p className="mt-3 rounded-xl border border-border bg-background/50 p-3 text-xs text-muted-foreground">
              Publishing to Spaceship must be turned on for this computer first. We only show a live
              link after we have checked the site answers, and we never upload a .env file to the
              public folder.
            </p>
          ) : null}

          {phase?.card === 2 ? <Working text={phase.text} /> : null}
          {hostErr ? <p className="mt-3 text-sm text-danger">{hostErr}</p> : null}

          {preflight && phase?.card !== 2 ? (
            <div
              className={cn(
                "mt-4 rounded-xl border p-4",
                ready ? "border-success-border bg-success-bg/40" : "border-warning-border bg-warning-bg/40",
              )}
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <Pill tone={ready ? "success" : "warning"}>{ready ? "Ready to deploy" : "Not ready yet"}</Pill>
                <Button variant="outline" size="sm" disabled={busy} onClick={() => void recheckHost()}>
                  Check again
                </Button>
              </div>
              {!ready ? (
                <div className="mt-2 text-sm text-foreground">
                  <p>{next?.text || "This host is not set up yet. The technical details say what is missing."}</p>
                  {next?.links?.length ? (
                    <div className="mt-1 flex flex-wrap gap-x-4 gap-y-1">
                      {next.links.map((l) =>
                        l.external ? (
                          <a
                            key={l.href}
                            href={l.href}
                            target="_blank"
                            rel="noreferrer"
                            className="inline-flex items-center gap-1 text-sm text-primary underline-offset-4 hover:underline"
                          >
                            {l.label}
                            <ExternalLink className="size-3" aria-hidden />
                          </a>
                        ) : (
                          <Link
                            key={l.href}
                            href={l.href}
                            className="inline-block text-sm text-primary underline-offset-4 hover:underline"
                          >
                            {l.label}
                          </Link>
                        ),
                      )}
                    </div>
                  ) : null}
                </div>
              ) : (
                <p className="mt-2 text-sm text-foreground">
                  {practice ? "Ready for a practice run." : `${targetLabel} is set up and answering.`}
                </p>
              )}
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
        </StepCard>

        {/* 3. Deploy */}
        <StepCard n={3} title="Deploy" description={deployHint}>
          <div className="space-y-2">
            <Label htmlFor="ship-host">Your web address (optional)</Label>
            <Input
              id="ship-host"
              value={hostname}
              onChange={(e) => setHostname(e.target.value)}
              placeholder="app.yourdomain.com"
              disabled={busy}
            />
            <p className="text-xs text-muted-foreground">
              Leave it empty to use the address the host gives you.
            </p>
          </div>
          <div className="mt-4 flex flex-wrap items-center gap-3">
            <Button disabled={busy || !stack || !ready} onClick={() => void deploy()}>
              <Rocket />
              Deploy
            </Button>
          </div>
          {phase?.card === 3 ? <Working text={phase.text} /> : null}
          {deployErr ? <p className="mt-3 text-sm text-danger">{deployErr}</p> : null}
          {deployOut ? <TechnicalDetails value={deployOut} /> : null}
        </StepCard>

        {/* GitHub (optional) */}
        <StepCard
          title="GitHub (optional)"
          description="Connect GitHub so Ship can see your repositories and add a deploy workflow. Folder and zip deploys work without it."
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            {ghLoading ? (
              <span className="inline-flex items-center gap-2 text-sm text-muted-foreground">
                <Loader2 className="size-3.5 animate-spin" aria-hidden />
                Checking GitHub…
              </span>
            ) : gh?.connected ? (
              <Pill tone="success">Connected as {gh.login || "your account"}</Pill>
            ) : ghSealed ? (
              <Pill tone="warning">Vault locked</Pill>
            ) : (
              <Pill tone="muted">Not connected yet</Pill>
            )}
            <Button variant="outline" size="sm" disabled={ghBusy || ghLoading} onClick={() => void loadGitHub()}>
              Check again
            </Button>
          </div>

          {!ghLoading && gh?.connected ? (
            gh.mode === "pat" ? (
              <div className="mt-3 flex flex-wrap items-center gap-2">
                <p className="text-sm text-muted-foreground">Connected with a saved access token.</p>
                <Button variant="ghost" size="sm" disabled={ghBusy} onClick={() => void clearGhPat()}>
                  Remove saved token
                </Button>
              </div>
            ) : gh.mode === "env" ? (
              <p className="mt-3 text-sm text-muted-foreground">
                Connected with a GitHub token set in this computer&apos;s environment settings. To
                disconnect, remove it there and restart OpenVault. The technical details name it.
              </p>
            ) : gh.mode === "gh_cli" ? (
              <p className="mt-3 text-sm text-muted-foreground">
                Signed in with the GitHub CLI on this computer. To sign out, run{" "}
                <code className="rounded bg-muted px-1 text-foreground">gh auth logout</code> in a
                terminal.
              </p>
            ) : (
              <p className="mt-3 text-sm text-muted-foreground">Connected to GitHub.</p>
            )
          ) : null}

          {!ghLoading && ghSealed ? (
            <WarningCallout
              className="mt-4"
              title="Unlock the vault to use your saved GitHub token"
              description="Your GitHub token is saved in the vault, and the vault is locked. Unlock it on the Keys page, then press Check again. Signing in with the GitHub CLI below works while the vault is locked."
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
                  {ghBusy ? <Loader2 className="animate-spin" aria-hidden /> : null}
                  Connect with GitHub CLI
                </Button>
                {ghCommand ? (
                  <div className="mt-3 flex items-start gap-2 rounded-xl border border-border bg-background p-3">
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
                <Label htmlFor="gh-pat">Or paste a GitHub access token</Label>
                <div className="flex flex-wrap gap-2 sm:flex-nowrap">
                  <Input
                    id="gh-pat"
                    type="password"
                    autoComplete="off"
                    value={pat}
                    onChange={(e) => setPat(e.target.value)}
                    placeholder="github_pat_…"
                    disabled={ghBusy}
                    className="min-w-0"
                  />
                  <Button variant="outline" disabled={ghBusy || !pat.trim()} onClick={() => void saveGhPat()}>
                    Save token
                  </Button>
                </div>
                <p className="text-xs text-muted-foreground">
                  Create one at{" "}
                  <a
                    className="text-primary underline-offset-4 hover:underline"
                    href="https://github.com/settings/tokens?type=beta"
                    target="_blank"
                    rel="noreferrer"
                  >
                    github.com/settings/tokens
                  </a>{" "}
                  with access to your repositories and workflows.
                </p>
              </div>
            </div>
          ) : null}

          {ghNeedsAdmin ? (
            <WarningCallout
              className="mt-4"
              title="Saving a GitHub token needs this browser signed in"
              description="Sign this browser in once on the Settings page, then come back and try again. Signing in with the GitHub CLI does not need it."
              actions={
                <Button asChild variant="outline" size="sm">
                  <Link href="/settings">Open Settings</Link>
                </Button>
              }
            />
          ) : null}
          <NoticeLine notice={ghNotice} />

          {gh ? (
            <TechnicalDetails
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
        </StepCard>
      </div>
    </PageContainer>
  );
}
