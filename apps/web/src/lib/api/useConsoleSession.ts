"use client";

import { useCallback, useEffect, useState } from "react";

import {
  CONSOLE_SESSION_EVENT,
  CONSOLE_SESSION_KEY,
  consolePlace,
  fetchConsoleSession,
} from "./consoleSession";

/**
 * - `checking`: not known yet (also the server render);
 * - `signed-in` / `signed-out`: on http://127.0.0.1, answer from the console;
 * - `other-local`: localhost or [::1]; sign-in needs http://127.0.0.1;
 * - `remote`: another device or address; sign-in is refused;
 * - `unavailable`: the console did not answer.
 */
export type ConsoleSessionStatus =
  | "checking"
  | "signed-in"
  | "signed-out"
  | "other-local"
  | "remote"
  | "unavailable";

export interface ConsoleSessionView {
  status: ConsoleSessionStatus;
  /** False when OpenVault has not written its admin token file yet. */
  ready: boolean;
  refresh: () => void;
}

/** This browser's sign-in state. Follows sign-in and sign-out in this and other tabs. */
export function useConsoleSession(): ConsoleSessionView {
  const [status, setStatus] = useState<ConsoleSessionStatus>("checking");
  const [ready, setReady] = useState(true);
  const [round, setRound] = useState(0);
  const refresh = useCallback(() => setRound((n) => n + 1), []);

  useEffect(() => {
    const place = consolePlace();
    if (place !== "signin-host") {
      setStatus(place);
      return;
    }
    const ctrl = new AbortController();
    void fetchConsoleSession(ctrl.signal).then((state) => {
      if (ctrl.signal.aborted) return;
      if (!state) {
        setStatus("unavailable");
        return;
      }
      setReady(state.ready);
      setStatus(state.signedIn ? "signed-in" : "signed-out");
    });
    return () => ctrl.abort();
  }, [round]);

  useEffect(() => {
    const onChange = () => refresh();
    const onStorage = (e: StorageEvent) => {
      if (e.key === null || e.key === CONSOLE_SESSION_KEY) refresh();
    };
    window.addEventListener(CONSOLE_SESSION_EVENT, onChange);
    window.addEventListener("storage", onStorage);
    return () => {
      window.removeEventListener(CONSOLE_SESSION_EVENT, onChange);
      window.removeEventListener("storage", onStorage);
    };
  }, [refresh]);

  return { status, ready, refresh };
}
