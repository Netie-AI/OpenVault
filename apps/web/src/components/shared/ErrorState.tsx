"use client";

import Link from "next/link";
import {
  AlertTriangle,
  GitBranch,
  KeyRound,
  Lock,
  ArrowLeft,
  Plus,
  PlugZap,
  RefreshCw,
  HelpCircle,
} from "lucide-react";
import { PageContainer } from "@/components/ui/PageContainer";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

/* ── Error type configs ─────────────────────────────────────────────── */

type ErrorType =
  | "repo-not-found"
  | "project-not-found"
  | "access-denied"
  | "api-unreachable"
  | "admin-required";

interface ErrorAction {
  label: string;
  icon: typeof ArrowLeft;
  variant: "primary" | "secondary";
  path?: string;
  onClick?: () => void;
}

interface ErrorStateProps {
  type?: ErrorType;
  error?: {
    message?: string;
    details?: string;
  };
  /** Replaces the default action row entirely when supplied. */
  actions?: ErrorAction[];
  /** Extra help text under the card. Omit to hide the help panel. */
  help?: string;
  /**
   * Called by an action that has no `path` and no `onClick` (the default
   * "Try again"). Pass the page's own reload so only its data is fetched again.
   * Without it the whole page reloads.
   */
  onRetry?: () => void;
  /**
   * Render just the card, without the full-page PageContainer, for use inside
   * a page or panel.
   */
  inline?: boolean;
  className?: string;
}

const ERROR_CONFIGS: Record<
  ErrorType,
  {
    icon: typeof AlertTriangle;
    iconColor: string;
    iconBg: string;
    title: string;
    subtitle: string;
    hintsTitle: string;
    hints: string[];
    actions: ErrorAction[];
  }
> = {
  "repo-not-found": {
    icon: GitBranch,
    iconColor: "text-destructive",
    iconBg: "bg-destructive/10",
    title: "Repository not found",
    subtitle: "OpenVault could not open that repository.",
    hintsTitle: "What usually causes this",
    hints: [
      "The repository was renamed, moved or deleted",
      "Your GitHub token can no longer see it",
      "It is private and your GitHub token is not allowed to read private repositories",
    ],
    actions: [
      { label: "Back to Ship", icon: ArrowLeft, variant: "secondary", path: "/ship" },
      { label: "Pick another repository", icon: Plus, variant: "primary", path: "/ship" },
    ],
  },
  "project-not-found": {
    icon: AlertTriangle,
    iconColor: "text-destructive",
    iconBg: "bg-destructive/10",
    title: "Project not found",
    subtitle: "This project is no longer in your list.",
    hintsTitle: "What usually causes this",
    hints: ["Its folder was moved or deleted", "It was removed from the list"],
    actions: [
      { label: "Back to Overview", icon: ArrowLeft, variant: "secondary", path: "/" },
      { label: "Add a project", icon: Plus, variant: "primary", path: "/ship" },
    ],
  },
  "access-denied": {
    icon: Lock,
    iconColor: "text-warning",
    iconBg: "bg-warning-bg",
    title: "This only works on the computer that runs OpenVault",
    subtitle: "OpenVault turned this down because the page was opened somewhere else.",
    hintsTitle: "What usually causes this",
    hints: [
      "You opened this page from another device or through a tunnel",
      "On the computer that runs OpenVault, open the OpenVault app and try again",
    ],
    actions: [{ label: "Back to Overview", icon: ArrowLeft, variant: "secondary", path: "/" }],
  },
  "api-unreachable": {
    icon: PlugZap,
    iconColor: "text-destructive",
    iconBg: "bg-destructive/10",
    title: "OpenVault is not responding",
    subtitle: "This page loaded, but the OpenVault service did not answer.",
    hintsTitle: "What usually causes this",
    hints: [
      "It is still starting. Wait a few seconds, then try again",
      "It stopped. Restart the OpenVault app",
      "Another program is using its port. Close that program and restart OpenVault",
    ],
    actions: [{ label: "Try again", icon: RefreshCw, variant: "primary" }],
  },
  "admin-required": {
    icon: KeyRound,
    iconColor: "text-warning",
    iconBg: "bg-warning-bg",
    title: "OpenVault needs the admin token for this",
    subtitle: "OpenVault did not let this page do that. Only the owner of this vault can.",
    hintsTitle: "How to fix it",
    hints: [
      "Paste the admin token on the Providers page. It is the admin_token file in your OpenVault folder",
      "If you opened this page from another device, open OpenVault on the computer that runs it",
      "Then come back and try again",
    ],
    actions: [
      { label: "Open Providers", icon: KeyRound, variant: "primary", path: "/providers" },
      { label: "Try again", icon: RefreshCw, variant: "secondary" },
    ],
  },
};

/* ── Component ──────────────────────────────────────────────────────── */

export default function ErrorState({
  error = {},
  type = "repo-not-found",
  actions,
  help,
  onRetry,
  inline = false,
  className,
}: ErrorStateProps) {
  const config = ERROR_CONFIGS[type] ?? ERROR_CONFIGS["repo-not-found"];
  const Icon = config.icon;

  const title = error.message || config.title;
  const subtitle = error.details || config.subtitle;
  const resolvedActions = actions ?? config.actions;

  // No path and no handler means "try again". The console pages load their
  // data in the browser, so a server refresh would not re-run anything: use
  // the page's own reload when given, otherwise reload the whole page.
  const retry = () => {
    if (onRetry) onRetry();
    else window.location.reload();
  };

  const card = (
    <div className={cn(inline ? "w-full" : "mx-auto max-w-xl pt-6", className)}>
      {/* ── Error card ───────────────────────────────────────── */}
      <div role="alert" className="rounded-2xl border border-border bg-card">
        <div className="border-b border-border px-5 py-5 sm:px-6">
          <div className="flex items-start gap-4">
            <div
              className={`flex size-11 shrink-0 items-center justify-center rounded-xl ${config.iconBg}`}
            >
              <Icon className={`size-5 ${config.iconColor}`} aria-hidden="true" />
            </div>
            <div className="min-w-0">
              <h2 className="text-lg font-semibold text-foreground">{title}</h2>
              <p className="mt-0.5 text-sm text-muted-foreground">{subtitle}</p>
            </div>
          </div>
        </div>

        <div className="space-y-5 px-5 py-5 sm:px-6">
          {config.hints.length > 0 && (
            <div>
              <h3 className="mb-2.5 text-sm font-medium text-foreground">{config.hintsTitle}</h3>
              <ul className="space-y-1.5">
                {config.hints.map((hint) => (
                  <li key={hint} className="flex items-start gap-2.5 text-sm text-muted-foreground">
                    <span
                      className="mt-2 size-1 shrink-0 rounded-full bg-muted-foreground/60"
                      aria-hidden="true"
                    />
                    {hint}
                  </li>
                ))}
              </ul>
            </div>
          )}

          {resolvedActions.length > 0 && (
            <div className="flex flex-wrap gap-3 pt-1">
              {resolvedActions.map((action) => {
                const ActionIcon = action.icon;
                const variant = action.variant === "primary" ? "default" : "outline";
                if (action.path && !action.onClick) {
                  return (
                    <Button key={action.label} asChild variant={variant}>
                      <Link href={action.path}>
                        <ActionIcon aria-hidden="true" />
                        {action.label}
                      </Link>
                    </Button>
                  );
                }
                return (
                  <Button
                    key={action.label}
                    variant={variant}
                    onClick={action.onClick ?? retry}
                  >
                    <ActionIcon aria-hidden="true" />
                    {action.label}
                  </Button>
                );
              })}
            </div>
          )}
        </div>
      </div>

      {/* ── Help card ────────────────────────────────────────── */}
      {help && (
        <div className="mt-4 rounded-2xl border border-border bg-card px-5 py-4">
          <div className="flex items-start gap-3">
            <div className="flex size-9 shrink-0 items-center justify-center rounded-xl bg-primary/10">
              <HelpCircle className="size-[18px] text-primary" aria-hidden="true" />
            </div>
            <p className="text-sm leading-relaxed text-muted-foreground">{help}</p>
          </div>
        </div>
      )}
    </div>
  );

  if (inline) return card;
  return <PageContainer>{card}</PageContainer>;
}
