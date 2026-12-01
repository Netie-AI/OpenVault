"use client";

/**
 * Paste or drop a key to start adding it.
 *
 * Detect is automatic; saving is one deliberate tap in the add dialog
 * (CLIPDROP_CONTRACT). The clipboard is only read from an explicit button
 * press: reading it on window focus made the browser ask for clipboard
 * permission and could pop the add dialog open uninvited.
 */

import { useCallback, useEffect, useRef, useState } from "react";
import { ClipboardPaste } from "lucide-react";
import { Button } from "@/components/ui/button";
import { providerDisplayName } from "@/lib/api/keys";
import { inferProvider, looksLikeApiSecret } from "@/lib/vault/inferProvider";

interface Props {
  onSecret: (secret: string) => void;
  hero?: boolean;
  ignoreSecret?: string | null;
  /** Catalog ids so the chip can name the provider. */
  knownProviderIds?: ReadonlySet<string>;
  providerNames?: ReadonlyMap<string, string>;
  /** Vault locked: ignore pastes and say why. */
  disabled?: boolean;
  /** What to say while disabled. Defaults to the unlock hint. */
  disabledHint?: string;
}

export function ClipDropZone({
  onSecret,
  hero = false,
  ignoreSecret = null,
  knownProviderIds,
  providerNames,
  disabled = false,
  disabledHint = "Unlock the vault to add keys.",
}: Props) {
  const [hint, setHint] = useState<string | null>(null);
  const [chip, setChip] = useState<string | null>(null);
  const [dragOver, setDragOver] = useState(false);
  const [pulsing, setPulsing] = useState(false);
  const [shortcut, setShortcut] = useState("Ctrl+V");
  // Touch screens have no paste shortcut, so fallbacks point at Add key instead.
  const [touch, setTouch] = useState(false);
  const lastOffered = useRef<string | null>(null);
  const pulseTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    if (typeof navigator !== "undefined" && /Mac|iPhone|iPad/i.test(navigator.userAgent)) {
      setShortcut("Cmd+V");
    }
    if (typeof window !== "undefined" && window.matchMedia) {
      setTouch(window.matchMedia("(pointer: coarse)").matches);
    }
  }, []);

  const fallback = touch ? "Use Add key and paste it there." : `Press ${shortcut} instead.`;

  const pulseOnce = useCallback(() => {
    setPulsing(true);
    if (pulseTimer.current) clearTimeout(pulseTimer.current);
    pulseTimer.current = setTimeout(() => setPulsing(false), 180);
  }, []);

  const offer = useCallback(
    (raw: string, explicit = false) => {
      if (disabled) return false;
      const secret = raw.trim();
      if (!looksLikeApiSecret(secret)) return false;
      // A deliberate button press may re-offer the same key; a stray paste may not.
      if (!explicit && (secret === ignoreSecret || secret === lastOffered.current)) return false;
      lastOffered.current = secret;

      const guess = inferProvider(secret, knownProviderIds);
      const name = guess.providerId ? providerDisplayName(guess.providerId, providerNames) : null;
      // Name the provider, not the action (CLIPDROP_CONTRACT section 4).
      setChip(name ? `${name} key found` : "API key found");
      setHint(null);
      pulseOnce();
      onSecret(secret);
      return true;
    },
    [disabled, ignoreSecret, knownProviderIds, onSecret, providerNames, pulseOnce],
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

  async function pasteFromClipboard() {
    if (disabled) return;
    try {
      if (!navigator.clipboard?.readText) {
        setHint(`This browser cannot read the clipboard. ${fallback}`);
        return;
      }
      const text = await navigator.clipboard.readText();
      if (!offer(text, true)) {
        setChip(null);
        setHint(
          text.trim()
            ? "That is not an API key. Copy the key and try again."
            : "Your clipboard is empty. Copy the key first.",
        );
      }
    } catch {
      setChip(null);
      setHint(`The browser blocked the clipboard. ${fallback}`);
    }
  }

  function onDrop(e: React.DragEvent) {
    e.preventDefault();
    setDragOver(false);
    if (disabled) return;
    const text =
      e.dataTransfer.getData("text/plain") || e.dataTransfer.getData("text") || "";
    if (offer(text, true)) return;
    setHint("That is not an API key. Drop the key text itself.");
    setChip(null);
  }

  // The shortcut and drop wording is hidden on touch screens, which have neither.
  const lead = disabled ? (
    disabledHint
  ) : hero ? (
    <>
      Copy a key, then{" "}
      <span className="pointer-coarse:hidden">press {shortcut} or drop it here.</span>
      <span className="hidden pointer-coarse:inline">tap Paste key.</span>
    </>
  ) : (
    <>
      Copied a key?
      <span className="pointer-coarse:hidden"> Press {shortcut} or drop it here.</span>
    </>
  );

  const pasteButton = (
    <Button
      variant={hero ? "outline" : "ghost"}
      size="sm"
      onClick={() => void pasteFromClipboard()}
      disabled={disabled}
    >
      <ClipboardPaste aria-hidden />
      Paste key
    </Button>
  );

  return (
    <div
      role="region"
      aria-label="Paste or drop an API key"
      tabIndex={0}
      onDragOver={(e) => {
        e.preventDefault();
        if (!disabled) setDragOver(true);
      }}
      onDragLeave={() => setDragOver(false)}
      onDrop={onDrop}
      data-glass
      className={
        (hero
          ? "ov-clipdrop rounded-2xl border-2 border-dashed px-5 py-10 text-center sm:px-6 "
          : "ov-clipdrop flex flex-wrap items-center justify-between gap-x-3 gap-y-1 rounded-xl border border-dashed px-4 py-1.5 text-sm ") +
        (dragOver ? "border-foreground bg-accent/40 " : "border-border ") +
        "outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
      }
      data-pulse={pulsing ? "1" : undefined}
    >
      {hero ? (
        <>
          <p className="mx-auto max-w-md text-sm text-muted-foreground">{lead}</p>
          <div role="status" aria-live="polite">
            {chip ? (
              <p
                key={chip}
                className="ov-chip-in mx-auto mt-3 inline-block rounded-full border border-border px-2.5 py-0.5 text-xs text-foreground"
              >
                {chip}
              </p>
            ) : null}
            {hint ? <p className="mx-auto mt-3 max-w-md text-xs text-warning">{hint}</p> : null}
          </div>
          <div className="mt-4 flex justify-center">{pasteButton}</div>
        </>
      ) : (
        <>
          <div className="min-w-0 flex-1">
            <p className="text-sm text-muted-foreground">{lead}</p>
            <div role="status" aria-live="polite">
              {chip ? <p className="text-xs text-foreground">{chip}</p> : null}
              {hint ? <p className="text-xs text-warning">{hint}</p> : null}
            </div>
          </div>
          {pasteButton}
        </>
      )}
    </div>
  );
}
