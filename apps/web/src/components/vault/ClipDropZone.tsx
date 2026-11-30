"use client";

/**
 * ClipDrop — paste/drop front door for the vault.
 *
 * Detect is automatic; store is one deliberate tap (CLIPDROP_CONTRACT).
 * Motion exists to show causality: pulse = we saw it; chip = identity known.
 *
 * Two shapes: `hero` is the empty-vault catch zone, the default is a slim
 * one-line strip under the key table. Mount exactly one per page: the paste
 * and focus listeners are global.
 */

import { useCallback, useEffect, useRef, useState, type DragEvent, type ReactNode } from "react";
import { ClipboardPaste } from "lucide-react";
import { cn } from "@/lib/utils";
import { inferProvider, looksLikeApiSecret } from "@/lib/vault/inferProvider";

const DEFAULT_HINT = "Paste or drop an API key";

interface Props {
  onSecret: (secret: string) => void;
  hero?: boolean;
  ignoreSecret?: string | null;
  /** Catalog ids so the chip can name the provider. */
  knownProviderIds?: ReadonlySet<string>;
  providerNames?: ReadonlyMap<string, string>;
  /** Buttons under the hero copy (for example "Type a key instead"). */
  action?: ReactNode;
  /** Extra line under the hero copy (for example a register-return hint). */
  footnote?: ReactNode;
  className?: string;
}

export function ClipDropZone({
  onSecret,
  hero = false,
  ignoreSecret = null,
  knownProviderIds,
  providerNames,
  action,
  footnote,
  className,
}: Props) {
  const [hint, setHint] = useState(DEFAULT_HINT);
  const [chip, setChip] = useState<string | null>(null);
  const [dragOver, setDragOver] = useState(false);
  const [pulsing, setPulsing] = useState(false);
  const lastOffered = useRef<string | null>(null);
  const pulseTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const pulseOnce = useCallback(() => {
    setPulsing(true);
    if (pulseTimer.current) clearTimeout(pulseTimer.current);
    pulseTimer.current = setTimeout(() => setPulsing(false), 180);
  }, []);

  const offer = useCallback(
    (raw: string) => {
      const secret = raw.trim();
      if (!looksLikeApiSecret(secret)) return false;
      if (secret === ignoreSecret || secret === lastOffered.current) return false;
      lastOffered.current = secret;

      const guess = inferProvider(secret, knownProviderIds);
      const name =
        (guess.providerId && providerNames?.get(guess.providerId)) ||
        (guess.providerId
          ? guess.providerId.charAt(0).toUpperCase() + guess.providerId.slice(1)
          : null);
      // Name the provider, not the action (CLIPDROP_CONTRACT §4).
      setChip(name ? `${name} key detected` : "API key detected");
      setHint(name ? `${name} key detected` : "API key detected");
      pulseOnce();
      onSecret(secret);
      return true;
    },
    [ignoreSecret, knownProviderIds, onSecret, providerNames, pulseOnce],
  );

  useEffect(() => {
    function onPaste(e: ClipboardEvent) {
      const target = e.target as HTMLElement | null;
      if (target?.closest("input, textarea, [contenteditable=true]")) return;
      const text = e.clipboardData?.getData("text") ?? "";
      if (offer(text)) e.preventDefault();
    }
    window.addEventListener("paste", onPaste);
    return () => window.removeEventListener("paste", onPaste);
  }, [offer]);

  // Focused-tab clipboard read only — background poll is Electron + Settings.
  useEffect(() => {
    async function checkClipboard() {
      try {
        if (!navigator.clipboard?.readText) return;
        if (document.visibilityState !== "visible") return;
        const text = await navigator.clipboard.readText();
        offer(text);
      } catch {
        /* NotAllowedError — ignore */
      }
    }
    function onFocus() {
      void checkClipboard();
    }
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onFocus);
    return () => {
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onFocus);
    };
  }, [offer]);

  useEffect(() => {
    const unsub = window.openvault?.onClipboardSecret?.((secret) => {
      offer(secret);
    });
    return () => {
      unsub?.();
    };
  }, [offer]);

  useEffect(
    () => () => {
      if (pulseTimer.current) clearTimeout(pulseTimer.current);
    },
    [],
  );

  function onDrop(e: DragEvent<HTMLDivElement>) {
    e.preventDefault();
    setDragOver(false);
    const text =
      e.dataTransfer.getData("text/plain") || e.dataTransfer.getData("text") || "";
    if (offer(text)) return;
    setHint("That doesn't look like an API key");
    setChip(null);
  }

  const dropHandlers = {
    onDragOver: (e: DragEvent<HTMLDivElement>) => {
      e.preventDefault();
      setDragOver(true);
    },
    onDragLeave: () => setDragOver(false),
    onDrop,
  };

  const chipEl = chip ? (
    <span
      key={chip}
      className="ov-chip-in inline-flex items-center rounded-full bg-primary/10 px-2.5 py-0.5 text-xs font-medium text-primary"
    >
      {chip}
    </span>
  ) : null;

  if (hero) {
    return (
      <div
        role="region"
        aria-label="Paste or drop API key"
        {...dropHandlers}
        data-glass
        data-pulse={pulsing ? "1" : undefined}
        className={cn(
          "ov-clipdrop flex flex-col items-center rounded-xl border-2 border-dashed px-6 py-12 text-center",
          dragOver ? "border-primary bg-primary/5" : "border-border bg-card",
          className,
        )}
      >
        <span className="mb-4 flex size-11 items-center justify-center rounded-full bg-primary/10 text-primary">
          <ClipboardPaste className="size-5" />
        </span>
        <p className="text-base font-semibold tracking-tight text-foreground">
          Copy a key. We catch it.
        </p>
        <div className="mt-2 min-h-5">
          {chipEl ?? <p className="max-w-md text-sm text-muted-foreground">{hint}</p>}
        </div>
        {!chip ? (
          <p className="mt-1 text-xs text-muted-foreground">
            Paste here or drop a key — we ask once before storing.
          </p>
        ) : null}
        {action ? (
          <div className="mt-5 flex flex-wrap items-center justify-center gap-2">{action}</div>
        ) : null}
        {footnote ? <div className="mt-3 text-xs text-muted-foreground">{footnote}</div> : null}
      </div>
    );
  }

  return (
    <div
      role="region"
      aria-label="Paste or drop API key"
      {...dropHandlers}
      data-pulse={pulsing ? "1" : undefined}
      className={cn(
        "ov-clipdrop flex min-w-0 items-center gap-3 rounded-lg border border-dashed px-3 py-2",
        dragOver ? "border-primary bg-primary/5" : "border-border",
        className,
      )}
    >
      <ClipboardPaste className="size-4 shrink-0 text-muted-foreground" />
      <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-1">
        <span className="text-xs font-medium text-foreground">ClipDrop</span>
        {chipEl ?? (
          <span className="truncate text-xs text-muted-foreground">
            {hint === DEFAULT_HINT
              ? "Paste or drop an API key anywhere on this page. We ask before storing."
              : hint}
          </span>
        )}
      </div>
    </div>
  );
}
