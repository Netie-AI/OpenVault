"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Terminal } from "@xterm/xterm";
import TerminalSurface from "./TerminalSurface";
import { useTheme } from "@/components/theme-provider";
import {
  SSEConnectError,
  useSSEStream,
  type SSEDisconnectReason,
} from "@/lib/sse/useSSEStream";
import { createBuildMessageProcessor, type BuildMessage } from "@/lib/sse/messages";
import { BUILD_PHASES, type StepStatus } from "@/lib/sse/steps";
import { StatusBadge, type StatusTone } from "@/components/ui/StatusBadge";
import { TechnicalDetails } from "@/components/shared/TechnicalDetails";
import { Button } from "@/components/ui/button";

/** `offline`: the log could not be reached; the deploy itself may be fine. */
type PaneStatus = "idle" | "connecting" | "streaming" | "succeeded" | "failed" | "cancelled" | "offline";

interface BuildLogPaneProps {
  /** SSE endpoint. Omit to render an idle terminal (nothing connects). */
  streamUrl?: string;
  /** Connect as soon as `streamUrl` is present. */
  autoStart?: boolean;
  onSuccess?: (message?: BuildMessage) => void;
  onFailure?: (message?: string, errorCode?: string) => void;
  className?: string;
  /** CSS height for the terminal box. Capped at 60% of a short (phone) screen. */
  height?: string;
}

const STATUS_LABEL: Record<PaneStatus, string> = {
  idle: "Waiting",
  connecting: "Connecting...",
  streaming: "Running",
  succeeded: "Done",
  failed: "Failed",
  cancelled: "Stopped",
  offline: "Not connected",
};

const STATUS_TONE: Record<PaneStatus, StatusTone> = {
  idle: "neutral",
  connecting: "info",
  streaming: "info",
  succeeded: "success",
  failed: "danger",
  cancelled: "warning",
  offline: "warning",
};

type StepStates = Partial<Record<string, StepStatus>>;

/**
 * A step can be reported more than once (two backend phases can map onto one
 * rail step). A failure is never overwritten, and a finished step does not go
 * back to running.
 */
function mergeStep(prev: StepStatus | undefined, next: StepStatus): StepStatus {
  if (prev === "failed") return "failed";
  if (prev === "completed" && next === "running") return "completed";
  return next;
}

const NOT_FOUND_TEXT = "We can't find this deploy's log. Check the link.";
const UNREACHABLE_TEXT = "Could not load the log. Check OpenVault is running, then press Retry.";
const NO_VERDICT_TEXT = "The log ended without a result. Check the steps above.";
const IDLE_TEXT = "The log stopped updating. Press Retry.";

/**
 * Live build/deploy log pane: xterm + the SSE build-message contract + the
 * step rail, wired together.
 *
 * Progress is driven only by `progress` frames from the server — never by a
 * timer — so the bar cannot claim work that did not happen. It only moves
 * forward.
 */
export default function BuildLogPane({
  streamUrl,
  autoStart = true,
  onSuccess,
  onFailure,
  className = "",
  height = "420px",
}: BuildLogPaneProps) {
  const { resolvedTheme } = useTheme();
  const terminalRef = useRef<Terminal | null>(null);

  const [status, setStatus] = useState<PaneStatus>("idle");
  const [progress, setProgress] = useState(0);
  const [steps, setSteps] = useState<StepStates>({});
  const [error, setError] = useState<string | null>(null);
  const [errorDetail, setErrorDetail] = useState<string | null>(null);
  const [hasOutput, setHasOutput] = useState(false);
  /** Bumped by Retry: the effect below resets the pane and reopens the stream. */
  const [attempt, setAttempt] = useState(0);

  /**
   * Frames are deduped on the server-assigned monotonic `eventId`, which is
   * what makes a reconnect safe: the replayed head of the ring buffer is
   * dropped instead of being painted twice.
   */
  const lastEventIdRef = useRef<number | undefined>(undefined);

  /**
   * Set once the stream has given its verdict. Later frames (the backend sends
   * `end` after `complete`) must not replace the useful message.
   */
  const verdictRef = useRef(false);

  /**
   * xterm is created after an async import, and a saved deploy replays in a
   * few hundred milliseconds. Bytes that arrive before the terminal exists
   * wait here and are written in `handleReady`.
   */
  const pendingRef = useRef<Uint8Array[]>([]);

  // Callbacks are read through a ref so the processor (and therefore the SSE
  // connect function) keeps a stable identity across renders. Rebuilding it
  // every render would tear down and reopen the stream on every state update.
  const callbacksRef = useRef({ onSuccess, onFailure });
  callbacksRef.current = { onSuccess, onFailure };

  const write = useCallback((bytes: Uint8Array) => {
    setHasOutput(true);
    const terminal = terminalRef.current;
    if (terminal) {
      terminal.write(bytes);
    } else {
      pendingRef.current.push(bytes);
    }
  }, []);

  const handleReady = useCallback((terminal: Terminal) => {
    const queued = pendingRef.current;
    pendingRef.current = [];
    for (const chunk of queued) terminal.write(chunk);
  }, []);

  const fail = useCallback(
    (message: string, detail?: string, kind: "failed" | "offline" = "failed") => {
      verdictRef.current = true;
      setStatus(kind);
      setError(message);
      setErrorDetail(detail && detail !== message ? detail : null);
    },
    [],
  );

  const messageProcessor = useMemo(
    () =>
      createBuildMessageProcessor({
        onLog: (message, _rawText, rawBytes) => {
          if (message.eventId !== undefined) {
            if (
              lastEventIdRef.current !== undefined &&
              message.eventId <= lastEventIdRef.current
            ) {
              return;
            }
            lastEventIdRef.current = message.eventId;
          }
          if (rawBytes) write(rawBytes);
        },
        onProgress: (stepIndex, pct, stepStatus, stepId) => {
          if (verdictRef.current) return;
          setProgress((p) => Math.max(p, pct));
          const id = stepId ?? BUILD_PHASES[stepIndex]?.id;
          if (!id) return;
          setSteps((prev) => {
            const next: StepStates = { ...prev };
            if (stepStatus) {
              next[id] = mergeStep(prev[id], stepStatus);
              return next;
            }
            // A producer that sends only an index: everything before it is
            // done, this one is running.
            BUILD_PHASES.forEach((phase, i) => {
              if (i < stepIndex && (!prev[phase.id] || prev[phase.id] === "running")) {
                next[phase.id] = "completed";
              }
            });
            next[id] = mergeStep(prev[id], "running");
            return next;
          });
        },
        onSuccess: (message) => {
          if (verdictRef.current) return;
          verdictRef.current = true;
          setStatus("succeeded");
          setProgress(100);
          setSteps((prev) => {
            const next: StepStates = { ...prev };
            for (const [id, s] of Object.entries(prev)) {
              if (s === "running") next[id] = "completed";
            }
            return next;
          });
          callbacksRef.current.onSuccess?.(message);
        },
        onFailure: (message, errorCode) => {
          if (verdictRef.current) return;
          if (errorCode === "not_found") {
            fail(NOT_FOUND_TEXT);
          } else if (!message || /finished with issues/i.test(message)) {
            // The engine's summary line; say it in words and point at the steps.
            fail("The deploy had problems. Check the steps above.");
          } else {
            fail(message);
          }
          callbacksRef.current.onFailure?.(message, errorCode);
        },
        onCanceled: (message) => {
          if (verdictRef.current) return;
          verdictRef.current = true;
          setStatus("cancelled");
          setError(message || "Deploy stopped.");
        },
        onContainerExit: (exitCode, message) => {
          if (verdictRef.current) return;
          fail(message || "The deploy stopped with an error.", `Exit code ${exitCode}`);
        },
      }),
    [write, fail],
  );

  // Every option below has to be referentially stable, or `connect` changes on
  // each render, the effect re-runs, and the pane reconnects in a loop.
  const handleConnect = useCallback(() => {
    if (!verdictRef.current) setStatus("streaming");
  }, []);
  const handleError = useCallback(
    (err: Error) => {
      if (verdictRef.current) return;
      if (err instanceof SSEConnectError && err.status === 404) {
        fail(NOT_FOUND_TEXT);
      } else {
        fail(UNREACHABLE_TEXT, err.message, "offline");
      }
    },
    [fail],
  );
  const handleDisconnect = useCallback(
    (reason: SSEDisconnectReason) => {
      // `aborted` is us leaving the page or reconnecting; not a result.
      if (verdictRef.current || reason === "aborted") return;
      if (reason === "idle") fail(IDLE_TEXT, undefined, "offline");
      else fail(NO_VERDICT_TEXT);
    },
    [fail],
  );

  const { connect, disconnect } = useSSEStream<BuildMessage>({
    terminalRef,
    // The processor writes log bytes itself (after the eventId check), so the
    // transport must not also auto-write or every line would double.
    autoWriteToTerminal: false,
    messageProcessor,
    onConnect: handleConnect,
    onDisconnect: handleDisconnect,
    onError: handleError,
  });

  useEffect(() => {
    if (!streamUrl || !autoStart) return;

    setStatus("connecting");
    setError(null);
    setErrorDetail(null);
    setProgress(0);
    setSteps({});
    setHasOutput(false);
    verdictRef.current = false;
    lastEventIdRef.current = undefined;
    pendingRef.current = [];
    terminalRef.current?.reset();
    void connect(streamUrl);

    return () => disconnect();
  }, [streamUrl, autoStart, connect, disconnect, attempt]);

  const live = status === "connecting" || status === "streaming";
  const finished = status === "succeeded" || status === "failed" || status === "cancelled";
  const ended = finished || status === "offline";
  const warn = status === "cancelled" || status === "offline";

  return (
    <div className={`flex min-w-0 flex-col gap-3 ${className}`}>
      {/* Step rail */}
      <ol className="grid grid-cols-5 gap-2" aria-label="Deploy steps">
        {BUILD_PHASES.map((phase) => {
          const s = steps[phase.id];
          const unfinished = s === "running" && ended;
          const bar =
            s === "completed"
              ? "bg-success-solid"
              : s === "failed"
                ? "bg-danger-solid"
                : s === "running" && live
                  ? "bg-info-solid/60 animate-pulse"
                  : unfinished
                    ? "bg-warning-solid/60"
                    : "bg-muted";
          const word =
            s === "completed"
              ? "Done"
              : s === "failed"
                ? "Failed"
                : s === "skipped"
                  ? "Skipped"
                  : s === "running"
                    ? unfinished
                      ? "Not finished"
                      : "Running"
                    : "";
          return (
            <li key={phase.id} className="min-w-0">
              <div className={`h-1 rounded-full transition-colors ${bar}`} />
              <p
                className={`mt-1.5 truncate text-[11px] font-medium ${
                  s === "failed"
                    ? "text-danger"
                    : s && s !== "skipped"
                      ? "text-foreground"
                      : "text-muted-foreground"
                }`}
              >
                {phase.label}
              </p>
              {word ? (
                <p className="truncate text-[10px] text-muted-foreground">{word}</p>
              ) : null}
            </li>
          );
        })}
      </ol>

      <div className="flex items-center justify-between gap-2 text-xs">
        <span aria-live="polite">
          <StatusBadge tone={STATUS_TONE[status]} className={live ? "animate-pulse" : undefined}>
            {STATUS_LABEL[status]}
          </StatusBadge>
        </span>
        <span className="text-muted-foreground tabular-nums">
          <span aria-hidden>{progress}%</span>
          <span className="sr-only">{progress} percent done</span>
        </span>
      </div>

      {error ? (
        <div
          role="alert"
          className={`rounded-xl border px-3 py-2 ${
            warn ? "border-warning-border bg-warning-bg" : "border-danger-border bg-danger-bg"
          }`}
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className={`min-w-0 break-words text-xs ${warn ? "text-warning" : "text-danger"}`}>{error}</p>
            {status === "offline" && streamUrl ? (
              <Button size="sm" variant="outline" onClick={() => setAttempt((n) => n + 1)}>
                Retry
              </Button>
            ) : null}
          </div>
          {errorDetail ? <TechnicalDetails className="mt-1.5" value={errorDetail} /> : null}
        </div>
      ) : null}

      {finished && !hasOutput ? (
        <p className="text-xs text-muted-foreground">No log lines for this deploy.</p>
      ) : null}

      {/*
        The terminal fits its columns to this box, so long lines wrap inside it
        and the page never scrolls sideways. Scrolling stays inside the box.
      */}
      <div
        className="w-full min-w-0 max-w-full overflow-hidden overscroll-contain rounded-2xl border border-border bg-background"
        style={{ height: `min(${height}, 60svh)` }}
      >
        <TerminalSurface
          terminalRef={terminalRef}
          onReady={handleReady}
          theme={resolvedTheme === "light" ? "light" : "dark"}
        />
      </div>
    </div>
  );
}
