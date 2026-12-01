"use client";

/**
 * Local desktop defaults. Clipboard background poll is OFF unless the user
 * turns it on here (CLIPDROP_CONTRACT §3).
 */

import { useEffect, useState } from "react";
import Link from "next/link";
import { Check, Copy, ExternalLink, LogOut, RefreshCw } from "lucide-react";
import { ConsoleSignIn } from "@/components/shared/ConsoleSignIn";
import { TechnicalDetails } from "@/components/shared/TechnicalDetails";
import { Button } from "@/components/ui/button";
import { PageContainer } from "@/components/ui/PageContainer";
import { PageHeader } from "@/components/ui/PageHeader";
import { StatusBadge, type StatusTone } from "@/components/ui/StatusBadge";
import { Switch } from "@/components/ui/Switch";
import { LOCAL_CONSOLE_URL } from "@/keys/copy";
import { apiGet, isApiError } from "@/lib/api/client";
import { fetchConsoleSession, signInHostUrl, signOutConsole } from "@/lib/api/consoleSession";
import {
  useConsoleSession,
  type ConsoleSessionStatus,
  type ConsoleSessionView,
} from "@/lib/api/useConsoleSession";

const CLIPBOARD_PREF_KEY = "openvault.clipboard_watch";

type Bind = { default_host?: string; custody_port?: number };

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

function sessionBadge(session: ConsoleSessionView): { tone: StatusTone; label: string } {
  switch (session.status) {
    case "checking":
      return { tone: "neutral", label: "Checking..." };
    case "signed-in":
      return { tone: "success", label: "Signed in" };
    case "unavailable":
      return { tone: "warning", label: "Unknown" };
    case "signed-out":
      return session.ready
        ? { tone: "neutral", label: "Not signed in" }
        : { tone: "warning", label: "Not ready" };
    default:
      return { tone: "neutral", label: "Not signed in" };
  }
}

function SectionHead({
  id,
  title,
  tone,
  label,
}: {
  id: string;
  title: string;
  tone: StatusTone;
  label: string;
}) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-2">
      <h2 id={id} className="text-sm font-semibold text-foreground">
        {title}
      </h2>
      <StatusBadge tone={tone}>{label}</StatusBadge>
    </div>
  );
}

type Note = { text: string; on: string; tone: "success" | "danger" };

function noteKey(status: ConsoleSessionStatus, ready: boolean): string {
  return `${status}:${ready}`;
}

function BrowserSection({ session }: { session: ConsoleSessionView }) {
  const [hereUrl, setHereUrl] = useState("");
  const [rechecking, setRechecking] = useState(false);
  // Tied to the state it was written in, so it disappears once the state moves on.
  const [note, setNote] = useState<Note | null>(null);

  useEffect(() => {
    setHereUrl(signInHostUrl());
  }, []);

  // session.refresh gives no busy signal, so ask once here to show one.
  async function recheck() {
    if (rechecking) return;
    setRechecking(true);
    setNote(null);
    const state = await fetchConsoleSession();
    setRechecking(false);
    session.refresh();
    if (!state) {
      setNote({ text: "Still no answer.", on: noteKey("unavailable", session.ready), tone: "danger" });
    } else if (!state.signedIn && !state.ready) {
      setNote({ text: "Still not ready.", on: noteKey("signed-out", false), tone: "danger" });
    }
  }

  function signOut() {
    signOutConsole();
    setNote({ text: "Signed out.", on: noteKey("signed-out", session.ready), tone: "success" });
  }

  const status = session.status;
  const badge = sessionBadge(session);
  const shownNote =
    note && note.on === noteKey(status, session.ready) ? (
      <p className={note.tone === "success" ? "mt-2 text-sm text-success" : "mt-2 text-sm text-danger"}>
        {note.text}
      </p>
    ) : null;
  const recheckButton = (
    <Button size="sm" variant="outline" className="mt-3" onClick={() => void recheck()} disabled={rechecking}>
      <RefreshCw aria-hidden="true" className={rechecking ? "animate-spin" : undefined} />
      {rechecking ? "Checking..." : "Check again"}
    </Button>
  );

  return (
    <section aria-labelledby="browser-title" className="py-5">
      <SectionHead id="browser-title" title="This browser" tone={badge.tone} label={badge.label} />
      <div aria-live="polite">
        {status === "signed-in" ? (
          <>
            <p className="mt-1 text-sm text-muted-foreground">
              Can change keys, passwords and cards for 30 days.
            </p>
            <Button size="sm" variant="outline" className="mt-3" onClick={signOut}>
              <LogOut aria-hidden="true" />
              Sign out
            </Button>
          </>
        ) : null}

        {status === "signed-out" && session.ready ? (
          <>
            <p className="mt-1 text-sm text-muted-foreground">
              Sign in once to change keys, passwords and cards.
            </p>
            {shownNote}
            <ConsoleSignIn className="mt-3" onSignedIn={session.refresh} />
          </>
        ) : null}

        {status === "signed-out" && !session.ready ? (
          <>
            <p className="mt-1 text-sm text-muted-foreground">
              OpenVault is still setting up. Start it once, then check again.
            </p>
            {shownNote}
            {recheckButton}
          </>
        ) : null}

        {status === "unavailable" ? (
          <>
            <p className="mt-1 text-sm text-danger">Could not check sign-in. Make sure OpenVault is running.</p>
            {shownNote}
            {recheckButton}
          </>
        ) : null}

        {status === "other-local" ? (
          <>
            <p className="mt-1 text-sm text-muted-foreground">Sign-in only works at 127.0.0.1.</p>
            <Button asChild size="sm" className="mt-3">
              <a href={hereUrl}>
                <ExternalLink aria-hidden="true" />
                Open on 127.0.0.1
              </a>
            </Button>
          </>
        ) : null}

        {status === "remote" ? (
          <p className="mt-1 text-sm text-muted-foreground">
            Sign in on the computer that runs OpenVault, at{" "}
            <code className="break-all font-mono text-foreground">{LOCAL_CONSOLE_URL}</code>.
          </p>
        ) : null}
      </div>
    </section>
  );
}

export default function SettingsPage() {
  // Read the desktop bridge after mount, so the server and client render the same first frame.
  const [isDesktop, setIsDesktop] = useState(false);
  const [watchClipboard, setWatchClipboard] = useState(false);
  const [ready, setReady] = useState(false);
  const [toggling, setToggling] = useState(false);
  const [toggleErr, setToggleErr] = useState("");

  const [running, setRunning] = useState<"checking" | "yes" | "no">("checking");
  const [address, setAddress] = useState<string | null>(null);
  const [addressErr, setAddressErr] = useState("");
  // False when a retry cannot help: the address is only shown on this computer.
  const [addressRetry, setAddressRetry] = useState(true);
  const [copied, setCopied] = useState<"" | "ok" | "fail">("");
  const [origin, setOrigin] = useState("");
  const [round, setRound] = useState(0);
  const [retrying, setRetrying] = useState(false);

  const session = useConsoleSession();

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
      setRetrying(false);
      setRunning(health.status === "fulfilled" ? "yes" : "no");
      if (bind.status === "fulfilled") {
        setAddress(gatewayAddress(bind.value ?? {}));
        setAddressErr("");
        setAddressRetry(true);
      } else {
        setAddress(null);
        const err = bind.reason;
        const elsewhere = isApiError(err) && (err.status === 401 || err.status === 403);
        setAddressRetry(!elsewhere);
        setAddressErr(
          elsewhere
            ? "Open this page on the computer running OpenVault to see the address."
            : "Could not load the address. Start OpenVault, then check again.",
        );
      }
    });
    return () => ctrl.abort();
  }, [round]);

  async function onToggle(next: boolean) {
    if (toggling) return;
    const previous = watchClipboard;
    setToggleErr("");
    setToggling(true);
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
    } finally {
      setToggling(false);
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

  function checkAgain() {
    setRetrying(true);
    setRunning("checking");
    setRound((n) => n + 1);
  }

  const problem = retrying
    ? ""
    : running === "no"
      ? "OpenVault is not answering. Start it, then check again."
      : !address && addressErr
        ? addressErr
        : "";
  const canRetry = running === "no" || (!address && Boolean(addressErr) && addressRetry);
  const runBadge: { tone: StatusTone; label: string } =
    running === "checking"
      ? { tone: "neutral", label: "Checking..." }
      : running === "yes"
        ? { tone: "success", label: "Running" }
        : { tone: "danger", label: "Not running" };

  return (
    <PageContainer>
      <PageHeader title="Settings" description="Sign-in, clipboard and app address for this computer." />

      <div data-glass className="divide-y divide-border rounded-2xl border border-border bg-card px-5">
        <BrowserSection session={session} />

        <section aria-labelledby="clip-title" className="py-5">
          <div className="flex items-start justify-between gap-4">
            <div className="min-w-0">
              <h2 id="clip-title" className="text-sm font-semibold text-foreground">
                Watch clipboard for keys
              </h2>
              <p className="mt-1 text-sm text-muted-foreground">
                {isDesktop ? (
                  "Notices when you copy an API key. Off until you turn it on."
                ) : (
                  <>
                    Desktop app only. In a browser, paste keys on the{" "}
                    <Link href="/keys" className="font-medium text-foreground underline-offset-4 hover:underline">
                      Keys
                    </Link>{" "}
                    page.
                  </>
                )}
              </p>
              <div aria-live="polite">
                {toggleErr ? <p className="mt-2 text-sm text-danger">{toggleErr}</p> : null}
              </div>
            </div>
            <Switch
              checked={watchClipboard}
              onChange={(next) => void onToggle(next)}
              disabled={!ready || !isDesktop || toggling}
              ariaLabel="Watch clipboard for keys"
            />
          </div>
        </section>

        <section aria-labelledby="connect-title" className="py-5">
          <SectionHead id="connect-title" title="Connect apps" tone={runBadge.tone} label={runBadge.label} />
          <p className="mt-1 text-sm text-muted-foreground">
            Point your apps at this address. They never see your keys.
          </p>

          {address ? (
            <div className="mt-3 flex flex-col gap-2 sm:flex-row sm:items-center">
              <code className="min-w-0 flex-1 break-all rounded-lg border border-border bg-background/60 px-3 py-2 font-mono text-sm text-foreground">
                {address}
              </code>
              <Button size="sm" onClick={() => void copyAddress()} className="shrink-0 self-start sm:self-auto">
                {copied === "ok" ? <Check aria-hidden="true" /> : <Copy aria-hidden="true" />}
                {copied === "ok" ? "Copied" : "Copy"}
              </Button>
            </div>
          ) : !problem ? (
            <p className="mt-3 text-sm text-muted-foreground">Loading the address...</p>
          ) : null}

          <div aria-live="polite">
            {copied === "fail" ? (
              <p className="mt-2 text-sm text-danger">Could not copy. Select the address and copy it.</p>
            ) : null}
            {problem ? <p className="mt-3 text-sm text-danger">{problem}</p> : null}
          </div>

          {canRetry || retrying ? (
            <Button size="sm" variant="outline" className="mt-3" onClick={checkAgain} disabled={retrying}>
              <RefreshCw aria-hidden="true" className={retrying ? "animate-spin" : undefined} />
              {retrying ? "Checking..." : "Check again"}
            </Button>
          ) : null}

          <TechnicalDetails className="mt-4">
            <ul className="space-y-1.5">
              <li>
                Apps send OpenAI-style requests to the <code className="font-mono text-foreground">/v1</code> path.
              </li>
              <li>Started OpenVault on another port? Use that port instead.</li>
              {origin ? (
                <li>
                  This console is <code className="break-all font-mono text-foreground">{origin}</code>. Apps do
                  not connect here.
                </li>
              ) : null}
            </ul>
          </TechnicalDetails>
        </section>
      </div>
    </PageContainer>
  );
}
