"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { cn } from "@/lib/utils";
import { matchNav } from "./nav";

/**
 * The pages of the current group, as one row of tabs above the page title.
 * Only shown when the group has more than one page. It scrolls away with the
 * page instead of sticking, so it costs no room while you work.
 */
export function SectionTabs() {
  const pathname = usePathname() ?? "/";
  const match = matchNav(pathname);
  if (!match || match.group.pages.length < 2) return null;

  return (
    <nav aria-label={match.group.label} className="-mx-1 mb-6 overflow-x-auto">
      <ul className="flex w-max min-w-full gap-1 border-b border-border px-1">
        {match.group.pages.map((page) => {
          const on = page.href === match.page.href;
          return (
            <li key={page.href}>
              <Link
                href={page.href}
                title={page.hint}
                aria-current={on ? "page" : undefined}
                className={cn(
                  "-mb-px inline-flex h-10 items-center whitespace-nowrap border-b-2 px-3 text-sm font-medium transition-colors",
                  "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40",
                  on
                    ? "border-primary text-foreground"
                    : "border-transparent text-muted-foreground hover:text-foreground",
                )}
              >
                {page.label}
              </Link>
            </li>
          );
        })}
      </ul>
    </nav>
  );
}

export default SectionTabs;
