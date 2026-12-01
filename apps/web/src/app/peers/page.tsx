"use client";

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { RefreshCw } from "lucide-react";
import { apiGet, apiPost, isApiError, isNotFound, LONG_TIMEOUT_MS } from "@/lib/api/client";
import { adminRequiredMessage } from "@/keys/errors";
import { Button } from "@/components/ui/button";
import { PageContainer } from "@/components/ui/PageContainer";
import { PageHeader } from "@/components/ui/PageHeader";
import { WarningCallout } from "@/components/ui/WarningCallout";
import { cn } from "@/lib/utils";

type Peer = {
  kind: string;
  name: string;
  base_url: string;
  status: string;
  detail: string;
  last_seen: number | null;
  approved: boolean;
};

type Handshake = {
  request_id: string;
  peer_kind: string;
  name: string;
  base_url: string;
  capabilities?: string[];
  created_at?: number;
  status: string;
  note?: string;
};

type MeshState = {
  peers: Record<string, Peer>;
  handshakes?: Record<string, Handshake>;
  auto_approve_loopback?: boolean;
  updated_at?: number;
};

type PerfectLocal = {
  ready: boolean;
  missing: string[];
  message: string;
};

type ConnectPack = {
  schema?: string;
  env?: Record<string, string>;
  rust_console?: { optional?: boolean };
};

type MeshPayload = {
  mesh: MeshState;
  connect_pack: ConnectPack;
  perfect_local: PerfectLocal;
};

/** GET /api/access/uptime: peers as saved on disk, with no new probe. */
type SavedPeer = {
  id: string;
  label?: string;
  base_url?: string;
  status?: string;
  last_seen?: number | null;
  approved?: boolean;
};

/** Put the saved peer rows over what is on screen. Handshakes are not in them. */
function withSavedPeers(prev: MeshPayload | null, saved: SavedPeer[]): MeshPayload | null {
  if (!prev) return prev;
  const peers = { ...prev.mesh.peers };
  for (const row of saved) {
    const old = peers[row.id];
    peers[row.id] = {
      kind: old?.kind ?? row.id,
      name: row.label ?? old?.name ?? row.id,
      base_url: row.base_url ?? old?.base_url ?? "",
      status: row.status ?? old?.status ?? "unknown",
      detail: old?.detail ?? "",
      last_seen: row.last_seen !== undefined ? row.last_seen : (old?.last_seen ?? null),
      approved: row.approved ?? old?.approved ?? false,
    };
  }
  return { ...prev, mesh: { ...prev.mesh, peers } };
}

/**
 * One mesh probe at a time, shared by every mount of this page. The probe
 * checks each app over HTTP (~15s with apps offline), and in dev the page
 * mounts twice, so a per-mount request would run every check twice.
 */
let sharedProbe: Promise<MeshPayload> | null = null;

function probeMesh(): Promise<MeshPayload> {
  if (sharedProbe) return sharedProbe;
  // POST /api/local/mesh runs refresh_mesh itself, so no separate /refresh call.
  const probe: Promise<MeshPayload> = apiPost<MeshPayload>("/api/local/mesh", undefined, {
    timeoutMs: LONG_TIMEOUT_MS,
  }).finally(() => {
    if (sharedProbe === probe) sharedProbe = null;
  });
  sharedProbe = probe;
  return probe;
}

type Tone = "success" | "danger" | "warning" | "neutral";

const TONE: Record<Tone, { box: string; dot: string }> = {
  success: { box: "border-success-border bg-success-bg text-success", dot: "bg-success" },
  danger: { box: "border-danger-border bg-danger-bg text-danger", dot: "bg-danger" },
  warning: { box: "border-warning-border bg-warning-bg text-warning", dot: "bg-warning" },
  neutral: { box: "border-border bg-muted/40 text-muted-foreground", dot: "bg-muted-foreground/60" },
};

function StatusBadge({ tone, children }: { tone: Tone; children: ReactNode }) {
  return (
    <span
      className={cn(
        "inline-flex shrink-0 items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs font-medium",
        TONE[tone].box,
      )}
    >
      <span aria-hidden className={cn("size-1.5 shrink-0 rounded-full", TONE[tone].dot)} />
      {children}
    </span>
  );
}

/** Display names by peer kind (local_mesh.py PeerKind). */
const KIND_NAME: Record<string, string> = {
  openvault: "OpenVault",
  cortex: "Cortex",
  openide: "FreeIDE",
  airgpt: "AirGPT",
  rust_console: "Sign-in test console",
};

function displayName(kind: string, fallback: string): string {
  return KIND_NAME[kind] ?? (fallback || kind);
}

/** Peers that are fine to leave off. The connect pack marks the Rust console optional. */
function isOptional(kind: string, pack: ConnectPack | undefined): boolean {
  if (kind === "rust_console") return pack?.rust_console?.optional !== false;
  return false;
}

type PeerView = { label: string; tone: Tone; line: string };

function describePeer(peer: Peer, optional: boolean, hasPendingHandshake: boolean): PeerView {
  if (peer.kind === "openvault") {
    return { label: "Running", tone: "success", line: "This is OpenVault, the app you are using now." };
  }
  const running = peer.status === "online" || peer.status === "approved";
  if (peer.status === "rejected") {
    return { label: "Blocked", tone: "danger", line: "You blocked this app from connecting." };
  }
  // A refresh re-probes an announced peer back to online/offline, so the
  // open handshake, not the status, is what says it is waiting.
  if (hasPendingHandshake && !peer.approved) {
    return {
      label: "Waiting for approval",
      tone: "warning",
      line: "Asked to connect. Approve or deny it above.",
    };
  }
  if (peer.status === "pending_approve") {
    return {
      label: "Waiting for approval",
      tone: "warning",
      line: "Asked to connect. Press Check again to see the request.",
    };
  }
  if (running && peer.approved) {
    return { label: "Connected", tone: "success", line: "Running and connected." };
  }
  if (running) {
    return { label: "Running", tone: "warning", line: "Running, but not connected yet." };
  }
  if (peer.status === "offline") {
    if (optional) {
      return {
        label: "Optional, not running",
        tone: "neutral",
        line: "Not needed for everyday use. Nothing to do.",
      };
    }
    return {
      label: "Not running",
      tone: "warning",
      line: peer.approved
        ? "Connected before, but not answering now. Start it on this computer."
        : "Not answering. Start it on this computer.",
    };
  }
  return { label: "Not checked yet", tone: "neutral", line: "Press Check again to look for it." };
}

/** "A", "A and B", "A, B and C" */
function joinAnd(items: string[]): string {
  if (items.length <= 1) return items.join("");
  return `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;
}

function formatSeen(ts: number | null | undefined): string {
  if (ts == null) return "Never seen";
  const d = new Date(ts * 1000);
  return Number.isNaN(d.getTime()) ? "Never seen" : `Last seen ${d.toLocaleString()}`;
}

function describeError(err: unknown): string {
  if (isApiError(err) && err.status === 401) return adminRequiredMessage();
  if (isApiError(err) && err.status === 403) {
    return "OpenVault only allows this on the computer it runs on. Open the console there.";
  }
  return "Could not check the other apps. Make sure OpenVault is running, then press Check again.";
}

export default function PeersPage() {
  const [data, setData] = useState<MeshPayload | null>(null);
  const [err, setErr] = useState("");
  const [checking, setChecking] = useState(true);
  const [deciding, setDeciding] = useState<string | null>(null);
  const [decideErr, setDecideErr] = useState("");
  // Only the newest check may write state; a slow older answer is dropped.
  const seq = useRef(0);

  const load = useCallback(async () => {
    const mine = ++seq.current;
    setChecking(true);
    try {
      const payload = await probeMesh();
      if (mine !== seq.current) return;
      setData(payload);
      setErr("");
    } catch (e) {
      if (mine !== seq.current) return;
      // Keep what is already on screen; just say the latest check failed.
      setErr(describeError(e));
    } finally {
      if (mine === seq.current) setChecking(false);
    }
  }, []);

  useEffect(() => {
    void load();
    return () => {
      // Drop the answer for this mount; the shared probe finishes on its own.
      seq.current += 1;
    };
  }, [load]);

  // After a decision, read the saved peers back with a plain GET. A probe
  // (POST /api/local/mesh, refresh_mesh) re-checks every app and writes over
  // the status just saved, so a Deny would show as Running again.
  const reread = useCallback(async () => {
    const mine = ++seq.current;
    try {
      const out = await apiGet<{ surfaces?: SavedPeer[] }>("/api/access/uptime");
      if (mine !== seq.current) return;
      setData((prev) => withSavedPeers(prev, out.surfaces ?? []));
    } catch {
      // The decide answer is already on screen; keep it.
    } finally {
      if (mine === seq.current) setChecking(false);
    }
  }, []);

  async function decideHandshake(hs: Handshake, approve: boolean) {
    setDeciding(hs.request_id);
    setDecideErr("");
    try {
      const out = await apiPost<{ handshake: Handshake; peer: Peer | null }>(
        `/api/local/handshake/${encodeURIComponent(hs.request_id)}/decide`,
        { approve, note: "" },
        { timeoutMs: LONG_TIMEOUT_MS },
      );
      setData((prev) => {
        if (!prev) return prev;
        const peers = { ...prev.mesh.peers };
        if (out.peer) peers[out.peer.kind] = out.peer;
        const handshakes = { ...(prev.mesh.handshakes ?? {}), [hs.request_id]: out.handshake };
        return { ...prev, mesh: { ...prev.mesh, peers, handshakes } };
      });
    } catch (e) {
      if (isNotFound(e)) {
        setDecideErr("That request is gone. It may have been answered already.");
        // No probe follows to clear it, so take it off the list here.
        setData((prev) => {
          if (!prev) return prev;
          const handshakes = { ...(prev.mesh.handshakes ?? {}) };
          delete handshakes[hs.request_id];
          return { ...prev, mesh: { ...prev.mesh, handshakes } };
        });
      } else if (isApiError(e) && (e.status === 401 || e.status === 403)) {
        setDecideErr(describeError(e));
      } else {
        setDecideErr("Could not save your answer. Make sure OpenVault is running, then try again.");
      }
    } finally {
      setDeciding(null);
    }
    void reread();
  }

  const pack = data?.connect_pack;

  const peers = useMemo(
    () => Object.entries(data?.mesh?.peers ?? {}).map(([key, peer]) => ({ key, ...peer })),
    [data],
  );

  const pendingHandshakes = useMemo(
    () =>
      Object.values(data?.mesh?.handshakes ?? {})
        .filter((hs) => hs.status === "pending")
        .sort((a, b) => (a.created_at ?? 0) - (b.created_at ?? 0)),
    [data],
  );

  const summary = useMemo(() => {
    let total = 0;
    let running = 0;
    let connected = 0;
    const notRunning: string[] = [];
    // Approved before, but not answering now.
    const offline: string[] = [];
    const notConnected: string[] = [];
    const blocked: string[] = [];
    for (const peer of peers) {
      if (peer.kind === "openvault" || isOptional(peer.kind, pack)) continue;
      total += 1;
      const up = peer.status === "online" || peer.status === "approved";
      const name = displayName(peer.kind, peer.name);
      if (up) running += 1;
      if (peer.status === "rejected") blocked.push(name);
      else if (peer.status === "pending_approve") notConnected.push(name);
      else if (!up) (peer.approved ? offline : notRunning).push(name);
      else if (!peer.approved) notConnected.push(name);
      if (up && peer.approved) connected += 1;
    }
    return { total, running, connected, notRunning, offline, notConnected, blocked };
  }, [peers, pack]);

  // perfect_local.ready stays true while an approved FreeIDE is offline, and
  // goes stale after a decision. All set means every app here is running and connected.
  const allSet = summary.total > 0 && summary.connected === summary.total;
  const autoConnect = data?.mesh?.auto_approve_loopback !== false;

  function nextStep(): string {
    if (allSet) return "Everything is connected.";
    const { notRunning, offline, notConnected, blocked } = summary;
    if (pendingHandshakes.length > 0) return "Approve the apps waiting below.";
    const toStart = [...offline, ...notRunning];
    if (toStart.length > 0) {
      const many = toStart.length > 1;
      // An app approved before connects again once it runs; a new one may need a yes here.
      if (autoConnect || notRunning.length === 0) {
        return `${joinAnd(toStart)} ${many ? "are" : "is"} not running. Start ${many ? "them" : "it"} on this computer and ${many ? "they connect by themselves" : "it connects by itself"}.`;
      }
      const approveWho = offline.length > 0 ? joinAnd(notRunning) : many ? "them" : "it";
      return `${joinAnd(toStart)} ${many ? "are" : "is"} not running. Start ${many ? "them" : "it"} on this computer, then approve ${approveWho} here.`;
    }
    if (notConnected.length > 0) {
      return `${joinAnd(notConnected)} ${notConnected.length > 1 ? "are" : "is"} running but not connected yet. Press Check again.`;
    }
    if (blocked.length > 0) {
      const them = blocked.length > 1 ? "them" : "it";
      return `You blocked ${joinAnd(blocked)}. To connect ${them}, restart ${them} on this computer.`;
    }
    return "Start Cortex and FreeIDE on this computer, then press Check again.";
  }
  const env = pack?.env ?? {};

  return (
    <PageContainer>
      <PageHeader
        title="Peers"
        description="Other apps on this computer that work with OpenVault, like Cortex and FreeIDE. See which ones are running and connected."
      />

      <div className="space-y-6">
        {err && (
          <WarningCallout
            tone="danger"
            title="Could not check the other apps"
            description={err}
            actions={
              !data ? (
                <Button size="sm" variant="outline" disabled={checking} onClick={() => void load()}>
                  {checking ? "Checking…" : "Check again"}
                </Button>
              ) : undefined
            }
          />
        )}

        {!data && checking && (
          <div data-glass className="rounded-2xl border border-border bg-card p-6">
            <div className="flex items-center gap-3">
              <RefreshCw aria-hidden className="size-4 shrink-0 animate-spin text-muted-foreground" />
              <p className="text-sm text-muted-foreground">
                Checking which apps are running. This can take up to 30 seconds.
              </p>
            </div>
          </div>
        )}

        {data && (
          <div data-glass className="rounded-2xl border border-border bg-card p-5">
            <div className="flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between">
              <div className="min-w-0 space-y-1.5">
                <div className="flex flex-wrap items-center gap-2">
                  <h2 className="text-base font-semibold text-foreground">Local setup</h2>
                  {summary.total > 0 && (
                    <StatusBadge tone={allSet ? "success" : "warning"}>
                      {allSet ? "All set" : "Needs attention"}
                    </StatusBadge>
                  )}
                </div>
                <p className="text-sm text-foreground">
                  {summary.total === 0
                    ? "No other apps found yet."
                    : `${summary.running} of ${summary.total} apps running, ${summary.connected} connected.`}
                </p>
                <p className="text-sm text-muted-foreground">{nextStep()}</p>
              </div>
              <Button
                onClick={() => void load()}
                disabled={checking || deciding !== null}
                className="shrink-0 self-start"
              >
                <RefreshCw className={cn("size-3.5", checking && "animate-spin")} />
                {checking ? "Checking…" : "Check again"}
              </Button>
            </div>
          </div>
        )}

        {data && (pendingHandshakes.length > 0 || decideErr) && (
          <div data-glass className="rounded-2xl border border-warning-border bg-card p-5">
            <h2 className="text-base font-semibold text-foreground">Waiting for approval</h2>
            <p className="mt-1 text-sm text-muted-foreground">
              These apps asked to connect to OpenVault. Approve only apps you started yourself.
            </p>
            {decideErr && (
              <WarningCallout
                tone="danger"
                title="Your answer was not saved"
                description={decideErr}
                className="mt-4"
              />
            )}
            {pendingHandshakes.length > 0 && (
              <ul className="mt-4 space-y-3">
                {pendingHandshakes.map((hs) => {
                  const busy = deciding === hs.request_id;
                  return (
                    <li
                      key={hs.request_id}
                      className="flex flex-col gap-3 rounded-xl border border-border bg-background/40 p-4 sm:flex-row sm:items-center sm:justify-between"
                    >
                      <div className="min-w-0">
                        <p className="text-sm font-semibold text-foreground">
                          {displayName(hs.peer_kind, hs.name)}
                        </p>
                        {hs.name && hs.name !== displayName(hs.peer_kind, hs.name) && (
                          <p className="break-words text-xs text-muted-foreground">{hs.name}</p>
                        )}
                      </div>
                      <div className="flex shrink-0 flex-wrap gap-2">
                        {/* A check running now would save its older copy over this answer. */}
                        <Button
                          size="sm"
                          disabled={deciding !== null || checking}
                          onClick={() => void decideHandshake(hs, true)}
                        >
                          {busy ? "Saving…" : "Approve"}
                        </Button>
                        <Button
                          size="sm"
                          variant="outline"
                          disabled={deciding !== null || checking}
                          onClick={() => void decideHandshake(hs, false)}
                        >
                          Deny
                        </Button>
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        )}

        {data && peers.length === 0 && (
          <div data-glass className="rounded-2xl border border-border bg-card p-6 text-center">
            <p className="text-sm font-medium text-foreground">No other apps found</p>
            <p className="mt-1 text-sm text-muted-foreground">
              Start Cortex or FreeIDE on this computer, then press Check again.
            </p>
          </div>
        )}

        {data && peers.length > 0 && (
          <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
            {peers.map((peer) => {
              const optional = isOptional(peer.kind, pack);
              const hasPending = pendingHandshakes.some((hs) => hs.peer_kind === peer.kind);
              const view = describePeer(peer, optional, hasPending);
              return (
                <div
                  key={peer.key}
                  data-glass
                  className="flex flex-col rounded-2xl border border-border bg-card p-5"
                >
                  <div className="flex items-start justify-between gap-2">
                    <h3 className="min-w-0 break-words text-sm font-semibold text-foreground">
                      {displayName(peer.kind, peer.name)}
                    </h3>
                    <StatusBadge tone={view.tone}>{view.label}</StatusBadge>
                  </div>
                  <p className="mt-2 text-sm text-muted-foreground">{view.line}</p>
                  {peer.kind !== "openvault" && (
                    <p className="mt-1 text-xs text-muted-foreground">{formatSeen(peer.last_seen)}</p>
                  )}
                  <details className="mt-3 text-xs text-muted-foreground">
                    <summary className="cursor-pointer select-none font-medium text-foreground/80 hover:text-foreground">
                      Technical details
                    </summary>
                    <dl className="mt-2 grid grid-cols-[max-content_1fr] gap-x-3 gap-y-1">
                      <dt>Name</dt>
                      <dd className="min-w-0 break-words text-foreground">{peer.name}</dd>
                      <dt>Address</dt>
                      <dd className="min-w-0 break-all font-mono text-foreground">{peer.base_url}</dd>
                      {peer.detail && (
                        <>
                          <dt>Last check</dt>
                          <dd className="min-w-0 break-words font-mono text-foreground">
                            {peer.detail}
                          </dd>
                        </>
                      )}
                    </dl>
                  </details>
                </div>
              );
            })}
          </div>
        )}

        {data && Object.keys(env).length > 0 && (
          <details
            data-glass
            className="rounded-2xl border border-border bg-card px-5 py-4 text-sm text-muted-foreground"
          >
            <summary className="cursor-pointer select-none font-medium text-foreground/80 hover:text-foreground">
              Addresses other apps use
            </summary>
            <p className="mt-3 text-xs">
              Cortex and FreeIDE read these settings to find each other on this computer.
            </p>
            <dl className="mt-3 grid gap-3 text-xs sm:grid-cols-2">
              {Object.entries(env).map(([key, value]) => (
                <div key={key} className="min-w-0">
                  <dt className="font-mono">{key}</dt>
                  <dd className="break-all font-mono font-medium text-foreground">{value}</dd>
                </div>
              ))}
            </dl>
          </details>
        )}
      </div>
    </PageContainer>
  );
}
