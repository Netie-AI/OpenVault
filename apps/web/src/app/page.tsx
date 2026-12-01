"use client";

import Link from "next/link";
import { useCallback, useEffect, useState, type ReactNode } from "react";
import {
  HardDrive,
  UserCheck,
  Boxes,
  Check,
  Gift,
  GitBranch,
  KeyRound,
  Network,
  RefreshCw,
  Rocket,
  Server,
  Settings,
  Shield,
  SlidersHorizontal,
  Vault,
  Waypoints,
  type LucideIcon,
} from "lucide-react";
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

type LinkItem = { href: string; title: string; hint: string; icon: LucideIcon };

const SECTIONS: ReadonlyArray<{ title: string; links: ReadonlyArray<LinkItem> }> = [
  {
    title: "Keys",
    links: [
      { href: "/vault", title: "Vault", hint: "Your saved keys", icon: Vault },
      { href: "/keys", title: "Add keys", hint: "Add a key you have", icon: KeyRound },
      { href: "/keys#free", title: "Get free keys", hint: "Free AI keys", icon: Gift },
      { href: "/providers", title: "Providers", hint: "Test and save a key", icon: Boxes },
      { href: "/freeroute", title: "FreeRoute", hint: "Keys your apps can use", icon: Waypoints },
    ],
  },
  {
    title: "Apps",
    links: [
      { href: "/grant", title: "App requests", hint: "Allow an app", icon: UserCheck },
      { href: "/gate", title: "Gate", hint: "Test what apps may do", icon: Shield },
      { href: "/engine", title: "Engine", hint: "Choose the AI model", icon: Server },
      { href: "/peers", title: "Peers", hint: "Connected apps", icon: Network },
      { href: "/ship", title: "Ship", hint: "Put a project online", icon: Rocket },
      { href: "/ship/cicd", title: "Builds", hint: "Build and test projects", icon: GitBranch },
    ],
  },
  {
    title: "This computer",
    links: [
      { href: "/detect", title: "Device health", hint: "Disk, graphics, processor", icon: HardDrive },
      { href: "/system", title: "System", hint: "Hardware and access", icon: SlidersHorizontal },
      { href: "/settings", title: "Settings", hint: "Choices for this computer", icon: Settings },
    ],
  },
];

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
    actions: [{ href: "/vault", label: "See keys" }],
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
      actions: [{ href: "/freeroute", label: "Open FreeRoute" }],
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

function summaryText(steps: ReadonlyArray<StepView>): string {
  // The Check again button already says "Checking..." while this loads.
  if (steps.some((s) => s.state === "loading")) return "";
  const done = steps.filter((s) => s.state === "done").length;
  if (done === steps.length) return "All set. Your apps can use your keys.";
  return `${done} of ${steps.length} done.`;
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

  return (
    <section
      data-glass
      aria-labelledby="setup-title"
      className="mb-10 rounded-2xl border border-border bg-card p-5"
    >
      <div className="mb-2 flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <h2 id="setup-title" className="text-base font-semibold text-foreground">
            Setup
          </h2>
          <p aria-live="polite" className="mt-0.5 min-h-5 text-sm text-muted-foreground">
            {summaryText(steps)}
          </p>
        </div>
        <Button
          variant="ghost"
          size="sm"
          disabled={checking}
          onClick={() => {
            setChecking(true);
            setRound((n) => n + 1);
          }}
        >
          <RefreshCw className={cn("size-3.5", checking && "animate-spin")} />
          {checking ? "Checking..." : "Check again"}
        </Button>
      </div>

      <ol className="divide-y divide-border">
        {steps.map((step, i) => (
          <li
            key={step.title}
            className="flex flex-col gap-3 py-4 last:pb-0 sm:flex-row sm:items-center"
          >
            <div className="flex min-w-0 flex-1 items-start gap-3">
              <span
                aria-hidden
                className={cn(
                  "flex size-7 shrink-0 items-center justify-center rounded-full border text-xs font-semibold",
                  step.state === "done"
                    ? "border-success-border bg-success-bg text-success"
                    : "border-border text-muted-foreground",
                )}
              >
                {step.state === "done" ? <Check className="size-3.5" /> : i + 1}
              </span>
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-2">
                  <h3 className="text-sm font-medium text-foreground">{step.title}</h3>
                  <StatusBadge tone={step.badge.tone}>{step.badge.label}</StatusBadge>
                </div>
                {step.body ? (
                  <p className="mt-1 text-sm text-muted-foreground">{step.body}</p>
                ) : null}
              </div>
            </div>
            {step.actions && step.actions.length > 0 ? (
              <div className="flex shrink-0 flex-wrap gap-2 pl-10 sm:pl-0">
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

function LinkGroup({ title, links }: { title: string; links: ReadonlyArray<LinkItem> }) {
  return (
    <section aria-label={title}>
      <h2 className="mb-2 text-sm font-semibold text-foreground">{title}</h2>
      <ul className="grid gap-1 sm:grid-cols-2 xl:grid-cols-3">
        {links.map((item) => {
          const Icon = item.icon;
          return (
            <li key={item.href}>
              <Link
                href={item.href}
                className={cn(
                  "group flex items-center gap-3 rounded-xl px-3 py-2.5 transition-colors",
                  "hover:bg-accent/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40",
                )}
              >
                <Icon
                  aria-hidden
                  className="size-4 shrink-0 text-muted-foreground transition-colors group-hover:text-foreground"
                />
                <span className="min-w-0">
                  <span className="block text-sm font-medium text-foreground">{item.title}</span>
                  <span className="block truncate text-xs text-muted-foreground">{item.hint}</span>
                </span>
              </Link>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

function VaultAnchor({ children }: { children: ReactNode }) {
  return <div id="vault-lock" className="scroll-mt-[calc(var(--ov-topbar-h)+1rem)]">{children}</div>;
}

export default function HomePage() {
  return (
    <PageContainer>
      <PageHeader title="Overview" description="Your keys, kept safe on this computer." />
      <VaultAnchor>
        <VaultSealBar />
      </VaultAnchor>

      <Setup />

      <div className="space-y-6">
        {SECTIONS.map((section) => (
          <LinkGroup key={section.title} title={section.title} links={section.links} />
        ))}
      </div>
    </PageContainer>
  );
}
