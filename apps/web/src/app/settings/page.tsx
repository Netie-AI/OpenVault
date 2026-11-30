"use client";

/**
 * Local desktop defaults. Clipboard background poll is OFF unless the user
 * turns it on here (CLIPDROP_CONTRACT §3).
 */

import { useEffect, useState, type ReactNode } from "react";
import { Check, Copy, LogOut } from "lucide-react";
import { ConsoleSignIn } from "@/components/shared/ConsoleSignIn";
import { Button } from "@/components/ui/button";
import { PageContainer } from "@/components/ui/PageContainer";
import { PageHeader } from "@/components/ui/PageHeader";
import { Switch } from "@/components/ui/Switch";
import { LOCAL_CONSOLE_URL } from "@/keys/copy";
import { apiGet, isApiError } from "@/lib/api/client";
import {
  fetchConsoleSession,
  onLoopbackConsole,
  signOutConsole,
  type ConsoleSessionState,
} from "@/lib/api/consoleSession";
import { cn } from "@/lib/utils";

const CLIPBOARD_PREF_KEY = "openvault.clipboard_watch";

type Bind = { default_host?: string; custody_port?: number };

type Tone = "success" | "danger" | "neutral";

const TONE: Record<Tone, { box: string; dot: string }> = {
  success: { box: "border-success-border bg-success-bg text-success", dot: "bg-success" },
  danger: { box: "border-danger-border bg-danger-bg text-danger", dot: "bg-danger" },
  neutral: { box: "border-border bg-muted/40 text-muted-foreground", dot: "bg-muted-foreground/60" },
};

function StatusBadge({ tone, children }: { tone: Tone; children: ReactNode }) {
  return (
    <span
      className={cn(
        "inline-flex shrink-0 items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-xs font-medium",
        TONE[tone].box,
      )}
    >
      <span aria-hidden className={cn("size-1.5 rounded-full", TONE[tone].dot)} />
      {children}
    </span>
  );
}

function storePref(enabled: boolean): void {
  try {
    localStorage.setItem(CLIPBOARD_PREF_KEY, enabled ? "1" : "0");
  } catch {
    /* storage blocked: the switch still reflects the live state */
  }
}

function readPref(): boolean {
  try {
    return localStorage.getItem(CLIPBOARD_PREF_KEY) === "1";
  } catch {
    return false;
  }
}

/** Apps reach the gateway on the API port, never the console port. */
function gatewayAddress(bind: Bind): string {
  const raw = bind.default_host || "127.0.0.1";
  const host = raw === "0.0.0.0" || raw === "::" ? "127.0.0.1" : raw;
  const port = bind.custody_port ?? 5000;
  return `http://${host}:${port}/v1`;
}

export default function SettingsPage() {
  // Read the desktop bridge after mount, so the server and client render the same first frame.
  const [isDesktop, setIsDesktop] = useState(false);
  const [watchClipboard, setWatchClipboard] = useState(false);
  const [ready, setReady] = useState(false);
  const [toggleErr, setToggleErr] = useState("");

  const [running, setRunning] = useState<"checking" | "yes" | "no">("checking");
  const [address, setAddress] = useState<string | null>(null);
  const [addressErr, setAddressErr] = useState("");
  const [copied, setCopied] = useState<"" | "ok" | "fail">("");
  const [origin, setOrigin] = useState("");
  const [round, setRound] = useState(0);

  // This browser's sign-in. "checking" until the first answer; null if the check failed.
  const [session, setSession] = useState<ConsoleSessionState | null | "checking">("checking");
  const [sessionRound, setSessionRound] = useState(0);
  const [onThisComputer, setOnThisComputer] = useState(true);
  const [linkExpired, setLinkExpired] = useState(false);
  const [signOutErr, setSignOutErr] = useState("");
  const [signingOut, setSigningOut] = useState(false);

  useEffect(() => {
    let cancelled = false;
    setIsDesktop(Boolean(window.openvault?.isDesktop));
    setOrigin(window.location.origin);
    void (async () => {
      try {
        if (window.openvault?.getClipboardWatch) {
          const { enabled } = await window.openvault.getClipboardWatch();
          if (!cancelled) setWatchClipboard(enabled);
        } else if (!cancelled) {
          setWatchClipboard(readPref());
        }
      } catch {
        /* keep the default (off) */
      } finally {
        if (!cancelled) setReady(true);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    const ctrl = new AbortController();
    const { signal } = ctrl;
    void Promise.allSettled([
      apiGet<unknown>("/api/healthz", { signal }),
      apiGet<Bind>("/api/system/bind", { signal }),
    ]).then(([health, bind]) => {
      if (signal.aborted) return;
      setRunning(health.status === "fulfilled" ? "yes" : "no");
      if (bind.status === "fulfilled") {
        setAddress(gatewayAddress(bind.value ?? {}));
        setAddressErr("");
      } else {
        setAddress(null);
        const err = bind.reason;
        setAddressErr(
          isApiError(err) && (err.status === 401 || err.status === 403)
            ? "Open this page on the computer running OpenVault to see the address."
            : "Could not load the address. Check that OpenVault is running, then click Check again.",
        );
      }
    });
    return () => ctrl.abort();
  }, [round]);

  useEffect(() => {
    setOnThisComputer(onLoopbackConsole());
    setLinkExpired(new URLSearchParams(window.location.search).get("signin") === "expired");
  }, []);

  useEffect(() => {
    const ctrl = new AbortController();
    void fetchConsoleSession(ctrl.signal).then((state) => {
      if (!ctrl.signal.aborted) setSession(state);
    });
    return () => ctrl.abort();
  }, [sessionRound]);

  function afterSignIn() {
    setLinkExpired(false);
    window.history.replaceState(null, "", window.location.pathname);
    setSessionRound((n) => n + 1);
  }

  async function signOut() {
    setSigningOut(true);
    setSignOutErr("");
    const ok = await signOutConsole();
    setSigningOut(false);
    if (ok) setSessionRound((n) => n + 1);
    else setSignOutErr("Could not sign out. Try again.");
  }

  const signedIn = session !== "checking" && session !== null && session.signedIn;

  async function onToggle(next: boolean) {
    const previous = watchClipboard;
    setToggleErr("");
    setWatchClipboard(next);
    try {
      let enabled = next;
      if (window.openvault?.setClipboardWatch) {
        const res = await window.openvault.setClipboardWatch(next);
        enabled = res?.enabled ?? next;
        setWatchClipboard(enabled);
      }
      // Save only what the desktop app accepted.
      storePref(enabled);
    } catch {
      setWatchClipboard(previous);
      setToggleErr("Could not change this setting. Try again.");
    }
  }

  async function copyAddress() {
    if (!address) return;
    try {
      await navigator.clipboard.writeText(address);
      setCopied("ok");
      window.setTimeout(() => setCopied(""), 2000);
    } catch {
      setCopied("fail");
    }
  }

  return (
    <PageContainer>
      <PageHeader
        title="Settings"
        description="Choices for this computer. Change the color theme with the button at the top right."
      />

      <div className="space-y-6">
        <section data-glass aria-labelledby="browser-title" className="rounded-2xl border border-border bg-card p-5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 id="browser-title" className="text-sm font-semibold text-foreground">
              This browser
            </h2>
            {session === "checking" ? (
              <StatusBadge tone="neutral">Checking...</StatusBadge>
            ) : signedIn ? (
              <StatusBadge tone="success">Signed in</StatusBadge>
            ) : (
              <StatusBadge tone="neutral">Not signed in</StatusBadge>
            )}
          </div>
          <p className="mt-1 text-sm text-muted-foreground">
            {signedIn
              ? "This browser can save, test, show and remove keys, passwords and cards. The sign-in lasts 30 days."
              : "Sign in once so this browser can save, test, show and remove keys, passwords and cards."}
          </p>
          {linkExpired && !signedIn ? (
            <p role="alert" className="mt-2 text-sm text-danger">
              That sign-in link expired or was not right. A link works for 10 minutes. Run the
              script again, or paste the admin token below.
            </p>
          ) : null}

          {!onThisComputer ? (
            <p className="mt-3 text-sm text-muted-foreground">
              Sign-in only works on the computer that runs OpenVault. Open{" "}
              <code className="font-mono text-foreground">{LOCAL_CONSOLE_URL}</code> there.
            </p>
          ) : session === "checking" ? null : session === null ? (
            <div className="mt-3 flex flex-wrap items-center gap-2">
              <p className="text-sm text-danger">Could not check this browser&apos;s sign-in.</p>
              <Button size="sm" variant="outline" onClick={() => setSessionRound((n) => n + 1)}>
                Check again
              </Button>
            </div>
          ) : signedIn ? (
            <div className="mt-3 flex flex-wrap items-center gap-2">
              <Button size="sm" variant="outline" disabled={signingOut} onClick={() => void signOut()}>
                <LogOut aria-hidden="true" />
                {signingOut ? "Signing out..." : "Sign out this browser"}
              </Button>
              {signOutErr ? <p className="text-sm text-danger">{signOutErr}</p> : null}
            </div>
          ) : !session.ready ? (
            <p className="mt-3 text-sm text-muted-foreground">
              OpenVault has not made its admin token yet. Start OpenVault once, then reload this page.
            </p>
          ) : (
            <ConsoleSignIn className="mt-4" onSignedIn={afterSignIn} />
          )}
        </section>

        <section data-glass aria-labelledby="clip-title" className="rounded-2xl border border-border bg-card p-5">
          <div className="flex items-start justify-between gap-4">
            <div className="min-w-0">
              <h2 id="clip-title" className="text-sm font-semibold text-foreground">
                Watch the clipboard for API keys
              </h2>
              <p className="mt-1 text-sm text-muted-foreground">
                {isDesktop
                  ? "When on, OpenVault notices when you copy an API key, even while it runs in the background. Off until you turn it on."
                  : "Only works in the OpenVault desktop app. In a browser, paste the key on the Keys page instead."}
              </p>
              {toggleErr ? <p className="mt-2 text-sm text-danger">{toggleErr}</p> : null}
            </div>
            <Switch
              checked={watchClipboard}
              onChange={(next) => void onToggle(next)}
              disabled={!ready || !isDesktop}
              ariaLabel="Watch the clipboard for API keys"
            />
          </div>
        </section>

        <section data-glass aria-labelledby="connect-title" className="rounded-2xl border border-border bg-card p-5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 id="connect-title" className="text-sm font-semibold text-foreground">
              Connect your apps
            </h2>
            {running === "checking" ? (
              <StatusBadge tone="neutral">Checking...</StatusBadge>
            ) : running === "yes" ? (
              <StatusBadge tone="success">OpenVault is running</StatusBadge>
            ) : (
              <StatusBadge tone="danger">OpenVault is not answering</StatusBadge>
            )}
          </div>
          <p className="mt-1 text-sm text-muted-foreground">
            Point your apps at this address. They use your saved keys without ever seeing them.
          </p>

          {address ? (
            <div className="mt-4 flex flex-col gap-2 sm:flex-row sm:items-center">
              <code className="min-w-0 flex-1 break-all rounded-lg border border-border bg-background/60 px-3 py-2 font-mono text-sm text-foreground">
                {address}
              </code>
              <Button size="sm" onClick={() => void copyAddress()} className="shrink-0 self-start sm:self-auto">
                {copied === "ok" ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
                {copied === "ok" ? "Copied" : "Copy address"}
              </Button>
            </div>
          ) : (
            <p className="mt-4 text-sm text-muted-foreground">{addressErr || "Loading the address..."}</p>
          )}
          {copied === "fail" ? (
            <p className="mt-2 text-sm text-danger">
              Could not copy. Select the address and copy it yourself.
            </p>
          ) : null}
          {running === "no" || (running === "yes" && !address && addressErr) ? (
            <div className="mt-3 flex flex-wrap items-center gap-2">
              {running === "no" ? (
                <p className="text-sm text-danger">Start OpenVault on this computer, then check again.</p>
              ) : null}
              <Button
                size="sm"
                variant="outline"
                onClick={() => {
                  setRunning("checking");
                  setRound((n) => n + 1);
                }}
              >
                Check again
              </Button>
            </div>
          ) : null}

          <details className="mt-4 text-xs text-muted-foreground">
            <summary className="cursor-pointer select-none font-medium text-foreground/80 hover:text-foreground">
              Technical details
            </summary>
            <ul className="mt-2 space-y-1.5">
              <li>
                Apps send OpenAI-style requests to the <code className="font-mono text-foreground">/v1</code> path
                of the OpenVault API.
              </li>
              <li>
                If you started OpenVault on a different port, use that port in the address instead.
              </li>
              {origin ? (
                <li>
                  This console: <code className="break-all font-mono text-foreground">{origin}</code>. Apps do
                  not connect here.
                </li>
              ) : null}
            </ul>
          </details>
        </section>
      </div>
    </PageContainer>
  );
}
