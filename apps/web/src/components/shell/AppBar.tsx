"use client";

import { useEffect, useRef, useState } from "react";
import type { CSSProperties } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { Check, LogIn, Palette } from "lucide-react";
import { cn } from "@/lib/utils";
import DropdownMenu, { type MenuAction } from "@/components/ui/DropdownMenu";
import { THEMES, useTheme, type Theme } from "@/components/theme-provider";
import { CONSOLE_SIGNIN_PAGE, signInHostUrl } from "@/lib/api/consoleSession";
import { useConsoleSession } from "@/lib/api/useConsoleSession";
import { NAV_GROUPS, matchNav, type NavGroup } from "./nav";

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

const focusRing = "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40";

/** Wide screens: one link per group. It opens the group's first page. */
function GroupLink({ group, active }: { group: NavGroup; active: boolean }) {
  const Icon = group.icon;
  return (
    <Link
      href={group.pages[0].href}
      title={group.pages.map((page) => page.label).join(", ")}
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
      {group.label}
    </Link>
  );
}

/**
 * Phones and tablets: the top bar slides away while you scroll down and comes
 * back as soon as you scroll up, so it never sits on top of your work. The
 * desktop app keeps it, because it is the window's drag handle there.
 */
function useHideOnScroll(enabled: boolean): boolean {
  const [hidden, setHidden] = useState(false);
  const last = useRef(0);

  useEffect(() => {
    if (!enabled) {
      setHidden(false);
      return;
    }
    last.current = window.scrollY;
    const onScroll = () => {
      const y = window.scrollY;
      const delta = y - last.current;
      if (Math.abs(delta) < 8) return;
      // Near the top it always shows; the page title sits right under it.
      setHidden(delta > 0 && y > 120);
      last.current = y;
    };
    window.addEventListener("scroll", onScroll, { passive: true });
    return () => window.removeEventListener("scroll", onScroll);
  }, [enabled]);

  return hidden;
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
function useDesktopWindow(): { desktop: boolean; macInset: boolean } {
  const [state, setState] = useState({ desktop: false, macInset: false });
  useEffect(() => {
    const host = (window as { openvault?: { isDesktop?: boolean; platform?: string } })
      .openvault;
    const desktop = !!host?.isDesktop;
    setState({ desktop, macInset: desktop && host?.platform === "darwin" });
  }, []);
  return state;
}

export function AppBar() {
  const pathname = usePathname() ?? "/";
  const activeGroup = matchNav(pathname)?.group.id ?? null;
  const { desktop, macInset } = useDesktopWindow();
  const hidden = useHideOnScroll(!desktop);

  return (
    <header
      data-glass
      data-hidden={hidden ? "true" : undefined}
      className={cn(
        "fixed inset-x-0 top-0 z-40 h-[var(--ov-topbar-h)]",
        "border-b border-border bg-card backdrop-blur-md supports-[backdrop-filter]:bg-card/80",
        "transition-transform duration-200 motion-reduce:transition-none",
        "max-lg:data-[hidden=true]:-translate-y-full",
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
          <span className="text-sm font-semibold tracking-tight text-foreground">OpenVault</span>
        </Link>

        {/* Wide screens only. Phones and tablets get the bottom bar instead. */}
        <nav aria-label="Main" className="no-drag hidden items-center gap-0.5 lg:flex" style={NO_DRAG}>
          {NAV_GROUPS.map((group) => (
            <GroupLink key={group.id} group={group} active={group.id === activeGroup} />
          ))}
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
