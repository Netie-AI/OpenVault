"use client";

/**
 * Three live tiles for the Overview: is the local service up, how the stored
 * keys are doing, and whether a local app is waiting for a grant. Each tile
 * loads on its own so one slow or refused read never blanks the others.
 */

import { useEffect, useState, type ReactNode } from "react";
import Link from "next/link";
import { AppWindow, HeartPulse, KeyRound } from "lucide-react";
import { apiGet, isApiError } from "@/lib/api/client";
import { listKeys, type KeyRow } from "@/lib/api/keys";
import type { Tone } from "@/components/ui/Panel";
import { cn } from "@/lib/utils";

type Load<T> =
  | { state: "loading" }
  | { state: "ready"; data: T }
  | { state: "error"; error: unknown };

type Grant = { grant_id: string; client_name?: string; status?: string };

const ICON_TONE: Record<Tone, string> = {
  neutral: "bg-muted text-muted-foreground",
  ok: "bg-success/15 text-success",
  warn: "bg-warning/15 text-warning",
  error: "bg-destructive/10 text-destructive",
  info: "bg-primary/10 text-primary",
};

type TileView = { tone: Tone; value: string; detail: string; action?: { href: string; label: string } };

function failure(err: unknown): TileView {
  if (isApiError(err)) {
    if (err.kind === "network")
      return { tone: "error", value: "Not reachable", detail: "Start OpenVault, then reload this page." };
    if (err.kind === "timeout")
      return { tone: "warn", value: "Slow to answer", detail: "OpenVault is busy. Reload in a moment." };
    if (err.status === 401)
      return {
        tone: "warn",
        value: "Admin access needed",
        detail: "Add admin access in Settings, then reload.",
        action: { href: "/settings", label: "Settings" },
      };
    return {
      tone: "error",
      value: "Unavailable",
      detail: `${err.message.replace(/\.$/, "")}. Reload to try again.`,
    };
  }
  return { tone: "error", value: "Unavailable", detail: "Reload to try again." };
}

function serviceView(load: Load<unknown>): TileView | null {
  if (load.state === "loading") return null;
  if (load.state === "error") return failure(load.error);
  return { tone: "ok", value: "Running", detail: "The local API is answering on this computer." };
}

function keysView(load: Load<KeyRow[]>): TileView | null {
  if (load.state === "loading") return null;
  if (load.state === "error") return failure(load.error);
  const keys = load.data;
  if (keys.length === 0) {
    return {
      tone: "neutral",
      value: "No keys yet",
      detail: "Add a key so apps and Cortex can reach a model.",
      action: { href: "/keys", label: "Add keys" },
    };
  }
  const passing = keys.filter((k) => k.precheck_status === "ok").length;
  const failing = keys.filter(
    (k) => k.precheck_status === "auth_fail" || k.precheck_status === "error" || k.precheck_status === "rate_limit",
  ).length;
  const unchecked = keys.length - passing - failing;
  const parts = [`${passing} passing checks`];
  if (failing) parts.push(`${failing} need attention`);
  if (unchecked) parts.push(`${unchecked} not checked yet`);
  return {
    tone: failing ? "warn" : "ok",
    value: `${keys.length} stored`,
    detail: parts.join(" · "),
    action: { href: "/vault", label: "Open Vault" },
  };
}

function grantsView(load: Load<Grant[]>): TileView | null {
  if (load.state === "loading") return null;
  if (load.state === "error") return failure(load.error);
  const waiting = load.data.length;
  if (waiting === 0) {
    return {
      tone: "neutral",
      value: "None waiting",
      detail: "Local apps that ask for a key show up here.",
    };
  }
  return {
    tone: "warn",
    value: `${waiting} waiting`,
    detail: "A local app asked for a key. Match its code, then grant it.",
    action: { href: "/grant", label: "Review" },
  };
}

function Tile({ icon, label, view }: { icon: ReactNode; label: string; view: TileView | null }) {
  const tone: Tone = view?.tone ?? "neutral";
  return (
    <div data-glass className="flex min-w-0 flex-col rounded-xl border border-border bg-card p-5">
      <div className="flex items-center justify-between gap-2">
        <span className="flex min-w-0 items-center gap-2 text-xs font-medium text-muted-foreground">
          <span
            className={cn(
              "flex size-7 shrink-0 items-center justify-center rounded-lg [&_svg]:size-3.5",
              ICON_TONE[tone],
            )}
          >
            {icon}
          </span>
          <span className="truncate">{label}</span>
        </span>
        {view?.action ? (
          <Link
            href={view.action.href}
            className="shrink-0 text-xs font-medium text-primary hover:underline"
          >
            {view.action.label}
          </Link>
        ) : null}
      </div>
      {view ? (
        <>
          <p className="mt-4 text-xl font-semibold tracking-tight text-foreground">{view.value}</p>
          <p className="mt-1 text-xs text-muted-foreground">{view.detail}</p>
        </>
      ) : (
        <>
          <div className="mt-4 h-7 w-28 animate-pulse rounded bg-muted" />
          <div className="mt-2 h-3 w-44 animate-pulse rounded bg-muted" />
        </>
      )}
    </div>
  );
}

export function OverviewStatus() {
  const [service, setService] = useState<Load<unknown>>({ state: "loading" });
  const [keys, setKeys] = useState<Load<KeyRow[]>>({ state: "loading" });
  const [grants, setGrants] = useState<Load<Grant[]>>({ state: "loading" });

  useEffect(() => {
    const ac = new AbortController();
    const { signal } = ac;

    apiGet<unknown>("/api/healthz", { signal })
      .then((data) => !signal.aborted && setService({ state: "ready", data }))
      .catch((error: unknown) => !signal.aborted && setService({ state: "error", error }));

    listKeys(signal)
      .then((data) => !signal.aborted && setKeys({ state: "ready", data }))
      .catch((error: unknown) => !signal.aborted && setKeys({ state: "error", error }));

    apiGet<{ grants?: Grant[] }>("/api/local/grants", { signal })
      .then((data) => !signal.aborted && setGrants({ state: "ready", data: data.grants ?? [] }))
      .catch((error: unknown) => !signal.aborted && setGrants({ state: "error", error }));

    return () => ac.abort();
  }, []);

  return (
    <div className="grid gap-4 md:grid-cols-3" data-testid="overview-status">
      <Tile icon={<HeartPulse />} label="OpenVault service" view={serviceView(service)} />
      <Tile icon={<KeyRound />} label="Keys" view={keysView(keys)} />
      <Tile icon={<AppWindow />} label="App requests" view={grantsView(grants)} />
    </div>
  );
}
