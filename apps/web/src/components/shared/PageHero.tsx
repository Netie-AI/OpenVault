import type { ReactNode } from "react";
import { cn } from "@/lib/utils";

interface PageHeroProps {
  title: string;
  description?: string;
  /** Optional eyebrow above the title (e.g. "Sentinel"). */
  eyebrow?: string;
  /** The page's main buttons, centred under the description. */
  actions?: ReactNode;
  className?: string;
}

/**
 * Centred hero for section landing pages. Sized to sit under the app bar
 * without pushing the page's content off the first screen.
 *
 * The vendor original hardcoded `text-white` because it only ever sat on their
 * dark marketing background. Ours renders on all five themes, so it reads from
 * the token layer instead.
 */
export default function PageHero({
  title,
  description,
  eyebrow,
  actions,
  className,
}: PageHeroProps) {
  return (
    <div className={cn("mb-10 text-center lg:mb-12", className)}>
      {eyebrow && (
        <p className="mb-3 text-xs font-semibold uppercase tracking-[0.18em] text-muted-foreground">
          {eyebrow}
        </p>
      )}

      <h1 className="text-3xl font-semibold tracking-tight text-foreground md:text-4xl">
        {title}
      </h1>

      {description && (
        <p className="mx-auto mt-4 max-w-2xl text-base leading-relaxed text-muted-foreground lg:text-lg">
          {description}
        </p>
      )}

      {actions && (
        <div className="mt-6 flex flex-wrap items-center justify-center gap-3">{actions}</div>
      )}
    </div>
  );
}
