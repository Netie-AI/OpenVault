"use client";

/**
 * Local desktop defaults. Clipboard background poll is OFF unless the user
 * turns it on here (CLIPDROP_CONTRACT §3).
 */

import { useEffect, useState, type FormEvent } from "react";
import { Check, Copy } from "lucide-react";
import { OPENVAULT_API } from "@/lib/config";
import { apiGet, isApiError } from "@/lib/api/client";
import { clearAdminSession, readAdminSession, writeAdminSession } from "@/lib/api/adminSession";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { PageContainer } from "@/components/ui/PageContainer";
import { PageHeader } from "@/components/ui/PageHeader";
import { Notice, Panel, PanelRow, StatusBadge, type Tone } from "@/components/ui/Panel";
import { Switch } from "@/components/ui/Switch";
import { THEMES, useTheme, type Theme } from "@/components/theme-provider";

const CLIPBOARD_PREF_KEY = "openvault.clipboard_watch";
/**
 * Admin-only masked read that proves a pasted token. It must not be one the
 * console proxy answers with the local token on loopback (see BOOTSTRAP in
 * server/authz/loopbackVaultAdmin.ts), or a wrong token would pass.
 */
const ADMIN_PROBE = "/api/keys/quota";

const API_BASE = OPENVAULT_API.replace(/\/+$/, "");
const GATEWAY_URL = `${API_BASE}/v1`;

type Message = { tone: Tone; text: string };

function portOf(url: string): string {
  try {
    const u = new URL(url);
    return u.port || (u.protocol === "https:" ? "443" : "80");
  } catch {
    return "";
  }
}

function CopyValue({ value, label }: { value: string; label: string }) {
  const [state, setState] = useState<"idle" | "copied" | "failed">("idle");

  useEffect(() => {
    if (state !== "copied") return;
    const t = window.setTimeout(() => setState("idle"), 2000);
    return () => window.clearTimeout(t);
  }, [state]);

  async function copy() {
    try {
      await navigator.clipboard.writeText(value);
      setState("copied");
    } catch {
      setState("failed");
    }
  }

  return (
    <div className="flex w-full min-w-0 flex-col gap-1.5 sm:w-auto sm:items-end">
      <div className="flex w-full min-w-0 items-center gap-2">
        <code
          className="min-w-0 flex-1 truncate rounded-lg border border-border bg-muted/40 px-2.5 py-1.5 font-mono text-xs text-foreground sm:max-w-xs"
          title={value}
        >
          {value}
        </code>
        <Button
          variant="outline"
          size="sm"
          className="shrink-0"
          aria-label={`Copy ${label}`}
          onClick={() => void copy()}
        >
          {state === "copied" ? <Check /> : <Copy />}
          {state === "copied" ? "Copied" : "Copy"}
        </Button>
      </div>
      {state === "failed" ? (
        <Notice tone="error">Could not copy. Select the address and copy it by hand.</Notice>
      ) : null}
    </div>
  );
}

export default function SettingsPage() {
  const { theme, setTheme } = useTheme();

  const [isDesktop, setIsDesktop] = useState(false);
  const [watchClipboard, setWatchClipboard] = useState(false);
  const [ready, setReady] = useState(false);
  const [clipMsg, setClipMsg] = useState<Message | null>(null);

  const [adminSet, setAdminSet] = useState(false);
  const [adminValue, setAdminValue] = useState("");
  const [adminBusy, setAdminBusy] = useState(false);
  const [adminMsg, setAdminMsg] = useState<Message | null>(null);

  const [consoleOrigin, setConsoleOrigin] = useState("");
  const [consolePort, setConsolePort] = useState("3010");

  useEffect(() => {
    // window.openvault only exists in the desktop shell; read it after mount so
    // the server render and the first client render agree.
    setIsDesktop(Boolean(window.openvault?.isDesktop));
    setAdminSet(Boolean(readAdminSession().trim()));
    setConsoleOrigin(window.location.origin);
    setConsolePort(window.location.port || portOf(window.location.origin) || "3010");

    let cancelled = false;
    void (async () => {
      try {
        if (window.openvault?.getClipboardWatch) {
          const { enabled } = await window.openvault.getClipboardWatch();
          if (!cancelled) setWatchClipboard(enabled);
        } else {
          const raw = localStorage.getItem(CLIPBOARD_PREF_KEY);
          if (!cancelled) setWatchClipboard(raw === "1");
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
    // Other pages store a pasted token without checking it, so "On" is only
    // shown for a token OpenVault still accepts.
    const stored = readAdminSession().trim();
    if (!stored) return;
    const ac = new AbortController();
    apiGet<unknown>(ADMIN_PROBE, { signal: ac.signal })
      .catch((err: unknown) => {
        if (ac.signal.aborted || !isApiError(err) || err.status !== 401) return;
        if (readAdminSession().trim() !== stored) return;
        clearAdminSession();
        setAdminSet(false);
        setAdminMsg({
          tone: "warn",
          text: "The admin token saved in this tab no longer works. Paste it again from the admin_token file.",
        });
      });
    return () => ac.abort();
  }, []);

  async function onToggle(next: boolean) {
    setWatchClipboard(next);
    setClipMsg(null);
    try {
      localStorage.setItem(CLIPBOARD_PREF_KEY, next ? "1" : "0");
      if (window.openvault?.setClipboardWatch) {
        const { enabled } = await window.openvault.setClipboardWatch(next);
        setWatchClipboard(enabled);
      }
    } catch {
      setWatchClipboard(!next);
      setClipMsg({
        tone: "error",
        text: "Could not change clipboard watch. Restart the desktop app, then try again.",
      });
    }
  }

  async function saveAdmin(ev: FormEvent) {
    ev.preventDefault();
    const token = adminValue.trim();
    if (!token || adminBusy) return;
    setAdminBusy(true);
    setAdminMsg(null);
    writeAdminSession(token);
    setAdminValue("");
    try {
      await apiGet<unknown>(ADMIN_PROBE);
      setAdminSet(true);
      setAdminMsg({ tone: "ok", text: "Admin access is on for this tab." });
    } catch (err) {
      if (isApiError(err) && err.status === 401) {
        clearAdminSession();
        setAdminSet(false);
        setAdminMsg({
          tone: "error",
          text: "OpenVault refused that token. Copy it again from the admin_token file and paste it once more.",
        });
      } else {
        setAdminSet(true);
        setAdminMsg({
          tone: "warn",
          text: "Saved for this tab, but OpenVault could not check it right now. If a change still says admin access is needed, paste it again.",
        });
      }
    } finally {
      setAdminBusy(false);
    }
  }

  function forgetAdmin() {
    clearAdminSession();
    setAdminSet(false);
    setAdminMsg({ tone: "neutral", text: "Admin access removed from this tab." });
  }

  const servicePort = portOf(API_BASE) || "5000";

  return (
    <PageContainer>
      <PageHeader
        title="Settings"
        description="Preferences for this computer. Everything here stays local."
      />

      <div className="max-w-4xl space-y-6">
        <Panel
          flush
          title="Clipboard"
          description="Catch API keys you copy so you can save them in one step."
        >
          <PanelRow
            label="Watch clipboard for API keys"
            description={
              isDesktop
                ? "When on, the desktop app notices credential-shaped copies even if OpenVault is in the background. Off by default."
                : "Desktop app only. In the browser, paste the key or return to the Vault tab after copying."
            }
          >
            {ready && !isDesktop ? <StatusBadge>Desktop app only</StatusBadge> : null}
            <Switch
              checked={watchClipboard}
              onChange={(next) => void onToggle(next)}
              disabled={!ready || !isDesktop}
              ariaLabel="Watch clipboard for API keys"
            />
          </PanelRow>
          {clipMsg ? (
            <div className="px-6 py-3">
              <Notice tone={clipMsg.tone}>{clipMsg.text}</Notice>
            </div>
          ) : null}
        </Panel>

        <Panel
          flush
          title="Connection"
          description="Where this console and your apps reach OpenVault on this computer."
        >
          <PanelRow
            label="OpenVault service"
            description="The local API the console and the desktop app talk to."
          >
            <CopyValue value={API_BASE} label="OpenVault service address" />
          </PanelRow>
          <PanelRow
            label="Gateway for apps"
            description="Apps get a gateway, not a key. Point OpenAI-compatible clients at this address."
          >
            <CopyValue value={GATEWAY_URL} label="gateway address" />
          </PanelRow>
        </Panel>

        <Panel
          flush
          title="Admin access"
          description="Changing keys, locking the vault and managing passkeys need admin access in this tab."
        >
          <PanelRow
            label="Admin access in this tab"
            description={
              adminSet ? (
                "On. It stays in this tab only and is cleared when you lock the vault or close the tab."
              ) : (
                <>
                  Paste the token from the <code className="font-mono">admin_token</code> file in your
                  OpenVault home folder. It stays in this tab only.
                </>
              )
            }
          >
            {adminSet ? (
              <>
                <StatusBadge tone="ok">On</StatusBadge>
                <Button variant="outline" size="sm" onClick={forgetAdmin}>
                  Forget
                </Button>
              </>
            ) : (
              <form onSubmit={(ev) => void saveAdmin(ev)} className="flex w-full items-center gap-2 sm:w-auto">
                <Label htmlFor="settings-admin-token" className="sr-only">
                  Admin token
                </Label>
                <Input
                  id="settings-admin-token"
                  type="password"
                  autoComplete="off"
                  spellCheck={false}
                  placeholder="Admin token"
                  className="h-8 min-w-0 flex-1 rounded-lg text-xs sm:w-48 sm:flex-none"
                  value={adminValue}
                  onChange={(e) => setAdminValue(e.target.value)}
                />
                <Button type="submit" size="sm" disabled={adminBusy || !adminValue.trim()}>
                  {adminBusy ? "Checking..." : "Save"}
                </Button>
              </form>
            )}
          </PanelRow>
          {adminMsg ? (
            <div className="px-6 py-3">
              <Notice tone={adminMsg.tone}>{adminMsg.text}</Notice>
            </div>
          ) : null}
        </Panel>

        <Panel flush title="Appearance" description="The same skins as the picker in the top bar.">
          <PanelRow label="Theme" description="Applies to this browser on this computer.">
            <Label htmlFor="settings-theme" className="sr-only">
              Theme
            </Label>
            <select
              id="settings-theme"
              value={theme}
              onChange={(e) => setTheme(e.target.value as Theme)}
              className="h-8 w-full rounded-lg border border-input bg-background px-2 text-xs text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 sm:w-52"
            >
              {THEMES.map((t) => (
                <option key={t.id} value={t.id}>
                  {t.label} · {t.hint}
                </option>
              ))}
            </select>
          </PanelRow>
        </Panel>

        <Panel flush title="About">
          <PanelRow
            label="How it runs"
            description="The desktop app starts the OpenVault service and this console, both on this computer."
          >
            <span className="font-mono text-xs text-muted-foreground">
              Electron → FastAPI :{servicePort} + Next :{consolePort}
            </span>
          </PanelRow>
          <PanelRow label="Running in" description={consoleOrigin || undefined}>
            <StatusBadge tone={isDesktop ? "info" : "neutral"}>
              {isDesktop ? "Desktop app" : "Browser"}
            </StatusBadge>
          </PanelRow>
        </Panel>
      </div>
    </PageContainer>
  );
}
