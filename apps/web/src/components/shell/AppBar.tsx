"use client";

import { useEffect, useState, type CSSProperties } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import {
  Activity,
  Boxes,
  Check,
  ChevronDown,
  GitBranch,
  KeyRound,
  KeySquare,
  LayoutDashboard,
  Menu,
  Network,
  Palette,
  Rocket,
  Server,
  Settings,
  Shield,
  SlidersHorizontal,
  Waypoints,
} from "lucide-react";
import { cn } from "@/lib/utils";
import DropdownMenu, { type MenuAction } from "@/components/ui/DropdownMenu";
import { DismissiblePopover } from "@/components/ui/Popover";
import { THEMES, useTheme, type Theme } from "@/components/theme-provider";

/**
 * Full-width fixed top bar — the nav AND the Electron drag region.
 * No sidebar. PageContainer owns the only top padding (reads --ov-topbar-h).
 *
 * Responsive nav, same items in the same order at every width:
 *  - below md: one menu button that opens the full list;
 *  - md to xl: icons, with the current page's label (title/aria-label on all);
 *  - xl to 2xl: labels only;
 *  - 2xl and up: icon and label.
 */
const NAV = [
  { href: "/", label: "Overview", icon: LayoutDashboard },
  { href: "/detect", label: "Detect", icon: Activity },
  { href: "/vault", label: "Vault", icon: KeyRound },
  { href: "/keys", label: "Keys", icon: KeySquare },
  { href: "/freeroute", label: "FreeRoute", icon: Waypoints },
  { href: "/providers", label: "Providers", icon: Boxes },
  { href: "/engine", label: "Engine", icon: Server },
  { href: "/ship", label: "Ship", icon: Rocket },
  { href: "/ship/cicd", label: "CI/CD", icon: GitBranch },
  { href: "/system", label: "Control", icon: SlidersHorizontal },
  { href: "/peers", label: "Peers", icon: Network },
  { href: "/gate", label: "Gate", icon: Shield },
  { href: "/settings", label: "Settings", icon: Settings },
] as const;

const NO_DRAG = { WebkitAppRegion: "no-drag" } as CSSProperties;

/** Longest matching href wins, so /ship/cicd lights CI/CD and not Ship too. */
function activeHref(pathname: string): string | null {
  let best: string | null = null;
  for (const item of NAV) {
    const hit =
      item.href === "/"
        ? pathname === "/"
        : pathname === item.href || pathname.startsWith(`${item.href}/`);
    if (hit && (best === null || item.href.length > best.length)) best = item.href;
  }
  return best;
}

function SkinPicker() {
  const { theme, setTheme } = useTheme();
  const current = THEMES.find((t) => t.id === theme)?.label ?? "Theme";
  const actions: MenuAction[] = THEMES.map((t) => ({
    id: t.id,
    label: t.label,
    icon: theme === t.id ? <Check className="size-4" /> : <span className="size-4" />,
    onClick: () => setTheme(t.id as Theme),
  }));

  return (
    <DropdownMenu
      align="right"
      actions={actions}
      triggerClassName="inline-flex"
      trigger={
        <span
          className="inline-flex h-8 items-center gap-1.5 rounded-lg px-2.5 text-xs font-medium text-muted-foreground no-drag hover:bg-accent hover:text-accent-foreground"
          aria-label={`Theme: ${current}`}
          title={`Theme: ${current}`}
        >
          <Palette className="size-3.5" />
          <span className="hidden xl:inline">{current}</span>
        </span>
      }
    />
  );
}

function NavMenu({ active }: { active: string | null }) {
  const [open, setOpen] = useState(false);
  const pathname = usePathname();
  const current = NAV.find((item) => item.href === active);
  const CurrentIcon = current?.icon ?? Menu;

  useEffect(() => {
    setOpen(false);
  }, [pathname]);

  return (
    <DismissiblePopover open={open} onOpenChange={setOpen} className="relative">
      <button
        type="button"
        aria-expanded={open}
        aria-controls="ov-nav-menu"
        aria-label="Open navigation"
        onClick={() => setOpen((v) => !v)}
        className={cn(
          "inline-flex h-8 items-center gap-1.5 rounded-lg border border-border px-2.5 text-xs font-medium text-foreground transition-colors hover:bg-accent",
          open && "bg-accent",
        )}
      >
        <CurrentIcon className="size-3.5 shrink-0" />
        <span className="max-w-[7rem] truncate">{current?.label ?? "Menu"}</span>
        <ChevronDown className={cn("size-3.5 shrink-0 opacity-60 transition-transform", open && "rotate-180")} />
      </button>
      {open ? (
        <nav
          id="ov-nav-menu"
          aria-label="Primary"
          className="absolute start-0 top-full z-50 mt-2 max-h-[calc(100vh-4.5rem)] w-56 overflow-y-auto rounded-xl border border-border bg-popover p-1.5 shadow-xl"
          style={NO_DRAG}
        >
          {NAV.map((item) => {
            const Icon = item.icon;
            const isActive = item.href === active;
            return (
              <Link
                key={item.href}
                href={item.href}
                aria-current={isActive ? "page" : undefined}
                onClick={() => setOpen(false)}
                className={cn(
                  "flex items-center gap-2.5 rounded-lg px-2.5 py-2 text-sm font-medium transition-colors",
                  isActive
                    ? "bg-accent text-accent-foreground"
                    : "text-muted-foreground hover:bg-accent/60 hover:text-foreground",
                )}
              >
                <Icon className="size-4 shrink-0" />
                {item.label}
              </Link>
            );
          })}
        </nav>
      ) : null}
    </DismissiblePopover>
  );
}

export function AppBar() {
  const pathname = usePathname();
  const active = activeHref(pathname);

  return (
    <header
      data-glass
      className={cn(
        "fixed inset-x-0 top-0 z-40 h-[var(--ov-topbar-h)]",
        "border-b border-border bg-card/80",
        "app-titlebar",
      )}
      style={{ WebkitAppRegion: "drag" } as CSSProperties}
    >
      <div className="mx-auto flex h-full max-w-[1600px] items-center gap-3 px-4 lg:px-6">
        <Link
          href="/"
          aria-label="OpenVault overview"
          className="no-drag flex shrink-0 items-center gap-2.5"
          style={NO_DRAG}
        >
          <span className="flex size-7 items-center justify-center rounded-lg bg-primary text-[11px] font-bold tracking-wide text-primary-foreground">
            OV
          </span>
          <span className="text-sm font-semibold tracking-tight text-foreground md:hidden lg:inline">
            OpenVault
          </span>
        </Link>

        <div className="no-drag md:hidden" style={NO_DRAG}>
          <NavMenu active={active} />
        </div>

        <nav
          aria-label="Primary"
          className="no-drag hidden min-w-0 flex-1 items-center gap-0.5 overflow-x-auto [scrollbar-width:none] md:flex [&::-webkit-scrollbar]:hidden"
          style={NO_DRAG}
        >
          {NAV.map((item) => {
            const isActive = item.href === active;
            const Icon = item.icon;
            return (
              <Link
                key={item.href}
                href={item.href}
                title={item.label}
                aria-label={item.label}
                aria-current={isActive ? "page" : undefined}
                className={cn(
                  "inline-flex h-8 shrink-0 items-center gap-1.5 rounded-lg px-2 text-xs font-medium transition-colors xl:px-2.5",
                  isActive
                    ? "bg-accent text-accent-foreground"
                    : "text-muted-foreground hover:bg-accent/60 hover:text-foreground",
                )}
              >
                <Icon className="size-3.5 shrink-0 xl:hidden 2xl:block" strokeWidth={2} />
                <span className={cn("whitespace-nowrap", isActive ? "inline" : "hidden xl:inline")}>
                  {item.label}
                </span>
              </Link>
            );
          })}
        </nav>

        <div className="flex-1 md:hidden" aria-hidden="true" />

        <div className="no-drag flex shrink-0 items-center gap-2" style={NO_DRAG}>
          <span
            className="hidden items-center gap-1.5 rounded-full border border-border px-2 py-0.5 text-[10px] font-medium uppercase tracking-wide text-muted-foreground sm:inline-flex"
            title="Runs on this computer only"
          >
            <span className="size-1.5 rounded-full bg-success" aria-hidden="true" />
            local
          </span>
          <SkinPicker />
        </div>
      </div>
    </header>
  );
}

export default AppBar;
