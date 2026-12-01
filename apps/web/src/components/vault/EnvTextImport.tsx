"use client";

/**
 * Paste or pick a .env file. Preview is masked. Save posts /api/keys once per
 * known row. Provider cards stay on /providers; this does not rebuild them.
 * Also rendered by app/keys/FreeKeysWizard.tsx.
 */

import { useEffect, useMemo, useRef, useState } from "react";
import { FileUp } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { readAdminSession } from "@/lib/api/adminSession";
import { createKey, providerDisplayName, vaultErrorText, type KeyRow } from "@/lib/api/keys";
import {
  onEnvPasteClear,
  previewEnvText,
  runEnvAdds,
  type EnvAddOutcome,
} from "@/lib/vault/envImport";

function plural(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

export function EnvTextImport({
  disabled = false,
  disabledHint,
  onImported,
  existingKeys,
}: {
  disabled?: boolean;
  /** Shown while disabled. Defaults to the sealed-vault hint. */
  disabledHint?: string;
  onImported?: () => void;
  /** Keys already in the vault. Rows saved by an earlier import are skipped. */
  existingKeys?: readonly KeyRow[];
}) {
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [outcomes, setOutcomes] = useState<EnvAddOutcome[]>([]);
  // Masked value per env name at save time, so two keys from one provider stay distinct.
  const [outcomeMasks, setOutcomeMasks] = useState<ReadonlyMap<string, string>>(() => new Map());
  const [notice, setNotice] = useState("");
  const fileInput = useRef<HTMLInputElement | null>(null);

  const preview = useMemo(() => previewEnvText(text), [text]);

  const alreadySaved = useMemo(() => {
    const names = new Set<string>();
    for (const row of preview) {
      const match = (existingKeys ?? []).some(
        (k) =>
          k.lifecycle === "active" &&
          k.provider === row.provider &&
          k.label.trim().toUpperCase() === row.envKey,
      );
      if (match) names.add(row.envKey);
    }
    return names;
  }, [preview, existingKeys]);

  const toSave = preview.filter((row) => !alreadySaved.has(row.envKey)).length;

  useEffect(() => {
    return onEnvPasteClear(() => {
      setText("");
      setOutcomes([]);
      setNotice("");
    });
  }, []);

  function onFile(file: File | undefined) {
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      setText(typeof reader.result === "string" ? reader.result : "");
      setOutcomes([]);
      setNotice("");
    };
    reader.onerror = () => {
      setNotice("Could not read that file. Paste its contents instead.");
    };
    reader.readAsText(file);
  }

  async function onAdd() {
    if (disabled || busy) return;
    setBusy(true);
    setNotice("");
    setOutcomeMasks(new Map(preview.map((row) => [row.envKey, row.masked])));
    try {
      const rows = await runEnvAdds(
        text,
        (body) =>
          createKey(body).catch((err: unknown) => {
            throw new Error(vaultErrorText(err, "Could not save this key."));
          }),
        [readAdminSession()],
        alreadySaved,
      );
      setOutcomes(rows);
      const skipped = rows.filter((row) => row.skipped).length;
      const failed = rows.filter((row) => !row.ok).length;
      const saved = rows.length - skipped - failed;
      if (rows.length === 0) {
        setNotice("No known keys found in that text.");
        return;
      }
      const parts: string[] = [];
      if (saved > 0) parts.push(`Saved ${plural(saved, "key", "keys")}.`);
      if (skipped > 0) parts.push(`Skipped ${plural(skipped, "key", "keys")} already saved.`);
      if (failed > 0) parts.push(`${plural(failed, "key", "keys")} not saved. See the list.`);
      setNotice(parts.join(" "));
      if (failed === 0) setText("");
      if (saved > 0) onImported?.();
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-3" data-testid="env-text-import">
      <div className="space-y-1.5">
        <Label htmlFor="env-import-text">Paste your .env file</Label>
        <Textarea
          id="env-import-text"
          rows={5}
          spellCheck={false}
          autoComplete="off"
          aria-describedby="env-import-help"
          className="font-mono text-xs"
          placeholder={"GROQ_API_KEY=your-key\nOPENROUTER_API_KEY=your-key\nGOOGLE_API_KEY=your-key"}
          value={text}
          onChange={(e) => {
            setText(e.target.value);
            setOutcomes([]);
            setNotice("");
          }}
        />
        <p id="env-import-help" className="text-xs text-muted-foreground">
          Keys stay hidden. Unknown lines are skipped.
        </p>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <input
          ref={fileInput}
          className="hidden"
          type="file"
          accept=".env,.txt,text/plain"
          aria-hidden
          tabIndex={-1}
          onChange={(e) => {
            onFile(e.target.files?.[0]);
            e.target.value = "";
          }}
        />
        <Button
          type="button"
          onClick={() => void onAdd()}
          disabled={disabled || busy || toSave === 0}
        >
          {busy ? "Saving…" : toSave > 0 ? `Save ${plural(toSave, "key", "keys")}` : "Save keys"}
        </Button>
        <Button
          type="button"
          variant="outline"
          disabled={busy}
          onClick={() => fileInput.current?.click()}
        >
          <FileUp aria-hidden />
          Open file
        </Button>
        {disabled ? (
          <span className="text-xs text-muted-foreground">
            {disabledHint ?? "Unlock the vault to save keys."}
          </span>
        ) : !busy && preview.length > 0 && toSave === 0 && outcomes.length === 0 ? (
          <span className="text-xs text-muted-foreground">These keys are already saved.</span>
        ) : null}
      </div>

      {text.trim() && preview.length === 0 && outcomes.length === 0 ? (
        <p className="text-xs text-muted-foreground">No known keys found yet.</p>
      ) : null}

      {preview.length > 0 && outcomes.length === 0 ? (
        <ul
          className="divide-y divide-border rounded-xl border border-border text-xs"
          data-testid="env-import-preview"
        >
          {preview.map((row) => {
            const skip = alreadySaved.has(row.envKey);
            return (
              <li key={row.envKey} className="flex flex-wrap items-center gap-x-2 gap-y-0.5 px-3 py-2">
                <span
                  aria-hidden
                  className={`size-1.5 shrink-0 rounded-full ${skip ? "bg-muted-foreground/40" : "bg-success"}`}
                />
                <span className="font-medium text-foreground" title={row.envKey}>
                  {providerDisplayName(row.provider)}
                </span>
                <span className="break-all font-mono text-muted-foreground">{row.masked}</span>
                {skip ? (
                  <span className="ml-auto text-muted-foreground">Already saved</span>
                ) : row.noAddress ? (
                  <span className="ml-auto text-muted-foreground">Cannot be tested</span>
                ) : null}
              </li>
            );
          })}
        </ul>
      ) : null}

      {outcomes.length > 0 ? (
        <ul
          className="divide-y divide-border rounded-xl border border-border text-xs"
          data-testid="env-import-outcomes"
        >
          {outcomes.map((row) => (
            <li key={row.envKey} className="flex flex-wrap items-center gap-x-2 gap-y-0.5 px-3 py-2">
              <span
                aria-hidden
                className={`size-1.5 shrink-0 rounded-full ${
                  row.skipped ? "bg-muted-foreground/40" : row.ok ? "bg-success" : "bg-destructive"
                }`}
              />
              <span className="font-medium text-foreground" title={row.envKey}>
                {providerDisplayName(row.provider)}
              </span>
              {outcomeMasks.get(row.envKey) ? (
                <span className="break-all font-mono text-muted-foreground">
                  {outcomeMasks.get(row.envKey)}
                </span>
              ) : null}
              <span className={`ml-auto ${row.ok ? "text-muted-foreground" : "text-destructive"}`}>
                {row.skipped ? "Already saved" : row.ok ? "Saved" : "Not saved"}
              </span>
              {row.error ? (
                <span className="w-full pl-3.5 text-destructive">{row.error}</span>
              ) : null}
            </li>
          ))}
        </ul>
      ) : null}

      <p role="status" aria-live="polite" className="text-sm text-muted-foreground empty:hidden">
        {notice}
      </p>
    </div>
  );
}
