"use client";

import { useEffect, useId, useState, type FormEvent } from "react";
import { LogIn } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { CONSOLE_SIGNIN_SCRIPT, signInConsole } from "@/lib/api/consoleSession";
import { cn } from "@/lib/utils";

export interface ConsoleSignInProps {
  /** Runs after a good sign-in. Defaults to reloading the page. */
  onSignedIn?: () => void;
  className?: string;
}

/**
 * Paste the admin token once to sign this browser in for 30 days. The token
 * goes in a POST body to /console/login and is cleared from the field.
 */
export function ConsoleSignIn({ onSignedIn, className }: ConsoleSignInProps) {
  const fieldId = useId();
  const [token, setToken] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  // The desktop app signs itself in; the script only reaches the default browser.
  const [desktop, setDesktop] = useState(false);

  useEffect(() => {
    setDesktop(Boolean(window.openvault?.isDesktop));
  }, []);

  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (busy) return;
    setBusy(true);
    setError("");
    const result = await signInConsole(token);
    setBusy(false);
    setToken("");
    if (!result.ok) {
      setError(result.message);
      return;
    }
    if (onSignedIn) onSignedIn();
    else window.location.reload();
  }

  return (
    <form onSubmit={(e) => void submit(e)} className={cn("space-y-2", className)}>
      <label htmlFor={fieldId} className="text-xs font-medium text-foreground/80">
        Paste the admin token once
      </label>
      <div className="flex flex-col gap-2 sm:flex-row">
        <Input
          id={fieldId}
          type="password"
          // Not a password to remember: keep browser and extension password
          // managers from offering to save it.
          autoComplete="one-time-code"
          data-1p-ignore=""
          data-lpignore="true"
          data-bwignore=""
          spellCheck={false}
          value={token}
          onChange={(e) => {
            setToken(e.target.value);
            if (error) setError("");
          }}
          placeholder="From the admin_token file"
          className="h-9 min-w-0 sm:max-w-xs"
          aria-invalid={error ? true : undefined}
        />
        <Button type="submit" size="sm" disabled={busy || !token.trim()} className="shrink-0">
          <LogIn aria-hidden="true" />
          {busy ? "Signing in..." : "Sign in this browser"}
        </Button>
      </div>
      {error ? (
        <p role="alert" className="text-sm text-danger">
          {error}
        </p>
      ) : null}
      <p className="text-xs leading-relaxed text-muted-foreground">
        The token is in the admin_token file in your OpenVault data folder.
        {desktop ? null : (
          <>
            {" "}
            To skip pasting, run{" "}
            <code className="break-all font-mono text-foreground/80">{CONSOLE_SIGNIN_SCRIPT}</code>{" "}
            on this computer. It opens your default browser already signed in.
          </>
        )}{" "}
        This browser then stays signed in for 30 days.
      </p>
    </form>
  );
}

export default ConsoleSignIn;
