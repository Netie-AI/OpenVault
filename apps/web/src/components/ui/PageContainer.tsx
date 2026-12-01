import type { ReactNode } from "react";
import { cn } from "@/lib/utils";
import { SectionTabs } from "@/components/shell/SectionTabs";

interface PageContainerProps {
  children: ReactNode;
  className?: string;
  outerClassName?: string;
  fullScreen?: boolean;
  /**
   * Element for the content wrapper. Defaults to `main` (with id="main", the
   * skip link's target). Pass "div" when this renders inside another page.
   */
  as?: "main" | "div" | "section";
}

/**
 * The one place in the app that owns page-level top padding.
 *
 * The app bar is fixed and full-width, so every page is pushed down by its
 * height (`--ov-topbar-h`, defined with the theme tokens) plus one fixed gap,
 * read here and nowhere else. If a page sets its own `pt-*` it will double- or
 * under-pad against the bar; that is the bug this component exists to prevent,
 * so treat any `pt-*` on a page as a defect.
 *
 * Side padding matches the AppBar (px-4 / sm:px-6 / lg:px-8) so the logo and
 * the page title line up at every width.
 */
export function PageContainer({
  children,
  className,
  outerClassName,
  fullScreen = true,
  as: Element = "main",
}: PageContainerProps) {
  const inner = (
    <Element
      id={Element === "main" ? "main" : undefined}
      tabIndex={Element === "main" ? -1 : undefined}
      className={cn(
        // Bottom room clears the phone bottom bar (0 from lg up).
        "mx-auto w-full max-w-[1600px] px-4 pb-[calc(4rem+var(--ov-bottombar-h))] outline-none sm:px-6 lg:px-8",
        "pt-[calc(var(--ov-topbar-h)+1.5rem)] sm:pt-[calc(var(--ov-topbar-h)+2rem)]",
        className,
      )}
    >
      {Element === "main" && <SectionTabs />}
      {children}
    </Element>
  );

  if (!fullScreen) return inner;

  return <div className={cn("min-h-screen bg-background", outerClassName)}>{inner}</div>;
}

export default PageContainer;
