"use client";

import { useCallback, useMemo, useRef } from "react";
import type { RefObject } from "react";
import type { Terminal } from "@xterm/xterm";
import { consoleSessionHeaders } from "@/lib/api/consoleSession";
import { flushFrames, parseFrames, type RawSSEFrame } from "./frames";
import type { SSEMessage, SSEMessageProcessor } from "./types";

/**
 * Core SSE stream hook — generic transport, no business logic.
 *
 * Uses `fetch` + a stream reader rather than `EventSource` on purpose:
 * `EventSource` cannot POST, cannot set headers, and cannot be aborted
 * deterministically. Deploy streams need all three.
 *
 * Frame parsing is delegated to `./frames` (CRLF normalisation, `id:` lines,
 * heartbeats, and the trailing-frame flush at close), so this hook and
 * `client.ts` cannot drift apart.
 */

/**
 * Why a stream stopped.
 * - `closed`  — the server ended the stream.
 * - `aborted` — the caller disconnected, or a newer `connect` replaced it.
 * - `idle`    — no bytes arrived within `idleTimeoutMs`.
 */
export type SSEDisconnectReason = "closed" | "aborted" | "idle";

/** The server answered the stream request with a non-2xx status. */
export class SSEConnectError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = "SSEConnectError";
    this.status = status;
  }
}

export interface SSEStreamOptions<T extends SSEMessage = SSEMessage> {
  terminalRef?: RefObject<Terminal | null>;
  autoWriteToTerminal?: boolean;

  messageProcessor?: SSEMessageProcessor<T>;

  onConnect?: () => void;
  onDisconnect?: (reason: SSEDisconnectReason) => void;
  onError?: (error: Error) => void;

  /** Fires for every frame, before the processor runs. */
  onRawMessage?: (message: T, rawText?: string, rawBytes?: Uint8Array) => void;
}

export interface SSEConnectOptions {
  method?: string;
  headers?: Record<string, string>;
  body?: unknown;
  /** Abort the stream if no bytes arrive for this long. */
  idleTimeoutMs?: number;
}

const decodeBase64 = (data: string): { bytes: Uint8Array; text: string } | null => {
  try {
    // Logs travel base64-encoded because they are raw terminal bytes — ANSI
    // escapes and partial UTF-8 sequences included — and JSON cannot carry
    // those intact.
    const binaryData = atob(data);
    const bytes = new Uint8Array(binaryData.length);
    for (let i = 0; i < binaryData.length; i++) {
      bytes[i] = binaryData.charCodeAt(i);
    }
    return { bytes, text: new TextDecoder().decode(bytes) };
  } catch (err) {
    console.error("Error processing log data:", err);
    return null;
  }
};

export const useSSEStream = <T extends SSEMessage = SSEMessage>(
  options: SSEStreamOptions<T> = {},
) => {
  const {
    terminalRef,
    autoWriteToTerminal = true,
    messageProcessor,
    onConnect,
    onDisconnect,
    onError,
    onRawMessage,
  } = options;

  const abortControllerRef = useRef<AbortController | null>(null);
  const isConnectedRef = useRef(false);
  /** Holds the tail of a frame that was split across two network chunks. */
  const sseBufferRef = useRef("");

  const writeToTerminal = useCallback(
    (bytes: Uint8Array) => {
      if (terminalRef?.current && autoWriteToTerminal) {
        terminalRef.current.write(bytes);
      }
    },
    [terminalRef, autoWriteToTerminal],
  );

  const defaultParseMessage = useCallback(
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (jsonData: any): T => ({ type: jsonData?.type || "unknown", ...jsonData }) as T,
    [],
  );

  /** Hand parsed frames to the processor, in order. */
  const dispatchFrames = useCallback(
    (frames: RawSSEFrame[]) => {
      const parser = messageProcessor?.parseMessage || defaultParseMessage;
      for (const frame of frames) {
        const message = parser(frame.data);

        let rawText: string | undefined;
        let rawBytes: Uint8Array | undefined;
        const payload = message.data;
        if (typeof payload === "string" && payload.length > 0) {
          const processed = decodeBase64(payload);
          if (processed) {
            rawText = processed.text;
            rawBytes = processed.bytes;
          }
        }

        onRawMessage?.(message, rawText, rawBytes);

        if (messageProcessor?.handleMessage) {
          const shouldContinue = messageProcessor.handleMessage(message, {
            rawText,
            rawBytes,
            writeToTerminal,
          });
          if (shouldContinue === false) break;
        }
      }
    },
    [messageProcessor, defaultParseMessage, onRawMessage, writeToTerminal],
  );

  /**
   * Process a chunk of SSE text. Frames that straddle chunks are held in the
   * buffer until the rest arrives.
   */
  const processSSEChunk = useCallback(
    (chunk: string) => {
      try {
        const { frames, remainder } = parseFrames(sseBufferRef.current + chunk);
        sseBufferRef.current = remainder;
        dispatchFrames(frames);
      } catch (err) {
        console.error("Error processing SSE chunk:", err);
        onError?.(err as Error);
      }
    },
    [dispatchFrames, onError],
  );

  /** Deliver whatever is left in the buffer when the stream closes. */
  const flushSSEBuffer = useCallback(
    (tail = "") => {
      const rest = sseBufferRef.current + tail;
      sseBufferRef.current = "";
      if (!rest.trim()) return;
      try {
        const { frames, remainder } = parseFrames(rest);
        dispatchFrames([...frames, ...flushFrames(remainder)]);
      } catch (err) {
        console.error("Error flushing SSE buffer:", err);
        onError?.(err as Error);
      }
    },
    [dispatchFrames, onError],
  );

  const connect = useCallback(
    async (url: string, connectOptions: SSEConnectOptions = {}) => {
      abortControllerRef.current?.abort();
      sseBufferRef.current = "";

      const controller = new AbortController();
      abortControllerRef.current = controller;

      let idleFired = false;
      let idleTimer: ReturnType<typeof setTimeout> | null = null;
      const clearIdleTimer = () => {
        if (idleTimer) {
          clearTimeout(idleTimer);
          idleTimer = null;
        }
      };
      const resetIdleTimer = () => {
        if (!connectOptions.idleTimeoutMs) return;
        clearIdleTimer();
        idleTimer = setTimeout(() => {
          idleFired = true;
          controller.abort();
        }, connectOptions.idleTimeoutMs);
      };
      const releaseController = () => {
        if (abortControllerRef.current === controller) {
          abortControllerRef.current = null;
        }
      };

      try {
        const response = await fetch(url, {
          method: connectOptions.method || "GET",
          headers: {
            "Content-Type": "application/json",
            Accept: "text/event-stream",
            // A backend stream GET needs the console session (READY-02).
            ...consoleSessionHeaders(url),
            ...connectOptions.headers,
          },
          body: connectOptions.body ? JSON.stringify(connectOptions.body) : undefined,
          signal: controller.signal,
        });

        if (!response.ok) {
          let message = response.statusText || `error ${response.status}`;
          try {
            const json = await response.json();
            const detail = json?.error?.message ?? json?.error ?? json?.detail;
            if (typeof detail === "string" && detail) message = detail;
          } catch {
            /* body was not JSON — keep the status text */
          }
          throw new SSEConnectError(response.status, `Could not open the log: ${message}`);
        }

        const reader = response.body?.getReader();
        if (!reader) throw new Error("Could not open the log: the browser returned no stream.");

        isConnectedRef.current = true;
        onConnect?.();
        resetIdleTimer();

        const decoder = new TextDecoder();

        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;

          resetIdleTimer();
          processSSEChunk(decoder.decode(value, { stream: true }));
        }

        // Flush the decoder and any frame the producer did not blank-line
        // terminate, so a missing final newline cannot swallow the verdict.
        flushSSEBuffer(decoder.decode());

        clearIdleTimer();
        releaseController();
        isConnectedRef.current = false;
        onDisconnect?.("closed");
      } catch (err) {
        clearIdleTimer();
        releaseController();
        isConnectedRef.current = false;

        if ((err as Error).name === "AbortError") {
          onDisconnect?.(idleFired ? "idle" : "aborted");
        } else {
          console.error("SSE connection error:", err);
          onError?.(err as Error);
        }
      }
    },
    [processSSEChunk, flushSSEBuffer, onConnect, onDisconnect, onError],
  );

  const disconnect = useCallback(() => {
    abortControllerRef.current?.abort();
    abortControllerRef.current = null;
    isConnectedRef.current = false;
    sseBufferRef.current = "";
  }, []);

  const isConnected = useCallback(() => isConnectedRef.current, []);

  return useMemo(
    () => ({ connect, disconnect, isConnected, processSSEChunk }),
    [connect, disconnect, isConnected, processSSEChunk],
  );
};
