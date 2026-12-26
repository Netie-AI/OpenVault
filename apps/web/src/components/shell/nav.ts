import {
  KeyRound,
  LayoutDashboard,
  Rocket,
  Settings,
  UserCheck,
  Waypoints,
  type LucideIcon,
} from "lucide-react";

/** One page. Its label is the tab text and matches the page's own title. */
export interface NavPage {
  href: string;
  label: string;
  /** One short line on what the page is for. Used as the tooltip. */
  hint: string;
  /** Other path prefixes that belong to this page (old URLs, sub-flows). */
  also?: readonly string[];
}

/**
 * One place in the bar. Pages that do related jobs share a group, so the bar
 * has six places instead of fourteen and the related pages sit side by side
 * as tabs. URLs did not change: apps and docs link straight to these paths.
 */
export interface NavGroup {
  id: string;
  label: string;
  icon: LucideIcon;
  pages: readonly NavPage[];
}

export const NAV_GROUPS: readonly NavGroup[] = [
  {
    id: "home",
    label: "Home",
    icon: LayoutDashboard,
    pages: [{ href: "/", label: "Overview", hint: "Start here" }],
  },
  {
    id: "keys",
    label: "Keys",
    icon: KeyRound,
    pages: [
      { href: "/vault", label: "Vault", hint: "Keys and sign-ins, and who may use them" },
      { href: "/vault/all", label: "All details", hint: "Order, import, cards and old keys" },
      { href: "/keys", label: "Add keys", hint: "Add AI keys", also: ["/tool"] },
    ],
  },
  {
    id: "ai",
    label: "AI",
    icon: Waypoints,
    pages: [
      { href: "/freeroute", label: "FreeRoute", hint: "Where AI requests go", also: ["/proxy"] },
      { href: "/providers", label: "Providers", hint: "Connect AI services" },
      { href: "/engine", label: "Models", hint: "Models your keys can use" },
    ],
  },
  {
    id: "ship",
    label: "Ship",
    icon: Rocket,
    pages: [
      { href: "/ship", label: "Deploy", hint: "Deploy your app" },
      { href: "/ship/cicd", label: "Deploy plans", hint: "Plan and practise a deploy" },
    ],
  },
  {
    id: "apps",
    label: "Apps",
    icon: UserCheck,
    pages: [
      { href: "/grant", label: "App requests", hint: "Apps asking for a key" },
      { href: "/gate", label: "Permissions", hint: "What an app may do" },
      { href: "/peers", label: "Connections", hint: "Apps that connect to OpenVault" },
    ],
  },
  {
    id: "settings",
    label: "Settings",
    icon: Settings,
    pages: [
      { href: "/settings", label: "Settings", hint: "App defaults" },
      { href: "/system", label: "System", hint: "Network access and plans" },
      { href: "/detect", label: "Device health", hint: "Disk and hardware" },
    ],
  },
];

function matchesPath(pathname: string, prefix: string): boolean {
  if (prefix === "/") return pathname === "/";
  return pathname === prefix || pathname.startsWith(`${prefix}/`);
}

export interface NavMatch {
  group: NavGroup;
  page: NavPage;
}

/**
 * The one page (and its group) for this path. The longest matching prefix
 * wins, so /ship/cicd lights up Deploy plans, not Deploy as well.
 */
export function matchNav(pathname: string): NavMatch | null {
  let best: NavMatch | null = null;
  let bestLength = -1;
  for (const group of NAV_GROUPS) {
    for (const page of group.pages) {
      for (const prefix of [page.href, ...(page.also ?? [])]) {
        if (prefix.length > bestLength && matchesPath(pathname, prefix)) {
          best = { group, page };
          bestLength = prefix.length;
        }
      }
    }
  }
  return best;
}

/** Href of the active page, kept for older callers. */
export function activeNavHref(pathname: string): string | null {
  return matchNav(pathname)?.page.href ?? null;
}
