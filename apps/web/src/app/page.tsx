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
import { VaultSealBar } from "@/components/vault/VaultSealBar";
import { apiGet, isApiError } from "@/lib/api/client";
import { adminRequiredMessage } from "@/keys/errors";
import { listKeys, type KeyRow } from "@/lib/api/keys";
import { fetchVaultStatus, type VaultStatus } from "@/lib/api/secrets";
import { cn } from "@/lib/utils";

type LinkCard = { href: string; title: string; body: string; icon: LucideIcon };

const SECTIONS: ReadonlyArray<{ title: string; links: ReadonlyArray<LinkCard> }> = [
  {
    title: "Your keys",
    links: [
      {
        href: "/vault",
        title: "Vault",
        body: "See every key you have saved and whether it still works.",
        icon: Vault,
      },
      {
        href: "/keys",
        title: "Add keys",
        body: "Get a Cortex API key, or add a key you already have.",
        icon: KeyRound,
      },
      {
        href: "/keys#free",
        title: "Get free keys",
        body: "Sign up for free AI keys step by step and save them here.",
        icon: Gift,
      },
      {
        href: "/providers",
        title: "Providers",
        body: "Paste a key once. OpenVault tests it, then saves it.",
        icon: Boxes,
      },
      {
        href: "/freeroute",
        title: "FreeRoute",
        body: "See which saved keys your apps can use right now.",
        icon: Waypoints,
      },
    ],
  },
  {
    title: "Your apps",
    links: [
      {
        href: "/grant",
        title: "App requests",
        body: "An app on this computer asked for a key. Check that the code matches, then allow it.",
        icon: UserCheck,
      },
      {
        href: "/gate",
        title: "Gate",
        body: "Check whether OpenVault would let an app use your keys for a task.",
        icon: Shield,
      },
      {
        href: "/engine",
        title: "Engine",
        body: "Choose the AI model your apps use.",
        icon: Server,
      },
      {
        href: "/peers",
        title: "Peers",
        body: "See which OpenVault apps on this computer are running and connected.",
        icon: Network,
      },
      {
        href: "/ship",
        title: "Ship",
        body: "Pick a folder or GitHub project and put it online.",
        icon: Rocket,
      },
      {
        href: "/ship/cicd",
        title: "Builds",
        body: "Build and test your projects, on this computer first.",
        icon: GitBranch,
      },
    ],
  },
  {
    title: "This computer",
    links: [
      {
        href: "/detect",
        title: "Device health",
        body: "Check the health of this computer's disk, graphics card and processor.",
        icon: HardDrive,
      },
      {
        href: "/system",
        title: "System",
        body: "Check the hardware, see who can connect, and see your plans.",
        icon: SlidersHorizontal,
      },
      {
        href: "/settings",
        title: "Settings",
        body: "Choices for this computer, and the address your apps connect to.",
        icon: Settings,
      },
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

/** One sentence that says what went wrong and what to do next. */
function checkFailedText(err: unknown): string {
  if (isApiError(err)) {
    if (err.kind === "network" || err.kind === "timeout") {
      return "Could not reach OpenVault. Check that it is running, then click Check again.";
    }
    if (err.status === 401) return adminRequiredMessage();
    if (err.status === 403) {
      return "OpenVault only shows this on the computer it runs on. Open the console there.";
    }
  }
  return "Could not check this. Click Check again.";
}

function plural(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

type StepState = "loading" | "done" | "todo" | "waiting" | "unknown";

type StepAction = { href: string; label: string };

type StepView = {
  title: string;
  state: StepState;
  body: string;
  action?: StepAction;
};

const STEP_BADGE: Record<StepState, { label: string; box: string; dot: string }> = {
  loading: {
    label: "Checking...",
    box: "border-border bg-muted/40 text-muted-foreground",
    dot: "bg-muted-foreground/60",
  },
  done: {
    label: "Done",
    box: "border-success-border bg-success-bg text-success",
    dot: "bg-success",
  },
  todo: {
    label: "To do",
    box: "border-warning-border bg-warning-bg text-warning",
    dot: "bg-warning",
  },
  waiting: {
    label: "Not yet",
    box: "border-border bg-muted/40 text-muted-foreground",
    dot: "bg-muted-foreground/60",
  },
  unknown: {
    label: "Could not check",
    box: "border-border bg-muted/40 text-muted-foreground",
    dot: "bg-muted-foreground/60",
  },
};

function vaultStep(vault: Settled<VaultStatus>): StepView {
  const title = "Unlock your vault";
  if (vault.state === "loading") return { title, state: "loading", body: "Checking your vault..." };
  if (vault.state === "error") return { title, state: "unknown", body: checkFailedText(vault.error) };
  if (!vault.value) return { title, state: "unknown", body: checkFailedText(null) };
  if (vault.value.sealed) {
    return {
      title,
      state: "todo",
      body: "Your vault is locked. Unlock it with your passphrase to add or use keys.",
      action: { href: "#vault-lock", label: "Unlock vault" },
    };
  }
  return {
    title,
    state: "done",
    body: "Your vault is unlocked.",
  };
}

function isActive(key: KeyRow): boolean {
  return key.enabled && (key.lifecycle ?? "active") === "active";
}

function keysStep(sealed: boolean, keys: Settled<KeyRow[]>): StepView {
  const title = "Add a key";
  if (sealed) return { title, state: "waiting", body: "Unlock your vault first." };
  if (keys.state === "loading") return { title, state: "loading", body: "Checking your keys..." };
  if (keys.state === "error") return { title, state: "unknown", body: checkFailedText(keys.error) };
  const active = keys.value.filter(isActive);
  if (active.length === 0) {
    return {
      title,
      state: "todo",
      body: "Paste a key you already have, or get a free one.",
      action: { href: "/keys", label: "Add a key" },
    };
  }
  const working = active.filter((k) => k.precheck_status === "ok").length;
  let health: string;
  if (active.length === 1) {
    health = working === 1 ? "It works." : "It does not work right now. Open the vault to test it.";
  } else if (working === active.length) {
    health = "All of them work.";
  } else if (working === 0) {
    health = "None of them work right now. Open the vault to test them.";
  } else {
    health = `${working} of them work right now. Open the vault to test the others.`;
  }
  return {
    title,
    state: "done",
    body: `You have ${plural(active.length, "saved key", "saved keys")}. ${health}`,
    action: { href: "/vault", label: working === active.length ? "See your keys" : "Test your keys" },
  };
}

function routeStep(
  sealed: boolean,
  keys: Settled<KeyRow[]>,
  route: Settled<FreeRouteStatus>,
): StepView {
  const title = "Check FreeRoute";
  if (sealed) return { title, state: "waiting", body: "Unlock your vault first." };
  if (route.state === "loading") {
    return { title, state: "loading", body: "Checking which keys your apps can use..." };
  }
  if (route.state === "error") return { title, state: "unknown", body: checkFailedText(route.error) };
  const status = route.value ?? {};
  if (status.sealed) return { title, state: "waiting", body: "Unlock your vault first." };
  const usable = status.usable_provider_count ?? 0;
  if (usable > 0) {
    return {
      title,
      state: "done",
      body: `Your apps can use keys from ${plural(usable, "provider", "providers")} right now.`,
      action: { href: "/freeroute", label: "Open FreeRoute" },
    };
  }
  const noKeys = keys.state === "ok" && keys.value.filter(isActive).length === 0;
  if (noKeys) {
    return {
      title,
      state: "waiting",
      body: "Add a key first. FreeRoute then hands it to your apps.",
      action: { href: status.onboard_path || "/keys#free", label: "Get free keys" },
    };
  }
  return {
    title,
    state: "todo",
    body: "None of your saved keys work for your apps right now. Open FreeRoute to see why.",
    action: { href: "/freeroute", label: "Check FreeRoute" },
  };
}

function StepBadge({ state }: { state: StepState }) {
  const badge = STEP_BADGE[state];
  return (
    <span
      className={cn(
        "inline-flex shrink-0 items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-xs font-medium",
        badge.box,
      )}
    >
      <span aria-hidden className={cn("size-1.5 rounded-full", badge.dot)} />
      {badge.label}
    </span>
  );
}

function StepLink({ action, primary }: { action: StepAction; primary: boolean }) {
  const variant = primary ? "default" : "outline";
  if (action.href.startsWith("#")) {
    return (
      <Button asChild size="sm" variant={variant}>
        <a href={action.href}>{action.label}</a>
      </Button>
    );
  }
  return (
    <Button asChild size="sm" variant={variant}>
      <Link href={action.href}>{action.label}</Link>
    </Button>
  );
}

function GetStarted() {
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

  // The unlock control lives in the bar above this card. While the vault is
  // locked, look again every few seconds so the steps update after unlocking.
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

  const steps: StepView[] = [
    vaultStep(vault),
    keysStep(sealed, keys),
    routeStep(sealed, keys, route),
  ];
  const done = steps.filter((s) => s.state === "done").length;
  const firstTodo = steps.findIndex((s) => s.state === "todo");

  return (
    <section
      data-glass
      aria-labelledby="get-started-title"
      className="mb-8 rounded-2xl border border-border bg-card p-5"
    >
      <div className="mb-4 flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h2 id="get-started-title" className="text-base font-semibold text-foreground">
            Get started
          </h2>
          <p className="mt-1 text-sm text-muted-foreground">
            {done === steps.length
              ? "You are all set. Your apps can use your keys."
              : `${done} of ${steps.length} done. Follow the steps in order.`}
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

      <ol className="space-y-3">
        {steps.map((step, i) => (
          <li
            key={step.title}
            className="flex flex-col gap-3 rounded-xl border border-border bg-background/40 p-4 sm:flex-row sm:items-center"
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
                  <StepBadge state={step.state} />
                </div>
                <p className="mt-1 text-sm text-muted-foreground">{step.body}</p>
              </div>
            </div>
            {step.action ? (
              <div className="shrink-0 pl-10 sm:pl-0">
                <StepLink action={step.action} primary={i === firstTodo} />
              </div>
            ) : null}
          </li>
        ))}
      </ol>
    </section>
  );
}

function SectionCards({ title, links }: { title: string; links: ReadonlyArray<LinkCard> }) {
  return (
    <section className="mb-8" aria-label={title}>
      <h2 className="mb-3 text-sm font-semibold text-foreground">{title}</h2>
      <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
        {links.map((item) => {
          const Icon = item.icon;
          return (
            <Link
              key={item.href}
              href={item.href}
              data-glass
              className={cn(
                "group flex items-start gap-3 rounded-2xl border border-border bg-card p-4 transition-colors",
                "hover:border-foreground/20 hover:bg-accent/40",
              )}
            >
              <span className="flex size-9 shrink-0 items-center justify-center rounded-lg border border-border bg-background/60">
                <Icon className="size-4 text-muted-foreground transition-colors group-hover:text-foreground" />
              </span>
              <span className="min-w-0">
                <span className="block text-sm font-semibold tracking-tight text-foreground">
                  {item.title}
                </span>
                <span className="mt-1 block text-sm leading-relaxed text-muted-foreground">
                  {item.body}
                </span>
              </span>
            </Link>
          );
        })}
      </div>
    </section>
  );
}

function VaultAnchor({ children }: { children: ReactNode }) {
  return <div id="vault-lock" className="scroll-mt-[calc(var(--ov-topbar-h)+1rem)]">{children}</div>;
}

export default function HomePage() {
  return (
    <PageContainer>
      <PageHeader
        title="OpenVault"
        description="Keep your API keys in one safe place on this computer. Your apps use them through OpenVault and never see the keys themselves."
      />
      <VaultAnchor>
        <VaultSealBar />
      </VaultAnchor>

      <GetStarted />

      {SECTIONS.map((section) => (
        <SectionCards key={section.title} title={section.title} links={section.links} />
      ))}
    </PageContainer>
  );
}
