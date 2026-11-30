/**
 * Helpers shared by /ship, /ship/cicd and /ship/deploy/[id]: human labels for
 * target ids and step states, and one place that turns an ApiError from the
 * ship routes into a sentence that says what to do next.
 */

import { isApiError } from "@/lib/api/client";
import type { Tone } from "@/components/ui/Panel";

export const TARGET_LABELS: Record<string, string> = {
  spaceship_ftp: "Spaceship FTP",
  cloudflare_pages: "Cloudflare Pages",
  coolify: "Coolify",
  netlify: "Netlify",
  vps_ssh: "Your VPS",
  aws_guide: "AWS guide",
  local_demo: "Local demo",
};

export function targetLabel(id: string | undefined | null): string {
  if (!id) return "Unknown host";
  return TARGET_LABELS[id] ?? id;
}

export type ShipStep = {
  id?: string;
  title?: string;
  status?: string;
  detail?: string;
  command?: string | null;
};

const STEP_TONE: Record<string, Tone> = {
  pass: "ok",
  fail: "error",
  pending: "warn",
  running: "info",
  simulated: "info",
  skipped: "neutral",
};

const STEP_LABEL: Record<string, string> = {
  pass: "Passed",
  fail: "Failed",
  pending: "Waiting",
  running: "Running",
  simulated: "Simulated",
  skipped: "Skipped",
};

export function stepTone(status: string | undefined): Tone {
  return STEP_TONE[status ?? ""] ?? "neutral";
}

export function stepLabel(status: string | undefined): string {
  if (!status) return "Unknown";
  return STEP_LABEL[status] ?? status;
}

/** Deployment status from the ship engine: live | simulated | planned | blocked | failed. */
const DEPLOY_TONE: Record<string, Tone> = {
  live: "ok",
  simulated: "info",
  planned: "neutral",
  blocked: "warn",
  failed: "error",
};

const DEPLOY_LABEL: Record<string, string> = {
  live: "Live",
  simulated: "Simulated",
  planned: "Planned",
  blocked: "Blocked",
  failed: "Failed",
};

export function deployTone(status: string | undefined): Tone {
  return DEPLOY_TONE[status ?? ""] ?? "neutral";
}

export function deployLabel(status: string | undefined): string {
  if (!status) return "Unknown";
  return DEPLOY_LABEL[status] ?? status;
}

/** Backend timestamps are epoch seconds. */
export function formatWhen(epochSeconds: number | undefined): string {
  if (!epochSeconds || !Number.isFinite(epochSeconds)) return "";
  const when = new Date(epochSeconds * 1000);
  if (Number.isNaN(when.getTime())) return "";
  return when.toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

/** Last segment of a Windows or POSIX path, for a short human label. */
export function baseName(path: string | undefined): string {
  const trimmed = (path ?? "").trim().replace(/[\\/]+$/, "");
  if (!trimmed) return "";
  const parts = trimmed.split(/[\\/]/);
  return parts[parts.length - 1] || trimmed;
}

export const ADMIN_NEEDED =
  "Needs admin access. Paste the admin token in the bar above and it will retry.";

/** 401 from the HTTP guard, or its 403 "forbidden" envelope. Never the gate or the seal. */
export function needsAdminAccess(err: unknown): boolean {
  if (!isApiError(err)) return false;
  if (err.status === 401) return true;
  if (err.status !== 403) return false;
  const body = err.body;
  if (!body || typeof body !== "object" || !("error" in body)) return false;
  const inner = (body as { error?: unknown }).error;
  return Boolean(
    inner &&
      typeof inner === "object" &&
      (inner as { type?: unknown }).type === "openvault_forbidden",
  );
}

export type GateBlock = { reasons: string[]; sealed: boolean };

/** The leave gate answers 403 with `detail: {allowed, reasons[], ...}`. */
export function gateBlock(err: unknown): GateBlock | null {
  if (!isApiError(err) || err.status !== 403) return null;
  const detail = err.detail;
  if (!detail || typeof detail !== "object" || Array.isArray(detail)) return null;
  const reasons = (detail as { reasons?: unknown }).reasons;
  if (!Array.isArray(reasons)) return null;
  const list = reasons.filter((r): r is string => typeof r === "string" && r.trim() !== "");
  return { reasons: list, sealed: list.some((r) => /seal/i.test(r)) };
}

export function isSealedError(err: unknown): boolean {
  return (
    isApiError(err) &&
    err.status === 403 &&
    typeof err.detail === "string" &&
    /seal/i.test(err.detail)
  );
}

/** A follow-up link to show next to an error, when one would fix it. */
export type FixLink = { href: string; label: string };

export function fixForError(err: unknown): FixLink | null {
  if (needsAdminAccess(err)) return { href: "/keys", label: "Open Keys" };
  const gate = gateBlock(err);
  if (gate) return gate.sealed ? { href: "/vault", label: "Open Vault" } : { href: "/keys", label: "Open Keys" };
  if (isSealedError(err)) return { href: "/vault", label: "Open Vault" };
  return null;
}

export function describeShipError(err: unknown, fallback: string): string {
  // Pages with an admin bar show ADMIN_NEEDED themselves before calling this.
  if (needsAdminAccess(err)) {
    return "OpenVault needs admin access for this. Paste the admin token on the Keys page (it stays in this tab), then try again.";
  }
  const gate = gateBlock(err);
  if (gate) {
    const why = gate.reasons.length ? gate.reasons.join("; ") : "the vault is not ready";
    return gate.sealed
      ? `Blocked by the safety gate: ${why}. Unseal the vault, then try again.`
      : `Blocked by the safety gate: ${why}. Add a provider key on the Keys page, then try again.`;
  }
  if (isSealedError(err)) return "The vault is sealed. Unseal it on the Vault page, then try again.";
  if (isApiError(err)) {
    if (err.kind === "network") {
      return "Could not reach OpenVault. Check that the OpenVault API is running, then retry.";
    }
    if (err.kind === "timeout") return "OpenVault took too long to answer. Try again.";
    if (err.kind === "aborted") return "Cancelled.";
    if (err.kind === "parse") return `${fallback}. OpenVault sent a reply this page cannot read.`;
    const msg = err.message.trim();
    if (/absolute path/i.test(msg)) {
      return "Use the full folder path, for example D:\\apps\\my-site.";
    }
    if (!msg || /^HTTP \d+/.test(msg) || /^unauthorized$/i.test(msg)) {
      return `${fallback}. Try again, or check the OpenVault API log.`;
    }
    return msg;
  }
  if (err instanceof Error && err.message) return err.message;
  return fallback;
}

/**
 * The engine has no list route yet, so this browser remembers the ids of the
 * deploys it started or opened. Ids only; each row is re-read from the API.
 */
const RECENT_KEY = "openvault.ship.recent";
const RECENT_MAX = 8;

export function readRecentDeploys(): string[] {
  try {
    const raw = window.localStorage.getItem(RECENT_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((v): v is string => typeof v === "string" && v.length > 0).slice(0, RECENT_MAX);
  } catch {
    return [];
  }
}

export function writeRecentDeploys(ids: readonly string[]): void {
  try {
    window.localStorage.setItem(RECENT_KEY, JSON.stringify(ids.slice(0, RECENT_MAX)));
  } catch {
    /* storage blocked; the list is a convenience */
  }
}

export function rememberDeploy(id: string): void {
  if (!id) return;
  const next = [id, ...readRecentDeploys().filter((v) => v !== id)];
  writeRecentDeploys(next);
}
