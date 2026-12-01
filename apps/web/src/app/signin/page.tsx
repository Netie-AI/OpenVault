"use client";

/**
 * Where a sign-in link lands: /signin#code=<code>&next=<path>.
 *
 * The code is in the URL fragment, so it never reaches a server log. This page
 * removes it from the address bar at once, sends it to POST /console/login,
 * keeps the session value it gets back (lib/api/consoleSession.ts) and goes on
 * to `next`, which must be a path on this console. Opened without a code, it is
 * a plain sign-in page.
 */

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { CheckCircle2, ExternalLink, Loader2 } from "lucide-react";
import { ConsoleSignIn } from "@/components/shared/ConsoleSignIn";
import { Button } from "@/components/ui/button";
import { PageContainer } from "@/components/ui/PageContainer";
import { PageHeader } from "@/components/ui/PageHeader";
import { LOCAL_CONSOLE_URL } from "@/keys/copy";
import {
  CONSOLE_SIGNIN_PAGE,
  consolePlace,
  fetchConsoleSession,
  safeNextPath,
  signInHostUrl,
  signInWithCode,
} from "@/lib/api/consoleSession";

type View =
  | { kind: "working" }
  | { kind: "form"; message: string }
  | { kind: "done" }
  | { kind: "other-local"; url: string }
  | { kind: "remote" };

export default function SignInPage() {
  const [view, setView] = useState<View>({ kind: "working" });
  const next = useRef("/");
  // Read the link once: the dev build runs effects twice, and the first run
  // already removed the code from the address bar.
  const started = useRef(false);

  useEffect(() => {
    if (started.current) return;
    started.current = true;
    const { hash, origin, pathname } = window.location;
    const params = new URLSearchParams(hash.startsWith("#") ? hash.slice(1) : hash);
    const code = params.get("code") ?? "";
    next.current = safeNextPath(params.get("next"), origin);

    const place = consolePlace();
    if (place === "other-local") {
      // The code is bound to the admin token, not the address, so it still
      // works on 127.0.0.1. Hand it over without it touching a server log.
      if (code) {
        window.location.replace(signInHostUrl(`${CONSOLE_SIGNIN_PAGE}${hash}`));
        return;
      }
      setView({ kind: "other-local", url: signInHostUrl(CONSOLE_SIGNIN_PAGE) });
      return;
    }
    if (hash) window.history.replaceState(null, "", pathname);
    if (place === "remote") {
      setView({ kind: "remote" });
      return;
    }
    if (!code) {
      void fetchConsoleSession().then((state) =>
        setView(state?.signedIn ? { kind: "done" } : { kind: "form", message: "" }),
      );
      return;
    }
    void signInWithCode(code).then((result) => {
      if (result.ok) window.location.replace(next.current);
      else setView({ kind: "form", message: result.message });
    });
  }, []);

  return (
    <PageContainer>
      <PageHeader
        title="Sign in"
        description="Sign this browser in once. It then saves, tests, shows and removes keys, passwords and cards for 30 days."
      />
      <section
        data-glass
        aria-live="polite"
        className="max-w-xl rounded-2xl border border-border bg-card p-5"
      >
        {view.kind === "working" ? (
          <p className="flex items-center gap-2 text-sm text-muted-foreground">
            <Loader2 className="size-4 animate-spin" aria-hidden="true" />
            Signing this browser in...
          </p>
        ) : null}

        {view.kind === "form" ? (
          <>
            {view.message ? (
              <p role="alert" className="mb-3 text-sm text-danger">
                {view.message}
              </p>
            ) : null}
            <ConsoleSignIn onSignedIn={() => window.location.replace(next.current)} />
          </>
        ) : null}

        {view.kind === "done" ? (
          <div className="space-y-3">
            <p className="flex items-center gap-2 text-sm text-foreground">
              <CheckCircle2 className="size-4 text-success" aria-hidden="true" />
              This browser is already signed in.
            </p>
            <Button asChild size="sm">
              <Link href={next.current}>Continue</Link>
            </Button>
          </div>
        ) : null}

        {view.kind === "other-local" ? (
          <div className="space-y-3">
            <p className="text-sm text-foreground/80">
              Sign-in works at http://127.0.0.1, not at localhost.
            </p>
            <Button asChild size="sm">
              <a href={view.url}>
                <ExternalLink aria-hidden="true" />
                Open the sign-in page on 127.0.0.1
              </a>
            </Button>
          </div>
        ) : null}

        {view.kind === "remote" ? (
          <p className="text-sm text-foreground/80">
            Sign-in only works on the computer that runs OpenVault. Open{" "}
            <code className="font-mono text-foreground">
              {LOCAL_CONSOLE_URL}
              {CONSOLE_SIGNIN_PAGE}
            </code>{" "}
            there.
          </p>
        ) : null}
      </section>
    </PageContainer>
  );
}
