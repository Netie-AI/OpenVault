"use client";

import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { Check, RefreshCw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { PageContainer } from "@/components/ui/PageContainer";
import { PageHeader } from "@/components/ui/PageHeader";
import { StatusBadge, type StatusTone } from "@/components/ui/StatusBadge";
import { VaultSealBar } from "@/components/vault/VaultSealBar";
import { apiGet, isApiError } from "@/lib/api/client";
import { adminRequiredMessage } from "@/keys/errors";
import { listKeys, type KeyRow } from "@/lib/api/keys";
import { fetchVaultStatus, type VaultStatus } from "@/lib/api/secrets";
import { cn } from "@/lib/utils";

type FreeRouteStatus = {
  sealed?: boolean;
  usable_provider_count?: number;
  onboard_path?: string;
};

type Settled<T> =
  | { state: "loading" }
  | { state: "ok"; value: T }
  | { state: "error"; error: unknown };

function settle<T>(result: PromiseSettledResult<T>): Settled<T> {
  return result.status === "fulfilled"
    ? { state: "ok", value: result.value }
    : { state: "error", error: result.reason };
}

function wasCancelled(err: unknown): boolean {
  return isApiError(err) && err.kind === "aborted";
}

/** One sentence: what went wrong and what to do. */
function checkFailedText(err: unknown): string {
  if (isApiError(err)) {
    if (err.kind === "network" || err.kind === "timeout") {
      return "Could not reach OpenVault. Start it, then check again.";
    }
    if (err.status === 401) return adminRequiredMessage();
    if (err.status === 403) return "Open this page on the computer running OpenVault.";
  }
  return "Could not check. Try again.";
}

function plural(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

type StepState = "loading" | "done" | "todo" | "waiting" | "unknown";

type StepAction = { href: string; label: string };

type StepView = {
  title: string;
  state: StepState;
  badge: { tone: StatusTone; label: string };
  body?: string;
  actions?: ReadonlyArray<StepAction>;
};

const CHECKING = { tone: "neutral", label: "Checking..." } as const;
const COULD_NOT_CHECK = { tone: "warning", label: "Could not check" } as const;
const WAITING = { tone: "neutral", label: "Not yet" } as const;
const AFTER_UNLOCK = "Unlock your vault first.";

function vaultStep(vault: Settled<VaultStatus>): StepView {
  const title = "Unlock your vault";
  if (vault.state === "loading") return { title, state: "loading", badge: CHECKING };
  if (vault.state === "error" || !vault.value) {
    const err = vault.state === "error" ? vault.error : null;
    return { title, state: "unknown", badge: COULD_NOT_CHECK, body: checkFailedText(err) };
  }
  if (vault.value.sealed) {
    // The Unlock button is in the bar directly above, so no second button here.
    return {
      title,
      state: "todo",
      badge: { tone: "warning", label: "Locked" },
      body: "Use the Unlock button above.",
    };
  }
  return { title, state: "done", badge: { tone: "success", label: "Unlocked" } };
}

function isActive(key: KeyRow): boolean {
  return key.enabled && (key.lifecycle ?? "active") === "active";
}

function keysStep(sealed: boolean, keys: Settled<KeyRow[]>, freeKeysHref: string): StepView {
  const title = "Add a key";
  if (sealed) return { title, state: "waiting", badge: WAITING, body: AFTER_UNLOCK };
  if (keys.state === "loading") return { title, state: "loading", badge: CHECKING };
  if (keys.state === "error") {
    return { title, state: "unknown", badge: COULD_NOT_CHECK, body: checkFailedText(keys.error) };
  }
  const active = keys.value.filter(isActive);
  if (active.length === 0) {
    return {
      title,
      state: "todo",
      badge: { tone: "warning", label: "To do" },
      body: "Paste a key you have, or get a free one.",
      actions: [
        { href: "/keys", label: "Add key" },
        { href: freeKeysHref, label: "Get free keys" },
      ],
    };
  }
  const working = active.filter((k) => k.precheck_status === "ok").length;
  const untested = active.filter((k) => k.precheck_status === "unknown").length;
  const failing = active.length - working - untested;
  const saved = plural(active.length, "key saved", "keys saved");
  if (failing > 0) {
    return {
      title,
      state: "todo",
      badge: { tone: "warning", label: "Needs attention" },
      body: `${working} of ${plural(active.length, "key", "keys")} working.`,
      actions: [{ href: "/vault", label: "Fix keys" }],
    };
  }
  if (untested > 0) {
    return {
      title,
      state: "todo",
      badge: { tone: "neutral", label: "Not tested" },
      body: `${saved}, ${untested} not tested yet.`,
      actions: [{ href: "/vault", label: "Test keys" }],
    };
  }
  return {
    title,
    state: "done",
    badge: { tone: "success", label: "Working" },
    body: `${saved}.`,
  };
}

function routeStep(
  sealed: boolean,
  keys: Settled<KeyRow[]>,
  route: Settled<FreeRouteStatus>,
): StepView {
  const title = "Ready for your apps";
  if (sealed) return { title, state: "waiting", badge: WAITING, body: AFTER_UNLOCK };
  if (route.state === "loading") return { title, state: "loading", badge: CHECKING };
  if (route.state === "error") {
    return { title, state: "unknown", badge: COULD_NOT_CHECK, body: checkFailedText(route.error) };
  }
  const status = route.value ?? {};
  if (status.sealed) return { title, state: "waiting", badge: WAITING, body: AFTER_UNLOCK };
  const usable = status.usable_provider_count ?? 0;
  if (usable > 0) {
    return {
      title,
      state: "done",
      badge: { tone: "success", label: "Working" },
      body: `${plural(usable, "provider", "providers")} ready.`,
    };
  }
  const noKeys = keys.state === "ok" && keys.value.filter(isActive).length === 0;
  if (noKeys) return { title, state: "waiting", badge: WAITING, body: "Add a key first." };
  return {
    title,
    state: "todo",
    badge: { tone: "warning", label: "Needs attention" },
    body: "No saved key works for apps yet.",
    actions: [{ href: "/freeroute", label: "See why" }],
  };
}

function StepLink({ action, primary }: { action: StepAction; primary: boolean }) {
  return (
    <Button asChild size="sm" variant={primary ? "default" : "outline"}>
      <Link href={action.href}>{action.label}</Link>
    </Button>
  );
}

/** One badge for the whole list. The Check again button covers the loading state. */
function summaryBadge(steps: ReadonlyArray<StepView>): { tone: StatusTone; label: string } | null {
  if (steps.some((s) => s.state === "loading")) return null;
  const done = steps.filter((s) => s.state === "done").length;
  if (done === steps.length) return { tone: "success", label: "All set" };
  return { tone: "neutral", label: `${done} of ${steps.length} done` };
}

function Setup() {
  const [vault, setVault] = useState<Settled<VaultStatus>>({ state: "loading" });
  const [keys, setKeys] = useState<Settled<KeyRow[]>>({ state: "loading" });
  const [route, setRoute] = useState<Settled<FreeRouteStatus>>({ state: "loading" });
  const [checking, setChecking] = useState(true);
  const [round, setRound] = useState(0);

  const load = useCallback(async (signal: AbortSignal) => {
    const [v, k, r] = await Promise.allSettled([
      fetchVaultStatus(signal),
      listKeys(signal),
      apiGet<FreeRouteStatus>("/api/freeroute/status", { signal }),
    ]);
    if (signal.aborted) return;
    if (!(v.status === "rejected" && wasCancelled(v.reason))) setVault(settle(v));
    if (!(k.status === "rejected" && wasCancelled(k.reason))) setKeys(settle(k));
    if (!(r.status === "rejected" && wasCancelled(r.reason))) setRoute(settle(r));
    setChecking(false);
  }, []);

  useEffect(() => {
    const ctrl = new AbortController();
    void load(ctrl.signal);
    const onFocus = () => void load(ctrl.signal);
    window.addEventListener("focus", onFocus);
    return () => {
      ctrl.abort();
      window.removeEventListener("focus", onFocus);
    };
  }, [load, round]);

  const sealed = vault.state === "ok" && vault.value?.sealed === true;

  // Unlocking happens in the bar above. While locked, poll so the steps
  // update on their own once the vault opens.
  useEffect(() => {
    if (!sealed) return;
    const ctrl = new AbortController();
    const timer = window.setInterval(() => {
      fetchVaultStatus(ctrl.signal)
        .then((status) => {
          if (!ctrl.signal.aborted && status && !status.sealed) setRound((n) => n + 1);
        })
        .catch(() => undefined);
    }, 5000);
    return () => {
      window.clearInterval(timer);
      ctrl.abort();
    };
  }, [sealed]);

  const freeKeysHref =
    (route.state === "ok" && route.value?.onboard_path) || "/keys#free";
  const steps: StepView[] = [
    vaultStep(vault),
    keysStep(sealed, keys, freeKeysHref),
    routeStep(sealed, keys, route),
  ];
  const firstTodo = steps.findIndex((s) => s.state === "todo");
  const summary = summaryBadge(steps);

  return (
    <section
      data-glass
      aria-labelledby="setup-title"
      className="rounded-2xl border border-border bg-card px-4 py-3 sm:px-5"
    >
      <div className="flex flex-wrap items-center gap-2">
        <h2 id="setup-title" className="text-base font-semibold text-foreground">
          Setup
        </h2>
        <span aria-live="polite">
          {summary ? <StatusBadge tone={summary.tone}>{summary.label}</StatusBadge> : null}
        </span>
        <Button
          variant="ghost"
          size="sm"
          className="ml-auto"
          disabled={checking}
          onClick={() => {
            setChecking(true);
            setRound((n) => n + 1);
          }}
        >
          <RefreshCw aria-hidden className={cn("size-3.5", checking && "animate-spin")} />
          {checking ? "Checking..." : "Check again"}
        </Button>
      </div>

      <ol className="mt-1 divide-y divide-border">
        {steps.map((step, i) => (
          <li key={step.title} className="flex flex-wrap items-center gap-x-3 gap-y-2 py-3">
            <span
              aria-hidden
              className={cn(
                "flex size-6 shrink-0 items-center justify-center rounded-full border text-xs font-semibold",
                step.state === "done"
                  ? "border-success-border bg-success-bg text-success"
                  : "border-border text-muted-foreground",
              )}
            >
              {step.state === "done" ? <Check className="size-3" /> : i + 1}
            </span>
            <div className="min-w-0 flex-[1_1_12rem]">
              <div className="flex flex-wrap items-center gap-2">
                <h3 className="text-sm font-medium text-foreground">{step.title}</h3>
                <StatusBadge tone={step.badge.tone}>{step.badge.label}</StatusBadge>
              </div>
              {step.body ? (
                <p className="mt-0.5 text-sm text-muted-foreground">{step.body}</p>
              ) : null}
            </div>
            {step.actions && step.actions.length > 0 ? (
              <div className="flex shrink-0 flex-wrap gap-2 pl-9 sm:pl-0">
                {step.actions.map((action, j) => (
                  <StepLink
                    key={action.href + action.label}
                    action={action}
                    primary={i === firstTodo && j === 0}
                  />
                ))}
              </div>
            ) : null}
          </li>
        ))}
      </ol>
    </section>
  );
}

export default function HomePage() {
  return (
    <PageContainer>
      <PageHeader title="Overview" />
      <div id="vault-lock">
        <VaultSealBar />
      </div>
      <Setup />
    </PageContainer>
  );
}
