"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { cn } from "@/lib/utils";
import { NAV_GROUPS, matchNav } from "./nav";

/**
 * Phones and tablets: the six places, where a thumb reaches them. Fixed to the
 * bottom edge and as short as a tap target allows; PageContainer and the toast
 * stack leave room for it through --ov-bottombar-h, so it never covers a
 * button. Hidden from lg up, where the top bar has the same links.
 */
export function BottomBar() {
  const pathname = usePathname() ?? "/";
  const active = matchNav(pathname)?.group.id ?? null;

  return (
    <nav
      aria-label="Main"
      data-glass
      className={cn(
        "fixed inset-x-0 bottom-0 z-40 lg:hidden",
        "border-t border-border bg-card backdrop-blur-md supports-[backdrop-filter]:bg-card/90",
        "pb-[env(safe-area-inset-bottom)]",
      )}
    >
      <ul className="mx-auto grid h-14 max-w-xl grid-cols-6">
        {NAV_GROUPS.map((group) => {
          const Icon = group.icon;
          const on = group.id === active;
          return (
            <li key={group.id} className="min-w-0">
              <Link
                href={group.pages[0].href}
                aria-current={on ? "page" : undefined}
                className={cn(
                  "flex h-full flex-col items-center justify-center gap-0.5 px-1 text-[11px] font-medium",
                  "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40",
                  on ? "text-primary" : "text-muted-foreground hover:text-foreground",
                )}
              >
                <Icon className="size-5 shrink-0" strokeWidth={on ? 2.25 : 2} aria-hidden="true" />
                <span className="max-w-full truncate">{group.label}</span>
              </Link>
            </li>
          );
        })}
      </ul>
    </nav>
  );
}

export default BottomBar;
