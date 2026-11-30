"use client";

/**
 * Ship: deploy a project from this machine to the user's own hosting account.
 *
 * Flow: pick a project (folder or zip), detect the stack, recommend a host,
 * preflight that host, then Deploy. Deploy stays disabled until preflight
 * passes; a started deploy lands on /ship/deploy/[id] for the live log.
 */

import { useCallback, useEffect, useRef, useState, type DragEvent, type ReactNode } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  Check,
  CircleCheck,
  CircleX,
  Copy,
  ExternalLink,
  FolderOpen,
  GitBranch,
  History,
  Loader2,
  RefreshCw,
  Rocket,
  TriangleAlert,
  Upload,
  Workflow,
} from "lucide-react";
import {
  LONG_TIMEOUT_MS,
  apiDelete,
  apiGet,
  apiPost,
  apiPut,
  isApiError,
  isNotFound,
  ovUrl,
} from "@/lib/api/client";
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
  type Tone,
} from "@/components/ui/Panel";
import { AdminAccessBar } from "@/app/keys/AdminAccessBar";
import { cn } from "@/lib/utils";
import {
  ADMIN_NEEDED,
  baseName,
  deployLabel,
  deployTone,
  describeShipError,
  fixForError,
  formatWhen,
  isSealedError,
  needsAdminAccess,
  readRecentDeploys,
  rememberDeploy,
  targetLabel,
  writeRecentDeploys,
  type FixLink,
  type ShipStep,
} from "./shipShared";

type Stack = {
  project_path?: string;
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
  warnings?: string[];
};

type Recommend = {
  target?: string;
  reason?: string;
};

type Preflight = {
  ready?: boolean;
  blocker?: string;
  facts?: Record<string, string>;
  real_publish?: boolean;
};

type TargetCard = {
  id: string;
  title: string;
  blurb: string;
  instant_host?: boolean;
  estimated_min_usd?: number;
  sponsored?: boolean;
  register_url?: string;
};

type Budget = {
  monthly_cap_usd?: number;
  spent_usd_estimate?: number;
  soft_warn_pct?: number;
  hard_stop?: boolean;
  remaining_usd?: number;
  blocked?: boolean;
  warn?: boolean;
};

type GitHubStatus = {
  connected?: boolean;
  mode?: string;
  login?: string | null;
  scopes?: string[];
  detail?: string;
};

type GitHubConnectStart = {
  ok?: boolean;
  command?: string;
  error?: string;
  pat_url?: string;
};

type Deployment = {
  deployment_id?: string;
  target?: string;
  project_path?: string;
  hostname?: string;
  status?: string;
  public_url?: string;
  created_at?: number;
  steps?: ShipStep[];
};

type EngineResult = {
  ok?: boolean;
  error?: string;
  deployment?: Deployment;
  budget?: Budget;
};

type Message = { tone: Tone; text: string; fix?: FixLink | null };

const DEFAULT_TARGET = "cloudflare_pages";
const PAT_SCOPES_URL = "https://github.com/settings/tokens?type=beta";

const CATEGORY_LABELS: Record<string, string> = {
  static: "Static site",
  backend: "Server app",
  fullstack: "Full-stack app",
  frontend: "Frontend app",
};

const MODE_LABELS: Record<string, string> = {
  gh_cli: "gh CLI",
  pat: "saved token",
  env: "environment token",
};

function categoryLabel(category: string | undefined): string {
  if (!category) return "Unknown";
  return CATEGORY_LABELS[category] ?? category.charAt(0).toUpperCase() + category.slice(1);
}

function formatUsd(value: number | undefined): string {
  if (value === undefined || !Number.isFinite(value)) return "$0";
  return `$${value % 1 === 0 ? value.toFixed(0) : value.toFixed(2)}`;
}

export default function ShipPage() {
  const router = useRouter();

  const [path, setPath] = useState("");
  const [hostname, setHostname] = useState("");
  // Only the vps_ssh target uses this: the box we manage on the user's behalf.
  const [vpsHost, setVpsHost] = useState("");

  const [stack, setStack] = useState<Stack | null>(null);
  const [recommend, setRecommend] = useState<Recommend | null>(null);
  const [projectPhase, setProjectPhase] = useState("");
  const [projectMsg, setProjectMsg] = useState<Message | null>(null);
  const [dragging, setDragging] = useState(false);
  const fileRef = useRef<HTMLInputElement | null>(null);
  const detectedPathRef = useRef("");

  const [targets, setTargets] = useState<TargetCard[] | null>(null);
  const [targetsErr, setTargetsErr] = useState("");
  const [target, setTarget] = useState(DEFAULT_TARGET);
  const [preflight, setPreflight] = useState<Preflight | null>(null);
  const [preflightBusy, setPreflightBusy] = useState(false);
  const [preflightErr, setPreflightErr] = useState("");
  const preflightSeq = useRef(0);
  const checkedVpsRef = useRef("");

  const [budget, setBudget] = useState<Budget | null>(null);
  const [capDraft, setCapDraft] = useState("");
  const [capBusy, setCapBusy] = useState(false);
  const [capMsg, setCapMsg] = useState<Message | null>(null);

  const [deployBusy, setDeployBusy] = useState(false);
  const [deployMsg, setDeployMsg] = useState<Message | null>(null);

  const [gh, setGh] = useState<GitHubStatus | null>(null);
  const [ghLoading, setGhLoading] = useState(true);
  const [ghBusy, setGhBusy] = useState<"connect" | "save" | "clear" | null>(null);
  const [ghMsg, setGhMsg] = useState<Message | null>(null);
  const [ghCommand, setGhCommand] = useState("");
  const [ghCopied, setGhCopied] = useState(false);
  const [pat, setPat] = useState("");

  const [recent, setRecent] = useState<Deployment[] | null>(null);
  const [recentErr, setRecentErr] = useState("");

  const [needsAdmin, setNeedsAdmin] = useState(false);
  const retryRef = useRef<(() => void) | null>(null);

  const requestAdmin = useCallback((retry?: () => void) => {
    retryRef.current = retry ?? null;
    setNeedsAdmin(true);
  }, []);

  function onAdminSaved() {
    setNeedsAdmin(false);
    const retry = retryRef.current;
    retryRef.current = null;
    retry?.();
  }

  const runPreflight = useCallback(async (next: string, vps: string) => {
    const seq = ++preflightSeq.current;
    setPreflightBusy(true);
    setPreflightErr("");
    checkedVpsRef.current = vps.trim();
    try {
      const pre = await apiPost<Preflight>("/api/ship/preflight", {
        target: next,
        vps_host: vps.trim(),
      });
      if (seq === preflightSeq.current) setPreflight(pre);
    } catch (e) {
      if (seq !== preflightSeq.current) return;
      setPreflight(null);
      setPreflightErr(describeShipError(e, "Could not check this host"));
    } finally {
      if (seq === preflightSeq.current) setPreflightBusy(false);
    }
  }, []);

  const loadTargets = useCallback(async () => {
    setTargetsErr("");
    try {
      const data = await apiGet<{ targets?: TargetCard[]; budget?: Budget }>("/api/ship/targets");
      setTargets(data.targets ?? []);
      if (data.budget) {
        setBudget(data.budget);
        setCapDraft(String(data.budget.monthly_cap_usd ?? ""));
      }
    } catch (e) {
      setTargets((prev) => prev ?? []);
      setTargetsErr(describeShipError(e, "Could not load hosts"));
    }
  }, []);

  const loadGitHub = useCallback(async () => {
    setGhLoading(true);
    try {
      // The status route asks api.github.com, which can take a while.
      const data = await apiGet<GitHubStatus>("/api/ship/github/status", { timeoutMs: 30_000 });
      setGh(data);
      setGhMsg((prev) => (prev?.tone === "error" ? null : prev));
      if (data.connected) setGhCommand("");
    } catch (e) {
      setGh(null);
      setGhMsg({ tone: "error", text: describeShipError(e, "Could not read the GitHub connection") });
    } finally {
      setGhLoading(false);
    }
  }, []);

  const loadRecent = useCallback(async () => {
    const ids = readRecentDeploys();
    setRecentErr("");
    if (ids.length === 0) {
      setRecent([]);
      return;
    }
    setRecent(null);
    const results = await Promise.allSettled(
      ids.map((id) => apiGet<Deployment>(`/api/ship/engine/${encodeURIComponent(id)}`)),
    );
    const found: Deployment[] = [];
    const keep: string[] = [];
    let failed = 0;
    results.forEach((res, i) => {
      if (res.status === "fulfilled") {
        found.push(res.value);
        keep.push(ids[i]);
      } else if (!isNotFound(res.reason)) {
        failed += 1;
        keep.push(ids[i]);
      }
    });
    writeRecentDeploys(keep);
    setRecent(found);
    if (failed > 0 && found.length === 0) {
      setRecentErr("Could not load recent deploys. Check that the OpenVault API is running, then refresh.");
    }
  }, []);

  useEffect(() => {
    void loadTargets();
    void loadGitHub();
    void loadRecent();
    void runPreflight(DEFAULT_TARGET, "");
  }, [loadTargets, loadGitHub, loadRecent, runPreflight]);

  useEffect(() => {
    if (!ghCopied) return;
    const t = window.setTimeout(() => setGhCopied(false), 2000);
    return () => window.clearTimeout(t);
  }, [ghCopied]);

  async function afterPath(projectPath: string, detected?: Stack) {
    const trimmed = projectPath.trim();
    if (!trimmed) return;
    detectedPathRef.current = trimmed;
    setPath(trimmed);
    setProjectMsg(null);
    setDeployMsg(null);
    setProjectPhase("Detecting the stack…");
    let nextTarget = "";
    try {
      const st =
        detected ??
        (await apiPost<Stack>("/api/detect", { project_path: trimmed }, { timeoutMs: 60_000 }));
      if (st.signals?.includes("path_missing_or_not_dir")) {
        setStack(null);
        setRecommend(null);
        setProjectMsg({
          tone: "error",
          text: "That folder was not found on this machine. Check the path and try again.",
        });
        return;
      }
      setStack(st);
      setProjectPhase("Picking a host…");
      const rec = await apiPost<Recommend>("/api/ship/recommend", {
        project_path: trimmed,
        stack: st,
        vps_host: vpsHost.trim(),
      });
      setRecommend(rec);
      nextTarget = rec.target || target;
      setTarget(nextTarget);
    } catch (e) {
      setStack(null);
      setRecommend(null);
      setProjectMsg({ tone: "error", text: describeShipError(e, "Could not read that project") });
    } finally {
      setProjectPhase("");
    }
    if (nextTarget) await runPreflight(nextTarget, vpsHost);
  }

  async function pickFolder() {
    setProjectMsg(null);
    setProjectPhase("Waiting for the folder picker…");
    try {
      const data = await apiPost<{ ok?: boolean; path?: string; error?: string | null }>(
        "/api/ship/pick-folder",
        undefined,
        { timeoutMs: LONG_TIMEOUT_MS },
      );
      if (data.ok && data.path) {
        setProjectPhase("");
        await afterPath(data.path);
        return;
      }
      setProjectMsg(
        !data.error || data.error === "cancelled"
          ? { tone: "neutral", text: "No folder picked. Paste a path or upload a zip instead." }
          : {
              tone: "error",
              text: `The folder picker did not open (${data.error}). Paste the path instead.`,
            },
      );
    } catch (e) {
      setProjectMsg({ tone: "error", text: describeShipError(e, "The folder picker did not open") });
    } finally {
      setProjectPhase((p) => (p === "Waiting for the folder picker…" ? "" : p));
    }
  }

  async function onZip(file: File) {
    if (!/\.zip$/i.test(file.name)) {
      setProjectMsg({ tone: "error", text: "That is not a .zip file. Zip the project folder and try again." });
      return;
    }
    setProjectMsg(null);
    setProjectPhase("Uploading the zip…");
    let scanned: { dir: string; stack?: Stack } | null = null;
    try {
      const session = await apiPost<{ session_id: string }>("/api/ship/library/upload-session");
      const form = new FormData();
      form.append("file", file, file.name);
      // Multipart body: apiFetch only sends JSON, so this one call uses fetch
      // directly, still through the same-origin /ov-api rewrite.
      const ac = new AbortController();
      const timer = window.setTimeout(() => ac.abort(), LONG_TIMEOUT_MS);
      let res: Response;
      try {
        res = await fetch(
          ovUrl(`/api/ship/library/upload-session/${encodeURIComponent(session.session_id)}/files`),
          { method: "POST", body: form, cache: "no-store", signal: ac.signal },
        );
      } finally {
        window.clearTimeout(timer);
      }
      const body: unknown = await res.json().catch(() => null);
      if (!res.ok) {
        const detail =
          body && typeof body === "object" && typeof (body as { detail?: unknown }).detail === "string"
            ? (body as { detail: string }).detail
            : `the server answered ${res.status}`;
        throw new Error(`Upload failed: ${detail}. Try the zip again.`);
      }
      if (body && typeof body === "object" && (body as { ok?: unknown }).ok === false) {
        throw new Error("The zip could not be unpacked. Check it opens on this machine, then try again.");
      }
      setProjectPhase("Reading the zip…");
      const scan = await apiPost<{ ok?: boolean; staging_dir?: string; stack?: Stack; error?: string }>(
        `/api/ship/library/upload-session/${encodeURIComponent(session.session_id)}/scan`,
      );
      if (!scan.ok || !scan.staging_dir) {
        throw new Error(scan.error ? `Could not read the zip: ${scan.error}.` : "Could not read the zip.");
      }
      scanned = { dir: scan.staging_dir, stack: scan.stack };
    } catch (e) {
      const text =
        e instanceof DOMException && e.name === "AbortError"
          ? "The upload took too long and was stopped. Try a smaller zip."
          : isApiError(e)
            ? describeShipError(e, "Upload failed")
            : e instanceof Error
              ? e.message
              : "Upload failed.";
      setProjectMsg({ tone: "error", text });
    } finally {
      setProjectPhase("");
    }
    if (scanned) await afterPath(scanned.dir, scanned.stack);
  }

  function onDrop(ev: DragEvent<HTMLDivElement>) {
    ev.preventDefault();
    setDragging(false);
    const file = ev.dataTransfer.files?.[0];
    if (file) void onZip(file);
  }

  function changeTarget(next: string) {
    setTarget(next);
    setDeployMsg(null);
    void runPreflight(next, vpsHost);
  }

  async function deploy() {
    if (!path.trim()) {
      setDeployMsg({ tone: "error", text: "Choose a project first." });
      return;
    }
    if (path.trim() !== detectedPathRef.current) {
      // The folder was edited after detection; detect it before shipping it.
      await afterPath(path);
      return;
    }
    if (!preflight?.ready) {
      setDeployMsg({
        tone: "warn",
        text: preflight?.blocker || "Finish setting up the host before you deploy.",
      });
      return;
    }
    setDeployBusy(true);
    setDeployMsg(null);
    try {
      const out = await apiPost<EngineResult>(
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
      const depId = out.deployment?.deployment_id;
      if (depId) {
        rememberDeploy(depId);
        router.push(`/ship/deploy/${encodeURIComponent(depId)}`);
        return;
      }
      if (out.budget) setBudget(out.budget);
      setDeployMsg({
        tone: "error",
        text:
          out.error === "monthly bill cap exceeded"
            ? "This month's spending cap is used up. Raise it under Options, then deploy again."
            : out.error
              ? `Deploy refused: ${out.error}.`
              : "Deploy refused. Check the host setup, then try again.",
      });
    } catch (e) {
      // /api/ship/engine is not an admin route, so pasting the admin token
      // would not change a 401 here; show the sentence and the fix link instead.
      setDeployMsg({ tone: "error", text: describeShipError(e, "Deploy did not start"), fix: fixForError(e) });
    } finally {
      setDeployBusy(false);
    }
  }

  async function saveCap() {
    const cap = Number(capDraft);
    if (!capDraft.trim() || !Number.isFinite(cap) || cap < 0) {
      setCapMsg({ tone: "error", text: "Enter a monthly cap of 0 or more, in US dollars." });
      return;
    }
    setCapBusy(true);
    setCapMsg(null);
    try {
      const out = await apiPut<Budget>("/api/ship/budget", {
        monthly_cap_usd: cap,
        soft_warn_pct: budget?.soft_warn_pct ?? 80,
        hard_stop: budget?.hard_stop ?? true,
      });
      setBudget(out);
      setCapDraft(String(out.monthly_cap_usd ?? cap));
      setCapMsg({ tone: "ok", text: `Cap saved: ${formatUsd(out.monthly_cap_usd)} a month.` });
    } catch (e) {
      setCapMsg({ tone: "error", text: describeShipError(e, "Could not save the cap") });
    } finally {
      setCapBusy(false);
    }
  }

  async function connectGhCli() {
    setGhBusy("connect");
    setGhMsg(null);
    try {
      const out = await apiPost<GitHubConnectStart>("/api/ship/github/connect", {}, {
        timeoutMs: LONG_TIMEOUT_MS,
      });
      if (out.ok && out.command) {
        setGhCommand(out.command);
        setGhMsg({
          tone: "neutral",
          text: "Run the command in a terminal. A browser window opens to approve, then press Refresh.",
        });
      } else {
        setGhCommand("");
        setGhMsg({
          tone: "warn",
          text: out.error
            ? `${out.error}. Or paste an access token below.`
            : "Could not start the gh sign-in. Paste an access token below instead.",
        });
      }
    } catch (e) {
      setGhMsg({ tone: "error", text: describeShipError(e, "Could not start the gh sign-in") });
    } finally {
      setGhBusy(null);
    }
  }

  async function copyGhCommand() {
    if (!ghCommand) return;
    try {
      await navigator.clipboard.writeText(ghCommand);
      setGhCopied(true);
    } catch {
      setGhMsg({ tone: "warn", text: "Could not copy. Select the command and copy it by hand." });
    }
  }

  async function saveGhPat() {
    const token = pat.trim();
    if (!token) {
      setGhMsg({ tone: "warn", text: "Paste a GitHub access token first." });
      return;
    }
    setGhBusy("save");
    setGhMsg(null);
    try {
      const out = await apiPost<GitHubStatus>("/api/ship/github/pat", {
        token,
        note: "openvault-ui",
      });
      setPat("");
      setGh(out);
      setGhMsg(
        out.mode === "gh_cli"
          ? { tone: "ok", text: "Token saved. While the gh CLI is signed in, Ship uses that login first." }
          : out.connected
            ? { tone: "ok", text: `Token saved. Connected as ${out.login || "your GitHub account"}.` }
            : {
                tone: "warn",
                text: `Token saved, but GitHub did not accept it${out.detail ? `: ${out.detail}` : ""}. Check its scopes.`,
              },
      );
    } catch (e) {
      if (needsAdminAccess(e)) {
        setGhMsg({ tone: "warn", text: ADMIN_NEEDED });
        requestAdmin(() => void saveGhPat());
      } else if (isSealedError(e)) {
        setGhMsg({
          tone: "warn",
          text: "The vault is sealed. Unseal it on the Vault page, then save the token again.",
          fix: { href: "/vault", label: "Open Vault" },
        });
      } else {
        setGhMsg({ tone: "error", text: describeShipError(e, "Could not save the token") });
      }
    } finally {
      setGhBusy(null);
    }
  }

  async function clearGhPat() {
    setGhBusy("clear");
    setGhMsg(null);
    try {
      const out = await apiDelete<GitHubStatus>("/api/ship/github/pat");
      setGh(out);
      setGhMsg({
        tone: "ok",
        text: out.connected
          ? `Saved token removed. Still connected through ${MODE_LABELS[out.mode ?? ""] ?? "another login"}.`
          : "Saved token removed.",
      });
    } catch (e) {
      if (needsAdminAccess(e)) {
        setGhMsg({ tone: "warn", text: ADMIN_NEEDED });
        requestAdmin(() => void clearGhPat());
      } else if (isSealedError(e)) {
        setGhMsg({
          tone: "warn",
          text: "The vault is sealed. Unseal it on the Vault page, then try again.",
          fix: { href: "/vault", label: "Open Vault" },
        });
      } else {
        setGhMsg({ tone: "error", text: describeShipError(e, "Could not remove the token") });
      }
    } finally {
      setGhBusy(null);
    }
  }

  const projectBusy = projectPhase !== "";
  const ready = Boolean(preflight?.ready) && !preflightBusy && !preflightErr;
  const hostName = targetLabel(target);
  const selectedCard = targets?.find((t) => t.id === target);
  const canDeploy = Boolean(path.trim()) && Boolean(stack) && ready && !projectBusy && !deployBusy;
  const blockerNeedsVault = /vault|token/i.test(preflight?.blocker ?? "");

  let status: { tone: Tone; icon: ReactNode; title: string; detail: string; fix?: FixLink | null };
  if (deployMsg) {
    status = {
      tone: deployMsg.tone === "warn" ? "warn" : "error",
      icon: deployMsg.tone === "warn" ? <TriangleAlert /> : <CircleX />,
      title: "Deploy did not start",
      detail: deployMsg.text,
      fix: deployMsg.fix,
    };
  } else if (deployBusy) {
    status = {
      tone: "info",
      icon: <Loader2 className="animate-spin" />,
      title: `Deploying to ${hostName}…`,
      detail: "Building and uploading. This can take a few minutes.",
    };
  } else if (projectBusy) {
    status = { tone: "info", icon: <Loader2 className="animate-spin" />, title: projectPhase, detail: path };
  } else if (!stack) {
    status = {
      tone: "neutral",
      icon: <FolderOpen />,
      title: "Pick a project to deploy",
      detail: "Choose a folder or upload a zip. Ship detects the stack and checks the host first.",
    };
  } else if (preflightBusy) {
    status = {
      tone: "info",
      icon: <Loader2 className="animate-spin" />,
      title: `Checking ${hostName}…`,
      detail: baseName(path),
    };
  } else if (ready) {
    status = {
      tone: "ok",
      icon: <CircleCheck />,
      title: `Ready to deploy ${baseName(path) || "this project"} to ${hostName}`,
      detail: hostname.trim()
        ? `Custom domain: ${hostname.trim()}`
        : "No custom domain. You can add one under Options.",
    };
  } else {
    status = {
      tone: "warn",
      icon: <TriangleAlert />,
      title: `${hostName} is not set up yet`,
      detail: preflightErr || preflight?.blocker || "Pick a host below.",
    };
  }

  return (
    <PageContainer>
      <PageHeader
        title="Ship"
        description="Your machine builds, your hosting account serves it, and your domain points at it."
        actions={
          <>
            <Button asChild variant="outline">
              <Link href="/ship/cicd">
                <Workflow />
                CI/CD
              </Link>
            </Button>
            <Button onClick={() => void deploy()} disabled={!canDeploy}>
              {deployBusy ? <Loader2 className="animate-spin" /> : <Rocket />}
              {deployBusy ? "Deploying…" : "Deploy"}
            </Button>
          </>
        }
      />

      <div className="max-w-4xl space-y-6">
        <StatusBar
          testId="ship-status"
          tone={status.tone}
          icon={status.icon}
          title={status.title}
          detail={<span className="break-words">{status.detail}</span>}
          actions={
            status.fix ? (
              <Button asChild size="sm" variant="outline">
                <Link href={status.fix.href}>{status.fix.label}</Link>
              </Button>
            ) : undefined
          }
        />

        <Panel
          title="Project"
          description="A folder on this machine, or a zip of one."
          actions={
            <>
              <Button
                variant="outline"
                size="sm"
                disabled={projectBusy || deployBusy}
                onClick={() => fileRef.current?.click()}
              >
                <Upload />
                Upload zip
              </Button>
              <Button size="sm" disabled={projectBusy || deployBusy} onClick={() => void pickFolder()}>
                <FolderOpen />
                Choose folder
              </Button>
            </>
          }
        >
          <input
            ref={fileRef}
            type="file"
            accept=".zip,application/zip"
            className="hidden"
            onChange={(e) => {
              const f = e.target.files?.[0];
              if (f) void onZip(f);
              e.target.value = "";
            }}
          />
          <div className="space-y-4">
            <div className="space-y-1.5">
              <Label htmlFor="ship-path">Folder path</Label>
              <Input
                id="ship-path"
                className="h-10 rounded-lg font-mono text-xs"
                value={path}
                onChange={(e) => setPath(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") void afterPath(path);
                }}
                onBlur={() => {
                  if (path.trim() && path.trim() !== detectedPathRef.current) void afterPath(path);
                }}
                placeholder="D:\apps\my-site"
                spellCheck={false}
                autoComplete="off"
                disabled={projectBusy || deployBusy}
              />
            </div>

            {stack ? (
              <div className="rounded-lg border border-border">
                <dl className="grid gap-4 p-4 text-sm sm:grid-cols-3">
                  <div className="min-w-0">
                    <dt className="text-xs text-muted-foreground">Stack</dt>
                    <dd className="mt-0.5 font-medium text-foreground">
                      {stack.framework || stack.primary || "Unknown"}
                    </dd>
                  </div>
                  <div className="min-w-0">
                    <dt className="text-xs text-muted-foreground">Kind</dt>
                    <dd className="mt-0.5 font-medium text-foreground">{categoryLabel(stack.category)}</dd>
                  </div>
                  <div className="min-w-0">
                    <dt className="text-xs text-muted-foreground">Build</dt>
                    <dd className="mt-0.5 truncate font-mono text-xs text-foreground" title={stack.build_command}>
                      {stack.build_command || "No build step"}
                    </dd>
                  </div>
                </dl>
                {stack.warnings && stack.warnings.length > 0 ? (
                  <div className="border-t border-border px-4 py-3">
                    {stack.warnings.map((w) => (
                      <Notice key={w} tone="warn" className="flex items-start gap-1.5">
                        <TriangleAlert className="mt-px size-3.5 shrink-0" />
                        <span>{w}</span>
                      </Notice>
                    ))}
                  </div>
                ) : null}
                <details className="border-t border-border px-4 py-3 text-xs text-muted-foreground">
                  <summary className="w-fit cursor-pointer select-none hover:text-foreground">Details</summary>
                  <div className="mt-2 grid gap-1 font-mono">
                    <div className="break-all">install: {stack.install_command || "none"}</div>
                    <div className="break-all">start: {stack.start_command || "none"}</div>
                    <div className="break-all">output: {stack.output_directory || "none"}</div>
                    <div className="break-all">package manager: {stack.package_manager || "none"}</div>
                    {stack.confidence !== undefined ? (
                      <div>confidence: {Math.round(stack.confidence * 100)}%</div>
                    ) : null}
                  </div>
                </details>
              </div>
            ) : (
              <div
                onDragOver={(e) => {
                  e.preventDefault();
                  setDragging(true);
                }}
                onDragLeave={() => setDragging(false)}
                onDrop={onDrop}
                className={cn(
                  "flex flex-col items-center rounded-lg border border-dashed px-4 py-8 text-center transition-colors",
                  dragging ? "border-primary bg-primary/10" : "border-border",
                )}
              >
                <span className="mb-3 flex size-10 items-center justify-center rounded-full bg-muted text-muted-foreground">
                  {projectBusy ? <Loader2 className="size-5 animate-spin" /> : <Upload className="size-5" />}
                </span>
                <p className="text-sm font-medium text-foreground">
                  {projectBusy ? projectPhase : "Drop a .zip here"}
                </p>
                <p className="mt-1 max-w-sm text-xs text-muted-foreground">
                  Or choose a folder, or paste its full path above and press Enter.
                </p>
              </div>
            )}

            {projectMsg ? <Notice tone={projectMsg.tone}>{projectMsg.text}</Notice> : null}
          </div>
        </Panel>

        <Panel
          title="Hosting"
          description={
            recommend?.target
              ? `Recommended: ${targetLabel(recommend.target)}. ${recommend.reason ?? ""}`
              : "Where the site runs. Your account, your bill. Change it any time."
          }
          footer={
            <>
              <div className="flex min-w-0 items-start gap-2 text-sm">
                {preflightBusy ? (
                  <Loader2 className="mt-0.5 size-4 shrink-0 animate-spin text-muted-foreground" />
                ) : ready ? (
                  <CircleCheck className="mt-0.5 size-4 shrink-0 text-success" />
                ) : (
                  <TriangleAlert className="mt-0.5 size-4 shrink-0 text-warning" />
                )}
                <div className="min-w-0">
                  <p className="font-medium text-foreground">
                    {preflightBusy
                      ? `Checking ${hostName}…`
                      : ready
                        ? preflight?.real_publish === false
                          ? `${hostName} is ready. It simulates and makes no public URL.`
                          : `${hostName} is ready to publish.`
                        : preflightErr
                          ? `Could not check ${hostName}`
                          : `${hostName} needs setup`}
                  </p>
                  {!preflightBusy && !ready ? (
                    <p className="mt-0.5 break-words text-xs text-muted-foreground">
                      {preflightErr || preflight?.blocker || "Run the check again."}
                    </p>
                  ) : null}
                </div>
              </div>
              <div className="flex shrink-0 flex-wrap items-center gap-2">
                {!ready && !preflightBusy && selectedCard?.register_url ? (
                  <Button asChild variant="ghost" size="sm">
                    <a href={selectedCard.register_url} target="_blank" rel="noreferrer">
                      Get a token
                      <ExternalLink />
                    </a>
                  </Button>
                ) : null}
                {!ready && !preflightBusy && blockerNeedsVault ? (
                  <Button asChild variant="outline" size="sm">
                    <Link href="/keys">Open Keys</Link>
                  </Button>
                ) : null}
                <Button
                  variant="outline"
                  size="sm"
                  disabled={preflightBusy}
                  onClick={() => void runPreflight(target, vpsHost)}
                >
                  <RefreshCw />
                  Check again
                </Button>
              </div>
            </>
          }
        >
          {targets === null ? (
            <Notice className="flex items-center gap-2">
              <Loader2 className="size-3.5 animate-spin" />
              Loading hosts…
            </Notice>
          ) : targets.length === 0 ? (
            <EmptyState
              title="No hosts available"
              description={targetsErr || "OpenVault returned no hosting targets."}
              action={
                <Button variant="outline" size="sm" onClick={() => void loadTargets()}>
                  <RefreshCw />
                  Try again
                </Button>
              }
            />
          ) : (
            <div role="radiogroup" aria-label="Hosting target" className="grid gap-2 sm:grid-cols-2">
              {targets.map((t) => {
                const selected = t.id === target;
                return (
                  <button
                    key={t.id}
                    type="button"
                    role="radio"
                    aria-checked={selected}
                    disabled={deployBusy}
                    onClick={() => changeTarget(t.id)}
                    title={t.title}
                    className={cn(
                      "flex w-full flex-col items-start gap-1 rounded-lg border px-3 py-2.5 text-left transition-colors disabled:opacity-50",
                      selected ? "border-primary bg-primary/10" : "border-border hover:bg-muted/50",
                    )}
                  >
                    <span className="flex w-full flex-wrap items-center gap-1.5">
                      <span className="text-sm font-medium text-foreground">{targetLabel(t.id)}</span>
                      {recommend?.target === t.id ? <StatusBadge tone="info">Recommended</StatusBadge> : null}
                      {t.sponsored ? <StatusBadge>Sponsored</StatusBadge> : null}
                      {t.estimated_min_usd ? (
                        <StatusBadge>from {formatUsd(t.estimated_min_usd)}/mo</StatusBadge>
                      ) : null}
                    </span>
                    <span className="line-clamp-2 text-xs text-muted-foreground">{t.blurb}</span>
                  </button>
                );
              })}
            </div>
          )}

          {target === "vps_ssh" ? (
            <div className="mt-4 space-y-1.5">
              <Label htmlFor="ship-vps">Server address</Label>
              <Input
                id="ship-vps"
                className="h-10 rounded-lg"
                value={vpsHost}
                onChange={(e) => setVpsHost(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") void runPreflight("vps_ssh", vpsHost);
                }}
                onBlur={() => {
                  if (vpsHost.trim() !== checkedVpsRef.current) void runPreflight("vps_ssh", vpsHost);
                }}
                placeholder="203.0.113.10"
                spellCheck={false}
                autoComplete="off"
                disabled={deployBusy}
              />
              <p className="text-xs text-muted-foreground">
                The IP or hostname of the server you rent. Ship signs in with your SSH key, installs
                Docker and Caddy, builds the app there, and gets a certificate once your domain points
                at this address.
              </p>
            </div>
          ) : null}

          {target === "spaceship_ftp" ? (
            <details className="mt-4 text-xs text-muted-foreground">
              <summary className="w-fit cursor-pointer select-none hover:text-foreground">
                How Spaceship FTP publishes
              </summary>
              <div className="mt-2 space-y-1">
                <p>
                  Live overwrite needs{" "}
                  <code className="font-mono text-foreground">OPENVAULT_SPACESHIP_ALLOW_PUBLISH=1</code> on the
                  API process. The public URL comes only from{" "}
                  <code className="font-mono text-foreground">SPACESHIP_PUBLIC_URL</code> after a probe.
                </p>
                <p>
                  Vault secrets are written to{" "}
                  <code className="font-mono text-foreground">SPACESHIP_FTP_ENV_DIR</code> only when it differs
                  from the public upload folder. A public <code className="font-mono text-foreground">.env</code>{" "}
                  is refused.
                </p>
              </div>
            </details>
          ) : null}

          {preflight?.facts && Object.keys(preflight.facts).length > 0 ? (
            <details className="mt-4 text-xs text-muted-foreground">
              <summary className="w-fit cursor-pointer select-none hover:text-foreground">Details</summary>
              <div className="mt-2 space-y-0.5 font-mono">
                {Object.entries(preflight.facts).map(([k, v]) => (
                  <div key={k} className="break-all">
                    {k}: {v}
                  </div>
                ))}
              </div>
            </details>
          ) : null}
        </Panel>

        <Panel title="Options" flush>
          <PanelRow
            label={<Label htmlFor="ship-host">Custom domain</Label>}
            description="Optional. After the first deploy, point this name's DNS at the host."
          >
            <Input
              id="ship-host"
              className="h-9 w-full rounded-lg sm:w-72"
              value={hostname}
              onChange={(e) => setHostname(e.target.value)}
              placeholder="app.example.com"
              spellCheck={false}
              autoComplete="off"
              disabled={deployBusy}
            />
          </PanelRow>
          <PanelRow
            label={<Label htmlFor="ship-cap">Monthly spending cap</Label>}
            description={
              <>
                {budget
                  ? `${formatUsd(budget.spent_usd_estimate)} of ${formatUsd(budget.monthly_cap_usd)} used this month. Real deploys stop at the cap.`
                  : "Real deploys stop when the estimate reaches this cap."}
                {budget?.blocked ? (
                  <span className="mt-1 block text-warning">The cap is used up. Raise it to deploy.</span>
                ) : null}
                {capMsg ? (
                  <Notice tone={capMsg.tone} className="mt-1">
                    {capMsg.text}
                  </Notice>
                ) : null}
              </>
            }
          >
            <div className="flex items-center gap-2">
              <span className="text-sm text-muted-foreground">$</span>
              <Input
                id="ship-cap"
                type="number"
                inputMode="decimal"
                min={0}
                step={1}
                className="h-8 w-24 rounded-lg text-xs"
                value={capDraft}
                onChange={(e) => setCapDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") void saveCap();
                }}
                disabled={capBusy || budget === null}
              />
              <Button size="sm" variant="outline" disabled={capBusy || budget === null} onClick={() => void saveCap()}>
                {capBusy ? "Saving…" : "Save"}
              </Button>
            </div>
          </PanelRow>
        </Panel>

        {needsAdmin ? (
          // Only the GitHub token save and remove need admin on this page, so
          // the bar sits right above that card.
          <div className="[&>*]:mb-0">
            <AdminAccessBar onSaved={onAdminSaved} onDismiss={() => setNeedsAdmin(false)} />
          </div>
        ) : null}

        <Panel
          title="GitHub"
          description="Lets Ship read your repos and push workflow files."
          flush
          actions={
            <>
              <Button
                variant="ghost"
                size="sm"
                disabled={ghLoading || ghBusy !== null}
                onClick={() => void loadGitHub()}
              >
                <RefreshCw className={ghLoading ? "animate-spin" : undefined} />
                Refresh
              </Button>
              {!gh?.connected ? (
                <Button size="sm" disabled={ghBusy !== null} onClick={() => void connectGhCli()}>
                  <GitBranch />
                  {ghBusy === "connect" ? "Starting…" : "Connect with gh CLI"}
                </Button>
              ) : null}
            </>
          }
        >
          <PanelRow
            label="Connection"
            description={
              ghLoading && !gh
                ? "Checking GitHub…"
                : gh?.connected
                  ? `Signed in as ${gh.login || "your account"} through ${MODE_LABELS[gh.mode ?? ""] ?? gh.mode ?? "GitHub"}.`
                  : gh?.detail || "Not connected. Use the gh CLI or paste an access token."
            }
          >
            {ghLoading && !gh ? (
              <StatusBadge>Checking…</StatusBadge>
            ) : gh?.connected ? (
              <>
                {(gh.scopes ?? []).map((s) => (
                  <StatusBadge key={s}>{s}</StatusBadge>
                ))}
                <StatusBadge tone="ok">Connected</StatusBadge>
              </>
            ) : (
              <StatusBadge tone="warn">Not connected</StatusBadge>
            )}
          </PanelRow>

          {ghCommand ? (
            <div className="space-y-2 px-6 py-4">
              <p className="text-sm font-medium text-foreground">Sign in with the gh CLI</p>
              <div className="flex items-center gap-2 rounded-lg border border-border bg-muted/40 py-1.5 pl-3 pr-1.5">
                <code className="min-w-0 flex-1 truncate font-mono text-xs text-foreground" title={ghCommand}>
                  {ghCommand}
                </code>
                <Button variant="ghost" size="sm" onClick={() => void copyGhCommand()}>
                  {ghCopied ? <Check /> : <Copy />}
                  {ghCopied ? "Copied" : "Copy"}
                </Button>
              </div>
            </div>
          ) : null}

          <PanelRow
            label={<Label htmlFor="gh-pat">Access token</Label>}
            description={
              <>
                Or paste a token with repo, workflow and read:org access. It is stored in the vault.{" "}
                <a
                  href={PAT_SCOPES_URL}
                  target="_blank"
                  rel="noreferrer"
                  className="text-foreground underline-offset-2 hover:underline"
                >
                  Create one
                </a>
              </>
            }
          >
            <Input
              id="gh-pat"
              type="password"
              autoComplete="off"
              spellCheck={false}
              className="h-8 w-full rounded-lg text-xs sm:w-56"
              value={pat}
              onChange={(e) => setPat(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") void saveGhPat();
              }}
              placeholder="github_pat_…"
              disabled={ghBusy !== null}
            />
            {gh?.connected ? (
              <Button variant="ghost" size="sm" disabled={ghBusy !== null} onClick={() => void clearGhPat()}>
                {ghBusy === "clear" ? "Removing…" : "Remove saved token"}
              </Button>
            ) : null}
            <Button
              variant="outline"
              size="sm"
              disabled={ghBusy !== null || !pat.trim()}
              onClick={() => void saveGhPat()}
            >
              {ghBusy === "save" ? "Saving…" : "Save token"}
            </Button>
          </PanelRow>

          {ghMsg ? (
            <div className="flex flex-col gap-2 px-6 py-3 sm:flex-row sm:items-center sm:justify-between">
              <Notice tone={ghMsg.tone}>{ghMsg.text}</Notice>
              {ghMsg.fix ? (
                <Button asChild variant="outline" size="sm" className="shrink-0">
                  <Link href={ghMsg.fix.href}>{ghMsg.fix.label}</Link>
                </Button>
              ) : null}
            </div>
          ) : null}
        </Panel>

        <Panel
          title="Recent deploys"
          description="Deploys started or opened in this browser."
          flush
          actions={
            <Button variant="ghost" size="sm" disabled={recent === null} onClick={() => void loadRecent()}>
              <RefreshCw className={recent === null ? "animate-spin" : undefined} />
              Refresh
            </Button>
          }
        >
          {recent === null ? (
            <div className="px-6 py-6">
              <Notice className="flex items-center gap-2">
                <Loader2 className="size-3.5 animate-spin" />
                Loading deploys…
              </Notice>
            </div>
          ) : recent.length === 0 ? (
            <div className="p-6">
              <EmptyState
                icon={<History />}
                title={recentErr ? "Could not load deploys" : "No deploys yet"}
                description={recentErr || "Deploys you start here show up in this list."}
              />
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b border-border text-left text-xs text-muted-foreground">
                    <th scope="col" className="py-2.5 pl-4 pr-2 font-medium sm:pl-6">
                      Deploy
                    </th>
                    <th scope="col" className="px-2 py-2.5 font-medium sm:px-3">
                      Status
                    </th>
                    <th scope="col" className="hidden px-3 py-2.5 font-medium sm:table-cell">
                      Started
                    </th>
                    <th scope="col" className="py-2.5 pl-2 pr-4 sm:pr-6">
                      <span className="sr-only">Actions</span>
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border">
                  {recent.map((d) => {
                    const id = d.deployment_id ?? "";
                    return (
                      <tr key={id}>
                        <td className="w-full max-w-0 py-3 pl-4 pr-2 sm:pl-6">
                          <div className="truncate font-medium text-foreground">{targetLabel(d.target)}</div>
                          <div className="truncate text-xs text-muted-foreground" title={d.project_path}>
                            {baseName(d.project_path) || "No folder"}
                            {d.hostname ? ` · ${d.hostname}` : ""}
                          </div>
                        </td>
                        <td className="px-2 py-3 sm:px-3">
                          <StatusBadge tone={deployTone(d.status)}>{deployLabel(d.status)}</StatusBadge>
                        </td>
                        <td className="hidden whitespace-nowrap px-3 py-3 text-xs text-muted-foreground sm:table-cell">
                          {formatWhen(d.created_at)}
                        </td>
                        <td className="py-3 pl-2 pr-4 sm:pr-6">
                          <div className="flex justify-end gap-2">
                            {d.public_url ? (
                              <Button asChild variant="ghost" size="sm">
                                <a href={d.public_url} target="_blank" rel="noreferrer" aria-label="Open site">
                                  <ExternalLink />
                                  <span className="hidden sm:inline">Open</span>
                                </a>
                              </Button>
                            ) : null}
                            <Button asChild variant="outline" size="sm">
                              <Link href={`/ship/deploy/${encodeURIComponent(id)}`}>View</Link>
                            </Button>
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </Panel>
      </div>
    </PageContainer>
  );
}
