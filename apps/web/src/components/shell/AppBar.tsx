"use client";

import { useEffect, useId, useRef, useState } from "react";
import type { CSSProperties, KeyboardEvent, MouseEvent, ReactNode } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import {
  Boxes,
  Check,
  LogIn,
  ChevronDown,
  GitBranch,
  HardDrive,
  KeyRound,
  LayoutDashboard,
  Menu,
  Network,
  Palette,
  Rocket,
  Server,
  Settings,
  Shield,
  SlidersHorizontal,
  UserCheck,
  Vault,
  Waypoints,
  type LucideIcon,
} from "lucide-react";
import { cn } from "@/lib/utils";
import DropdownMenu, { type MenuAction } from "@/components/ui/DropdownMenu";
import { DismissiblePopover } from "@/components/ui/Popover";
import { THEMES, useTheme, type Theme } from "@/components/theme-provider";
import { CONSOLE_SIGNIN_PAGE, signInHostUrl } from "@/lib/api/consoleSession";
import { useConsoleSession } from "@/lib/api/useConsoleSession";

/**
 * Full-width fixed top bar: the nav AND the Electron drag region.
 * No sidebar. PageContainer owns the only top padding (reads --ov-topbar-h).
 *
 * Every control sets `-webkit-app-region: no-drag` inline (and the `no-drag`
 * class) so it stays clickable inside the frameless desktop window. The empty
 * spacer between the nav and the right-hand controls stays draggable.
 */
const DRAG = { WebkitAppRegion: "drag" } as CSSProperties;
const NO_DRAG = { WebkitAppRegion: "no-drag" } as CSSProperties;

export interface NavItem {
  href: string;
  label: string;
  icon: LucideIcon;
  /** One plain line on what the page is for. Shown in menus and as a tooltip. */
  hint: string;
  /** Other path prefixes that belong to this page (old URLs, sub-flows). */
  also?: readonly string[];
}

/** Shown as links on wide screens. Order follows the most common tasks. */
export const PRIMARY_NAV: readonly NavItem[] = [
  { href: "/", label: "Overview", icon: LayoutDashboard, hint: "Start here" },
  {
    href: "/vault",
    label: "Vault",
    icon: Vault,
    hint: "Your saved keys. Test them, turn them on or off",
  },
  {
    href: "/keys",
    label: "Add keys",
    icon: KeyRound,
    hint: "Get a Cortex API key, bring your own, or connect free ones",
    also: ["/tool"],
  },
  {
    href: "/freeroute",
    label: "FreeRoute",
    icon: Waypoints,
    hint: "Choose where AI requests go and set spending limits",
    also: ["/proxy"],
  },
  {
    href: "/providers",
    label: "Providers",
    icon: Boxes,
    hint: "Connect AI services and check that they work",
  },
  { href: "/ship", label: "Ship", icon: Rocket, hint: "Deploy a folder or GitHub repo" },
];

/** Everything else. Lives in the "More" menu so the bar never overflows. */
export const MORE_NAV: readonly NavItem[] = [
  {
    href: "/ship/cicd",
    label: "Deploy plans",
    icon: GitBranch,
    hint: "Plan a deploy, try a practice run, get a GitHub workflow",
  },
  { href: "/engine", label: "Engine", icon: Server, hint: "AI models your keys can use" },
  {
    href: "/grant",
    label: "App requests",
    icon: UserCheck,
    hint: "Approve an app that asked for a key",
  },
  {
    href: "/gate",
    label: "Gate",
    icon: Shield,
    hint: "Check what an app may do with your keys",
  },
  {
    href: "/peers",
    label: "Peers",
    icon: Network,
    hint: "Check that Cortex and OpenIDE can reach OpenVault",
  },
  { href: "/detect", label: "Device health", icon: HardDrive, hint: "Drive and hardware health" },
  {
    href: "/system",
    label: "System",
    icon: SlidersHorizontal,
    hint: "Hardware checks, who can connect, and the plan list",
  },
  { href: "/settings", label: "Settings", icon: Settings, hint: "App defaults" },
];

const ALL_NAV: readonly NavItem[] = [...PRIMARY_NAV, ...MORE_NAV];

function matchesPath(pathname: string, prefix: string): boolean {
  if (prefix === "/") return pathname === "/";
  return pathname === prefix || pathname.startsWith(`${prefix}/`);
}

/**
 * The one nav entry for this path. The longest matching prefix wins, so
 * /ship/cicd lights up Builds only, not Ship as well.
 */
export function activeNavHref(pathname: string): string | null {
  let best: string | null = null;
  let bestLength = -1;
  for (const item of ALL_NAV) {
    for (const prefix of [item.href, ...(item.also ?? [])]) {
      if (prefix.length > bestLength && matchesPath(pathname, prefix)) {
        best = item.href;
        bestLength = prefix.length;
      }
    }
  }
  return best;
}

const focusRing = "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40";

function NavLink({ item, active }: { item: NavItem; active: boolean }) {
  const Icon = item.icon;
  return (
    <Link
      href={item.href}
      title={item.hint}
      aria-current={active ? "page" : undefined}
      className={cn(
        "no-drag inline-flex h-8 items-center gap-1.5 whitespace-nowrap rounded-lg px-2.5 text-[13px] font-medium transition-colors",
        focusRing,
        active
          ? "bg-accent text-accent-foreground"
          : "text-muted-foreground hover:bg-accent/60 hover:text-foreground",
      )}
      style={NO_DRAG}
    >
      <Icon className="size-4 shrink-0" strokeWidth={2} aria-hidden="true" />
      {item.label}
    </Link>
  );
}

interface NavSection {
  title?: string;
  items: readonly NavItem[];
}

/**
 * A menu of page links. Built on the shared DismissiblePopover (outside click,
 * focus leaving and Escape all close it) with real <Link>s, so middle-click and
 * "open in new tab" keep working. Arrow keys move between items.
 */
function NavMenu({
  label,
  sections,
  activeHref,
  highlighted,
  align = "start",
  className,
  fullWidthOnPhone = false,
  children,
}: {
  label: string;
  sections: readonly NavSection[];
  activeHref: string | null;
  highlighted: boolean;
  align?: "start" | "end";
  className?: string;
  /** Pins the panel to the screen's side gutters below `sm` (phone menu). */
  fullWidthOnPhone?: boolean;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const menuId = useId();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);

  const menuItems = () =>
    Array.from(panelRef.current?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? []);

  const focusAt = (index: number) => {
    const items = menuItems();
    if (items.length === 0) return;
    items[(index + items.length) % items.length]?.focus();
  };

  // Set when the menu is opened from the keyboard; the effect below moves focus
  // into the menu once it has rendered.
  const pendingFocus = useRef<"first" | "last" | null>(null);

  useEffect(() => {
    if (!open || !pendingFocus.current) return;
    focusAt(pendingFocus.current === "first" ? 0 : -1);
    pendingFocus.current = null;
  });

  const openAndFocus = (which: "first" | "last") => {
    pendingFocus.current = which;
    setOpen(true);
  };

  const onTriggerClick = (event: MouseEvent<HTMLButtonElement>) => {
    if (open) {
      setOpen(false);
      return;
    }
    // detail === 0 means Enter or Space, so move focus into the menu.
    if (event.detail === 0) openAndFocus("first");
    else setOpen(true);
  };

  const onTriggerKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (event.key === "ArrowDown") {
      event.preventDefault();
      openAndFocus("first");
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      openAndFocus("last");
    }
  };

  const onPanelKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const items = menuItems();
    const current = items.indexOf(document.activeElement as HTMLElement);
    if (event.key === "ArrowDown") {
      event.preventDefault();
      focusAt(current + 1);
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      focusAt(current - 1);
    } else if (event.key === "Home") {
      event.preventDefault();
      focusAt(0);
    } else if (event.key === "End") {
      event.preventDefault();
      focusAt(-1);
    } else if (event.key === "Escape") {
      event.preventDefault();
      setOpen(false);
      triggerRef.current?.focus();
    }
  };

  return (
    <DismissiblePopover open={open} onOpenChange={setOpen} className={cn("relative", className)}>
      <button
        ref={triggerRef}
        type="button"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        aria-label={label}
        onClick={onTriggerClick}
        onKeyDown={onTriggerKeyDown}
        className={cn(
          "no-drag inline-flex h-8 max-w-full items-center gap-1.5 whitespace-nowrap rounded-lg px-2.5 text-[13px] font-medium transition-colors",
          focusRing,
          highlighted || open
            ? "bg-accent text-accent-foreground"
            : "text-muted-foreground hover:bg-accent/60 hover:text-foreground",
        )}
        style={NO_DRAG}
      >
        {children}
        <ChevronDown
          className={cn("size-3.5 shrink-0 transition-transform", open && "rotate-180")}
          aria-hidden="true"
        />
      </button>

      {open && (
        <div
          ref={panelRef}
          id={menuId}
          role="menu"
          aria-label={label}
          onKeyDown={onPanelKeyDown}
          className={cn(
            "no-drag z-50 overflow-y-auto max-h-[calc(100dvh-var(--ov-topbar-h)-1rem)]",
            "rounded-2xl border border-border bg-popover p-1.5 text-popover-foreground shadow-lg",
            // Glass popovers are translucent, and a blur nested in the blurred
            // header cannot see the page, so the menu gets a solid fill there.
            "glass:bg-background",
            "animate-in fade-in slide-in-from-top-2 duration-150",
            // The header is fixed and full-width, so `fixed` here lines up with
            // the screen edges whether or not the header creates a containing block.
            fullWidthOnPhone
              ? "fixed inset-x-4 top-[calc(var(--ov-topbar-h)+0.25rem)] sm:absolute sm:inset-x-auto sm:top-full sm:mt-2 sm:w-80"
              : "absolute top-full mt-2 w-[min(20rem,calc(100vw-2rem))]",
            align === "end" ? "sm:end-0" : "sm:start-0",
            !fullWidthOnPhone && (align === "end" ? "end-0" : "start-0"),
          )}
          style={NO_DRAG}
        >
          {sections.map((section, index) => (
            <div
              key={section.title ?? index}
              role="group"
              aria-label={section.title}
              className={cn(index > 0 && "mt-1.5 border-t border-border pt-1.5")}
            >
              {section.title && (
                <p
                  aria-hidden="true"
                  className="px-3 pb-1 pt-1.5 text-xs font-medium text-muted-foreground"
                >
                  {section.title}
                </p>
              )}
              {section.items.map((item) => {
                const Icon = item.icon;
                const active = item.href === activeHref;
                return (
                  <Link
                    key={item.href}
                    href={item.href}
                    role="menuitem"
                    aria-current={active ? "page" : undefined}
                    onClick={() => setOpen(false)}
                    className={cn(
                      "flex items-start gap-3 rounded-xl px-3 py-2 transition-colors",
                      "hover:bg-accent focus-visible:bg-accent focus-visible:outline-none",
                      active && "bg-accent/70",
                    )}
                  >
                    <Icon
                      className={cn(
                        "mt-0.5 size-4 shrink-0",
                        active ? "text-primary" : "text-muted-foreground",
                      )}
                      aria-hidden="true"
                    />
                    <span className="min-w-0 flex-1">
                      <span className="block text-sm font-medium text-foreground">
                        {item.label}
                      </span>
                      <span className="block text-xs leading-snug text-muted-foreground">
                        {item.hint}
                      </span>
                    </span>
                    {active && (
                      <Check className="mt-0.5 size-4 shrink-0 text-primary" aria-hidden="true" />
                    )}
                  </Link>
                );
              })}
            </div>
          ))}
        </div>
      )}
    </DismissiblePopover>
  );
}

function SkinPicker() {
  const { theme, setTheme } = useTheme();
  const current = THEMES.find((t) => t.id === theme)?.label ?? "Theme";
  const actions: MenuAction[] = THEMES.map((t) => ({
    id: t.id,
    label: t.label,
    icon:
      theme === t.id ? (
        <>
          <Check className="size-4 text-primary" aria-hidden="true" />
          <span className="sr-only">Selected:</span>
        </>
      ) : (
        <span className="size-4" aria-hidden="true" />
      ),
    onClick: () => setTheme(t.id as Theme),
  }));

  return (
    <DropdownMenu
      align="right"
      actions={actions}
      triggerClassName={cn("no-drag inline-flex rounded-lg", focusRing)}
      trigger={
        <span
          className="no-drag inline-flex h-8 items-center gap-1.5 rounded-lg px-2.5 text-[13px] font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-accent-foreground"
          title="Change theme"
          style={NO_DRAG}
        >
          <Palette className="size-4" aria-hidden="true" />
          <span className="sr-only">Change theme</span>
          <span className="hidden xl:inline" aria-hidden="true">
            {current}
          </span>
        </span>
      }
    />
  );
}

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);

/**
 * Says whether this page was opened on the computer that runs OpenVault.
 * Some actions only work there, so a page opened from another device is
 * always flagged, at every width.
 */
function WhereBadge() {
  const [local, setLocal] = useState<boolean | null>(null);

  useEffect(() => {
    setLocal(LOOPBACK_HOSTS.has(window.location.hostname));
  }, []);

  if (local === null) return null;

  return (
    <span
      className={cn(
        "items-center gap-1.5 whitespace-nowrap rounded-full border border-border px-2.5 py-1 text-xs text-muted-foreground",
        local ? "hidden xl:inline-flex" : "inline-flex px-2 sm:px-2.5",
      )}
      title={
        local
          ? "You opened OpenVault on the computer that runs it."
          : "You opened OpenVault from another device. Some actions only work on the computer that runs it."
      }
    >
      <span
        className={cn("size-1.5 rounded-full", local ? "bg-success-solid" : "bg-warning-solid")}
        aria-hidden="true"
      />
      {/* Phones keep the dot; the words come back from sm up. */}
      <span className="sr-only sm:not-sr-only">{local ? "This computer" : "Other device"}</span>
    </span>
  );
}

/**
 * Shown on every page while this browser is not signed in, so the way to sign
 * in is always one click away. It comes back here after signing in.
 */
function SignInButton({ pathname }: { pathname: string }) {
  const session = useConsoleSession();
  const [href, setHref] = useState("");
  const signedOut = session.status === "signed-out" && session.ready;
  const elsewhere = session.status === "other-local";

  useEffect(() => {
    const target = `${CONSOLE_SIGNIN_PAGE}#next=${encodeURIComponent(pathname)}`;
    setHref(elsewhere ? signInHostUrl(target) : target);
  }, [pathname, elsewhere]);

  if (pathname === CONSOLE_SIGNIN_PAGE || !href || (!signedOut && !elsewhere)) return null;

  return (
    <a
      href={href}
      className={cn(
        "no-drag inline-flex h-8 items-center gap-1.5 whitespace-nowrap rounded-lg bg-primary px-2.5 text-[13px] font-medium text-primary-foreground transition-colors hover:bg-primary/90",
        focusRing,
      )}
      style={NO_DRAG}
      title={
        elsewhere
          ? "Sign-in works at http://127.0.0.1. This opens the sign-in page there."
          : "Sign this browser in once to save, test and change keys."
      }
    >
      <LogIn className="size-4" aria-hidden="true" />
      Sign in
    </a>
  );
}

/** macOS draws the window buttons over the bar's left edge in the desktop app. */
function useMacWindowInset(): boolean {
  const [inset, setInset] = useState(false);
  useEffect(() => {
    const desktop = (window as { openvault?: { isDesktop?: boolean; platform?: string } })
      .openvault;
    setInset(!!desktop?.isDesktop && desktop.platform === "darwin");
  }, []);
  return inset;
}

export function AppBar() {
  const pathname = usePathname() ?? "/";
  const activeHref = activeNavHref(pathname);
  const activeItem = ALL_NAV.find((item) => item.href === activeHref);
  const moreActive = MORE_NAV.some((item) => item.href === activeHref);
  const macInset = useMacWindowInset();

  return (
    <header
      data-glass
      className={cn(
        "fixed inset-x-0 top-0 z-40 h-[var(--ov-topbar-h)]",
        "border-b border-border bg-card backdrop-blur-md supports-[backdrop-filter]:bg-card/80",
      )}
      style={DRAG}
    >
      <div
        className="mx-auto flex h-full max-w-[1600px] items-center gap-2 px-4 sm:px-6 lg:px-8"
        style={macInset ? { paddingLeft: 88 } : undefined}
      >
        <Link
          href="/"
          className={cn("no-drag mr-2 flex shrink-0 items-center gap-2.5 rounded-lg", focusRing)}
          style={NO_DRAG}
        >
          <span
            className="flex size-7 items-center justify-center rounded-lg bg-primary text-[11px] font-bold tracking-wide text-primary-foreground"
            aria-hidden="true"
          >
            OV
          </span>
          <span className="text-sm font-semibold tracking-tight text-foreground max-[359px]:sr-only">
            OpenVault
          </span>
        </Link>

        {/* Wide screens: the main pages as links, everything else under More. */}
        <nav
          aria-label="Main"
          className="no-drag hidden items-center gap-0.5 lg:flex"
          style={NO_DRAG}
        >
          {PRIMARY_NAV.map((item) => (
            <NavLink key={item.href} item={item} active={item.href === activeHref} />
          ))}
          <NavMenu
            label="More pages"
            sections={[{ items: MORE_NAV }]}
            activeHref={activeHref}
            highlighted={moreActive}
            align="end"
          >
            More
          </NavMenu>
        </nav>

        {/* Phones and tablets: one menu with every page. */}
        <nav aria-label="Main" className="no-drag min-w-0 lg:hidden" style={NO_DRAG}>
          <NavMenu
            className="min-w-0"
            fullWidthOnPhone
            label={activeItem ? `Menu, ${activeItem.label}` : "Menu"}
            sections={[
              { title: "Main", items: PRIMARY_NAV },
              { title: "More", items: MORE_NAV },
            ]}
            activeHref={activeHref}
            highlighted={false}
          >
            <Menu className="size-4 shrink-0" aria-hidden="true" />
            <span className="min-w-0 max-w-[9rem] truncate text-foreground">
              {activeItem?.label ?? "Menu"}
            </span>
          </NavMenu>
        </nav>

        {/* Empty, draggable space in the desktop app. */}
        <div className="h-full min-w-2 flex-1" aria-hidden="true" />

        <div className="no-drag flex shrink-0 items-center gap-1.5" style={NO_DRAG}>
          <WhereBadge />
          <SignInButton pathname={pathname} />
          <SkinPicker />
        </div>
      </div>
    </header>
  );
}

export default AppBar;
