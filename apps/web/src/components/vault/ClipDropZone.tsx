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
  disabledHint = "Unlock the vault above to add keys.",
}: Props) {
  const [hint, setHint] = useState<string | null>(null);
  const [chip, setChip] = useState<string | null>(null);
  const [dragOver, setDragOver] = useState(false);
  const [pulsing, setPulsing] = useState(false);
  const [shortcut, setShortcut] = useState("Ctrl+V");
  const lastOffered = useRef<string | null>(null);
  const pulseTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    if (typeof navigator !== "undefined" && /Mac|iPhone|iPad/i.test(navigator.userAgent)) {
      setShortcut("Cmd+V");
    }
  }, []);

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
        setHint(`This browser does not allow reading the clipboard. Press ${shortcut} instead.`);
        return;
      }
      const text = await navigator.clipboard.readText();
      if (!offer(text, true)) {
        setChip(null);
        setHint(
          text.trim()
            ? "What you copied does not look like an API key. Copy the key again, then try once more."
            : "Your clipboard is empty. Copy the key first, then try again.",
        );
      }
    } catch {
      setChip(null);
      setHint(`The browser blocked reading the clipboard. Press ${shortcut} on this page instead.`);
    }
  }

  function onDrop(e: React.DragEvent) {
    e.preventDefault();
    setDragOver(false);
    if (disabled) return;
    const text =
      e.dataTransfer.getData("text/plain") || e.dataTransfer.getData("text") || "";
    if (offer(text, true)) return;
    setHint("That does not look like an API key. Drop the key text itself.");
    setChip(null);
  }

  const lead = disabled
    ? disabledHint
    : hero
      ? `Press ${shortcut} anywhere on this page, or drag a key here. We ask before saving it.`
      : `Have a key copied? Press ${shortcut} on this page or drag it here.`;

  const pasteButton = (
    <Button
      variant="outline"
      size="sm"
      onClick={() => void pasteFromClipboard()}
      disabled={disabled}
    >
      <ClipboardPaste aria-hidden />
      Paste from clipboard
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
          ? "ov-clipdrop rounded-2xl border-2 border-dashed px-5 py-10 text-center sm:px-6 sm:py-12 "
          : "ov-clipdrop flex flex-wrap items-center justify-between gap-3 rounded-xl border border-dashed px-4 py-3 text-sm ") +
        (dragOver ? "border-foreground bg-accent/40 " : hero ? "border-border bg-card " : "border-border bg-card/60 ") +
        "outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
      }
      data-pulse={pulsing ? "1" : undefined}
    >
      {hero ? (
        <>
          <p className="text-base font-medium text-foreground">Paste a key to add it</p>
          <p className="mx-auto mt-2 max-w-md text-sm text-muted-foreground">{lead}</p>
          {chip ? (
            <p
              key={chip}
              className="ov-chip-in mx-auto mt-3 inline-block rounded-full border border-border px-2.5 py-0.5 text-xs text-foreground"
            >
              {chip}
            </p>
          ) : null}
          {hint ? <p className="mx-auto mt-3 max-w-md text-xs text-warning">{hint}</p> : null}
          <div className="mt-5 flex justify-center">{pasteButton}</div>
        </>
      ) : (
        <>
          <div className="min-w-0 flex-1">
            <p className="text-sm text-muted-foreground">{lead}</p>
            {chip ? <p className="mt-1 text-xs text-foreground">{chip}</p> : null}
            {hint ? <p className="mt-1 text-xs text-warning">{hint}</p> : null}
          </div>
          {pasteButton}
        </>
      )}
    </div>
  );
}
