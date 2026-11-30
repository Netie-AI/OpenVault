"use client";

/**
 * Pending app grants. Each row: app name, the code box, Deny, Approve -- on
 * one line. The list re-reads itself every few seconds so a new request shows
 * up without a reload. See grantShared.ts for why the code is never shown.
 */

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { AppWindow, RefreshCw } from "lucide-react";
import { apiGet, isApiError } from "@/lib/api/client";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { PageContainer } from "@/components/ui/PageContainer";
import { PageHeader } from "@/components/ui/PageHeader";
import { EmptyState, Notice, Panel, PanelRow, StatusBadge, type Tone } from "@/components/ui/Panel";
import { AdminAccessBar } from "@/app/keys/AdminAccessBar";
import {
  deniedAdmin,
  expiresIn,
  friendlyError,
  useAdminRetry,
  wasAborted,
} from "@/app/system/consoleErrors";
import {
  decideError,
  decideGrant,
  grantBadge,
  isWrongCode,
  normalizeCode,
  type GrantView,
} from "./grantShared";

const POLL_MS = 5_000;

type RowMsg = { tone: Tone; text: string };

export default function GrantListPage() {
  const [rows, setRows] = useState<GrantView[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [codes, setCodes] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState<{ id: string; approve: boolean } | null>(null);
  const [msgs, setMsgs] = useState<Record<string, RowMsg>>({});
  const [done, setDone] = useState<RowMsg | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const { needsAdmin, requestAdmin, onAdminSaved, dismissAdmin } = useAdminRetry();
  const inFlight = useRef(false);

  const load = useCallback(
    async (signal?: AbortSignal, quiet = false): Promise<void> => {
      // A background poll never stacks on a running request; a manual load always runs.
      if (quiet && inFlight.current) return;
      inFlight.current = true;
      if (!quiet) setLoading(true);
      try {
        const data = await apiGet<{ grants?: GrantView[] }>("/api/local/grants", { signal });
        setRows(data.grants ?? []);
        setError("");
        setNow(Date.now());
        setLoaded(true);
      } catch (err) {
        if (wasAborted(err)) return;
        if (deniedAdmin(err)) requestAdmin(() => void load());
        setError(friendlyError(err, "Listing app requests"));
        setLoaded(true);
      } finally {
        inFlight.current = false;
        if (!quiet) setLoading(false);
      }
    },
    [requestAdmin],
  );

  useEffect(() => {
    const ac = new AbortController();
    void load(ac.signal);
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") void load(ac.signal, true);
    }, POLL_MS);
    return () => {
      window.clearInterval(timer);
      ac.abort();
    };
  }, [load]);

  function setRowMsg(id: string, msg: RowMsg | null) {
    setMsgs((prev) => {
      const next = { ...prev };
      if (msg) next[id] = msg;
      else delete next[id];
      return next;
    });
  }

  function dropRow(id: string) {
    setRows((prev) => prev.filter((r) => r.grant_id !== id));
    setRowMsg(id, null);
  }

  async function decide(row: GrantView, approve: boolean) {
    const code = codes[row.grant_id] ?? "";
    if (!code.trim()) {
      setRowMsg(row.grant_id, { tone: "warn", text: `Type the code ${row.client_name} shows first.` });
      return;
    }
    setBusy({ id: row.grant_id, approve });
    setRowMsg(row.grant_id, null);
    try {
      const updated = await decideGrant(row.grant_id, approve, code);
      setCodes((prev) => {
        const next = { ...prev };
        delete next[row.grant_id];
        return next;
      });
      setDone({
        tone: approve ? "ok" : "neutral",
        text:
          updated.status === "ready"
            ? `Approved ${row.client_name}. It can continue; this page never shows the key.`
            : `Denied ${row.client_name}. It gets no key.`,
      });
      dropRow(row.grant_id);
    } catch (err) {
      if (deniedAdmin(err)) requestAdmin(() => void decide(row, approve));
      const status = isApiError(err) ? err.status : 0;
      if (status === 404 || status === 400) {
        // The row leaves the list on the next read, so the reason goes in the panel notice.
        setDone({ tone: "warn", text: `${row.client_name}: ${decideError(err, approve, row.client_name)}` });
        dropRow(row.grant_id);
        void load(undefined, true);
        return;
      }
      setRowMsg(row.grant_id, { tone: "error", text: decideError(err, approve, row.client_name) });
      if (isWrongCode(err)) {
        // Wrong codes count toward MAX_CODE_TRIES; the last one cancels the request.
        try {
          const fresh = await apiGet<GrantView>(
            `/api/local/grants/${encodeURIComponent(row.grant_id)}`,
          );
          if (fresh.status !== "pending") {
            setDone({
              tone: "error",
              text: `Too many wrong codes. ${row.client_name}'s request was cancelled. Ask ${row.client_name} to start a new one.`,
            });
            dropRow(row.grant_id);
          }
        } catch {
          void load(undefined, true);
        }
      } else {
        void load(undefined, true);
      }
    } finally {
      setBusy(null);
    }
  }

  return (
    <PageContainer>
      <PageHeader
        title="App grants"
        description="Local apps asking for an OpenVault key. Type the code the app shows, then Approve. Passkeys are not this."
        actions={
          <Button variant="outline" size="sm" onClick={() => void load()} disabled={loading}>
            <RefreshCw className={loading ? "animate-spin" : undefined} />
            Refresh
          </Button>
        }
      />

      {needsAdmin ? (
        <div className="max-w-4xl">
          <AdminAccessBar onSaved={onAdminSaved} onDismiss={dismissAdmin} />
        </div>
      ) : null}

      <div className="max-w-4xl space-y-6">

        <Panel
          title="Waiting for you"
          description="The token goes straight to the app that asked. It never shows on this page."
          flush
          testId="grant-list"
        >
          {error ? (
            <div className="px-6 py-3">
              <Notice tone="error">{error}</Notice>
            </div>
          ) : null}
          {done ? (
            <div className="px-6 py-3">
              <Notice tone={done.tone}>{done.text}</Notice>
            </div>
          ) : null}
          {!loaded ? (
            <div className="px-6 py-6 text-sm text-muted-foreground">Loading requests...</div>
          ) : rows.length === 0 ? (
            <div className="p-6">
              <EmptyState
                icon={<AppWindow />}
                title="No apps are waiting"
                description={
                  <>
                    Another app can ask with{" "}
                    <code className="font-mono text-foreground">openvault grant request --client MyApp</code>
                    . It shows up here by itself.
                  </>
                }
              />
            </div>
          ) : (
            rows.map((row) => {
              const badge = grantBadge(row.status);
              const code = codes[row.grant_id] ?? "";
              const rowBusy = busy?.id === row.grant_id;
              const msg = msgs[row.grant_id];
              const expiry = expiresIn(row.expires_at, now);
              return (
                <PanelRow
                  key={row.grant_id}
                  label={
                    <span className="flex flex-wrap items-center gap-2">
                      <Link href={`/grant/${row.grant_id}`} className="hover:underline">
                        {row.client_name}
                      </Link>
                      <StatusBadge tone={badge.tone}>{badge.label}</StatusBadge>
                    </span>
                  }
                  description={
                    <>
                      <span className="block">
                        {[row.label && row.label !== row.client_name ? row.label : "", expiry]
                          .filter(Boolean)
                          .join(" · ") || "Asked for a key"}
                      </span>
                      {msg ? (
                        <Notice tone={msg.tone} className="mt-1">
                          {msg.text}
                        </Notice>
                      ) : null}
                    </>
                  }
                >
                  <label className="sr-only" htmlFor={`grant-code-${row.grant_id}`}>
                    Pairing code for {row.client_name}
                  </label>
                  <Input
                    id={`grant-code-${row.grant_id}`}
                    className="h-8 w-24 rounded-lg text-center font-mono text-xs uppercase tracking-widest"
                    placeholder="Code"
                    autoComplete="off"
                    spellCheck={false}
                    value={code}
                    disabled={rowBusy}
                    onChange={(e) =>
                      setCodes((prev) => ({ ...prev, [row.grant_id]: normalizeCode(e.target.value) }))
                    }
                    onKeyDown={(e) => {
                      if (e.key === "Enter") void decide(row, true);
                    }}
                  />
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={rowBusy || !code.trim()}
                    onClick={() => void decide(row, false)}
                  >
                    {rowBusy && busy?.approve === false ? "Denying..." : "Deny"}
                  </Button>
                  <Button size="sm" disabled={rowBusy || !code.trim()} onClick={() => void decide(row, true)}>
                    {rowBusy && busy?.approve ? "Approving..." : "Approve"}
                  </Button>
                </PanelRow>
              );
            })
          )}
        </Panel>
      </div>
    </PageContainer>
  );
}
