"use client";

/**
 * Paste or pick a .env file. Preview is masked. Add posts /api/keys.
 * Provider cards stay on /providers; this does not rebuild them.
 *
 * Layout: the paste box, then one row with the hint on the left and
 * "Choose file" / "Add known keys" on the right, then the masked list.
 */

import { useEffect, useMemo, useRef, useState } from "react";
import { FileUp } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Notice, StatusBadge, type Tone } from "@/components/ui/Panel";
import { isApiError } from "@/lib/api/client";
import { readAdminSession } from "@/lib/api/adminSession";
import { createKey } from "@/lib/api/keys";
import { explainVaultError } from "./vaultMessages";
import {
  onEnvPasteClear,
  previewEnvText,
  runEnvAdds,
  type EnvAddOutcome,
} from "@/lib/vault/envImport";

const ADMIN_FAIL = "Needs admin access";
const SEALED_FAIL = "Vault is sealed";

const PROVIDER_LABEL: Record<string, string> = {
  anthropic: "Anthropic",
  cerebras: "Cerebras",
  cortex: "Cortex",
  custom: "Custom",
  deepgram: "Deepgram",
  deepseek: "DeepSeek",
  fireworks: "Fireworks",
  google: "Google AI Studio",
  groq: "Groq",
  huggingface: "Hugging Face",
  litellm: "LiteLLM",
  mistral: "Mistral",
  nvidia: "NVIDIA",
  ollama: "Ollama",
  openai: "OpenAI",
  openrouter: "OpenRouter",
  sea_lion: "SEA-LION",
  siliconflow: "SiliconFlow",
  together: "Together AI",
};

function providerLabel(id: string): string {
  return PROVIDER_LABEL[id] ?? id;
}

export function EnvTextImport({
  disabled = false,
  onImported,
  onNeedsAdmin,
}: {
  disabled?: boolean;
  onImported?: () => void;
  /** Called when every add was refused for missing admin access, with a retry. */
  onNeedsAdmin?: (retry?: () => void) => void;
}) {
  const [text, setText] = useState("");
  const [fileName, setFileName] = useState("");
  const [busy, setBusy] = useState(false);
  const [outcomes, setOutcomes] = useState<EnvAddOutcome[]>([]);
  const [notice, setNotice] = useState<{ tone: Tone; text: string } | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);

  const preview = useMemo(() => previewEnvText(text), [text]);

  useEffect(() => {
    return onEnvPasteClear(() => {
      setText("");
      setFileName("");
      setOutcomes([]);
      setNotice(null);
    });
  }, []);

  function onFile(file: File | undefined) {
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      setText(typeof reader.result === "string" ? reader.result : "");
      setFileName(file.name);
      setOutcomes([]);
      setNotice(null);
    };
    reader.onerror = () => {
      setNotice({ tone: "error", text: "Could not read that file. Paste its contents instead." });
    };
    reader.readAsText(file);
  }

  async function onAdd() {
    if (disabled || busy || preview.length === 0) return;
    setBusy(true);
    setNotice(null);
    let denied = 0;
    let sealedHits = 0;
    try {
      const rows = await runEnvAdds(
        text,
        async (body) => {
          try {
            return await createKey(body);
          } catch (err) {
            if (isApiError(err) && err.status === 401) {
              denied += 1;
              throw new Error(ADMIN_FAIL);
            }
            if (isApiError(err) && err.status === 403 && /sealed/i.test(err.message)) {
              sealedHits += 1;
              throw new Error(SEALED_FAIL);
            }
            throw new Error(explainVaultError(err, "Could not add this key."));
          }
        },
        [readAdminSession()],
      );
      setOutcomes(rows);
      const failed = rows.filter((row) => !row.ok).length;
      const added = rows.length - failed;
      if (rows.length === 0) {
        setNotice({ tone: "warn", text: "No known provider keys in that text." });
      } else if (failed === 0) {
        setText("");
        setFileName("");
        setNotice({ tone: "ok", text: `Added ${added} key${added === 1 ? "" : "s"}.` });
        onImported?.();
      } else if (denied === rows.length) {
        // Nothing was stored, so a retry cannot duplicate a row.
        setNotice({
          tone: "warn",
          text: onNeedsAdmin
            ? "Adding keys needs admin access. Paste the admin token above and it will retry."
            : "Adding keys needs admin access in this tab. Add the admin token on the Vault page, then try again.",
        });
        onNeedsAdmin?.(() => void onAdd());
      } else if (sealedHits === rows.length) {
        setNotice({ tone: "warn", text: "The vault is sealed. Unseal it, then add the keys." });
      } else {
        setNotice({
          tone: "warn",
          text: `Added ${added} of ${rows.length} keys. ${failed} failed; see the list below.`,
        });
        if (added > 0) onImported?.();
      }
    } catch {
      setNotice({ tone: "error", text: "Import stopped early. Check the list and try again." });
    } finally {
      setBusy(false);
    }
  }

  const addLabel =
    preview.length > 0
      ? `Add ${preview.length} known key${preview.length === 1 ? "" : "s"}`
      : "Add known keys";

  return (
    <div className="space-y-3" data-testid="env-text-import">
      <div className="space-y-1.5">
        <Label htmlFor="env-import-text">Paste a .env or several KEY=value lines</Label>
        <textarea
          id="env-import-text"
          rows={6}
          spellCheck={false}
          autoComplete="off"
          className="block min-h-32 w-full resize-y rounded-xl border border-input bg-background px-3.5 py-2.5 font-mono text-xs text-foreground transition-colors placeholder:text-muted-foreground focus-visible:border-ring focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 disabled:cursor-not-allowed disabled:opacity-50"
          placeholder={"GROQ_API_KEY=\nOPENROUTER_API_KEY=\nGOOGLE_API_KEY=\nNVIDIA_API_KEY=\nSEA_LION_API_KEY="}
          value={text}
          onChange={(e) => {
            setText(e.target.value);
            setFileName("");
            setOutcomes([]);
            setNotice(null);
          }}
        />
      </div>

      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <p className="min-w-0 text-xs text-muted-foreground">
          {fileName ? (
            <>
              Loaded <span className="font-mono text-foreground">{fileName}</span>.{" "}
            </>
          ) : null}
          The list shows a mask, not the key. Unknown names are skipped.
        </p>
        <div className="flex shrink-0 flex-wrap items-center gap-2">
          <input
            ref={fileRef}
            type="file"
            accept=".env,.txt,text/plain"
            className="sr-only"
            tabIndex={-1}
            aria-label="Choose a .env file"
            onChange={(e) => {
              onFile(e.target.files?.[0]);
              e.target.value = "";
            }}
          />
          <Button type="button" variant="outline" onClick={() => fileRef.current?.click()}>
            <FileUp />
            Choose file
          </Button>
          <Button
            type="button"
            onClick={() => void onAdd()}
            disabled={disabled || busy || preview.length === 0}
          >
            {busy ? "Adding..." : addLabel}
          </Button>
        </div>
      </div>

      {preview.length > 0 && outcomes.length === 0 ? (
        <ul
          className="divide-y divide-border rounded-lg border border-border"
          data-testid="env-import-preview"
        >
          {preview.map((row) => (
            <li
              key={row.envKey}
              className="flex flex-wrap items-center gap-x-3 gap-y-0.5 px-3 py-2 text-xs"
            >
              <span className="min-w-0 flex-1 truncate font-mono text-foreground">{row.envKey}</span>
              <span className="text-muted-foreground">{providerLabel(row.provider)}</span>
              <span className="font-mono text-muted-foreground">{row.masked}</span>
            </li>
          ))}
        </ul>
      ) : null}

      {outcomes.length > 0 ? (
        <ul
          className="divide-y divide-border rounded-lg border border-border"
          data-testid="env-import-outcomes"
        >
          {outcomes.map((row) => (
            <li
              key={row.envKey}
              className="flex flex-wrap items-center gap-x-3 gap-y-0.5 px-3 py-2 text-xs"
            >
              <span className="min-w-0 flex-1 truncate font-mono text-foreground">{row.envKey}</span>
              <span className="text-muted-foreground">{providerLabel(row.provider)}</span>
              <StatusBadge tone={row.ok ? "ok" : "error"}>{row.ok ? "Added" : "Failed"}</StatusBadge>
              {row.error ? (
                <span className="w-full text-destructive">{row.error}</span>
              ) : null}
            </li>
          ))}
        </ul>
      ) : null}

      {notice ? <Notice tone={notice.tone}>{notice.text}</Notice> : null}
    </div>
  );
}
