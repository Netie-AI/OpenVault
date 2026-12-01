"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { RefreshCw } from "lucide-react";
import { apiGet, apiPost, isApiError, isNotFound, LONG_TIMEOUT_MS } from "@/lib/api/client";
import { adminRequiredMessage } from "@/keys/errors";
import { AdminRequiredNotice } from "@/components/shared/AdminRequiredNotice";
import { TechnicalDetails } from "@/components/shared/TechnicalDetails";
import { Button } from "@/components/ui/button";
import { PageContainer } from "@/components/ui/PageContainer";
import { PageHeader } from "@/components/ui/PageHeader";
import { StatusBadge, type StatusTone } from "@/components/ui/StatusBadge";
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

type PeerView = { label: string; tone: StatusTone; line: string };

function describePeer(peer: Peer, optional: boolean, hasPendingHandshake: boolean): PeerView {
  if (peer.kind === "openvault") {
    return { label: "Running", tone: "success", line: "The app you are using now." };
  }
  const running = peer.status === "online" || peer.status === "approved";
  if (peer.status === "rejected") {
    return { label: "Blocked", tone: "danger", line: "You denied this app." };
  }
  // A refresh re-probes an announced peer back to online/offline, so the
  // open handshake, not the status, is what says it is waiting.
  if (hasPendingHandshake && !peer.approved) {
    return { label: "Waiting", tone: "warning", line: "Approve or deny it above." };
  }
  if (peer.status === "pending_approve") {
    return { label: "Waiting", tone: "warning", line: "Press Check to see the request." };
  }
  if (running && peer.approved) {
    return { label: "Connected", tone: "success", line: "Running and connected." };
  }
  if (running) {
    return { label: "Not connected", tone: "warning", line: "Running, not connected yet." };
  }
  if (peer.status === "offline") {
    if (optional) {
      return { label: "Optional", tone: "neutral", line: "Not needed for everyday use." };
    }
    return { label: "Not running", tone: "warning", line: "Start it on this computer." };
  }
  return { label: "Not checked", tone: "neutral", line: "Press Check to look for it." };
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

function isSignIn(err: unknown): boolean {
  return isApiError(err) && err.status === 401;
}

function describeError(err: unknown): string {
  if (isSignIn(err)) return adminRequiredMessage();
  if (isApiError(err) && err.status === 403) {
    return "This only works on the computer running OpenVault. Open the console there.";
  }
  return "Could not reach OpenVault. Check that it is running, then press Check.";
}

type Deciding = { id: string; approve: boolean };

export default function PeersPage() {
  const [data, setData] = useState<MeshPayload | null>(null);
  const [err, setErr] = useState("");
  const [signIn, setSignIn] = useState(false);
  const [checking, setChecking] = useState(true);
  const [deciding, setDeciding] = useState<Deciding | null>(null);
  const [decideErr, setDecideErr] = useState("");
  const [decided, setDecided] = useState("");
  // Only the newest check may write state; a slow older answer is dropped.
  const seq = useRef(0);

  const load = useCallback(async () => {
    const mine = ++seq.current;
    setChecking(true);
    setDecided("");
    try {
      const payload = await probeMesh();
      if (mine !== seq.current) return;
      setData(payload);
      setErr("");
      setSignIn(false);
    } catch (e) {
      if (mine !== seq.current) return;
      // Keep what is already on screen; just say the latest check failed.
      setErr(describeError(e));
      setSignIn(isSignIn(e));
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
    const name = displayName(hs.peer_kind, hs.name);
    setDeciding({ id: hs.request_id, approve });
    setDecideErr("");
    setDecided("");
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
      setDecided(approve ? `${name} approved.` : `${name} denied.`);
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
        if (isSignIn(e)) setSignIn(true);
      } else {
        setDecideErr("Your answer was not saved. Check that OpenVault is running, then try again.");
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
      if (peer.status === "rejected") blocked.push(name);
      else if (peer.status === "pending_approve") notConnected.push(name);
      else if (!up) (peer.approved ? offline : notRunning).push(name);
      else if (!peer.approved) notConnected.push(name);
      if (up && peer.approved) connected += 1;
    }
    return { total, connected, notRunning, offline, notConnected, blocked };
  }, [peers, pack]);

  // perfect_local.ready stays true while an approved FreeIDE is offline, and
  // goes stale after a decision. All set means every app here is running and connected.
  const allSet = summary.total > 0 && summary.connected === summary.total;
  const autoConnect = data?.mesh?.auto_approve_loopback !== false;

  function nextStep(): string {
    if (allSet) return "Everything is connected.";
    const { notRunning, offline, notConnected, blocked } = summary;
    if (pendingHandshakes.length > 0) return "Approve or deny the apps waiting above.";
    const toStart = [...offline, ...notRunning];
    if (toStart.length > 0) {
      const many = toStart.length > 1;
      // An app approved before connects again once it runs; a new one may need a yes here.
      if (autoConnect || notRunning.length === 0) {
        return `Start ${joinAnd(toStart)} on this computer. ${many ? "They connect by themselves." : "It connects by itself."}`;
      }
      const approveWho = offline.length > 0 ? joinAnd(notRunning) : many ? "them" : "it";
      return `Start ${joinAnd(toStart)} on this computer, then approve ${approveWho} here.`;
    }
    if (notConnected.length > 0) {
      return `${joinAnd(notConnected)} ${notConnected.length > 1 ? "are" : "is"} not connected yet. Press Check.`;
    }
    if (blocked.length > 0) {
      const them = blocked.length > 1 ? "them" : "it";
      return `You denied ${joinAnd(blocked)}. Restart ${them} to ask again.`;
    }
    return "Start Cortex or FreeIDE on this computer, then press Check.";
  }

  const env = pack?.env ?? {};
  const busyDeciding = deciding !== null;

  return (
    <PageContainer>
      <PageHeader
        title="Connections"
        description="Apps on this computer that work with OpenVault."
        actions={
          <Button onClick={() => void load()} disabled={checking || busyDeciding}>
            <RefreshCw aria-hidden className={cn("size-3.5", checking && "animate-spin")} />
            {checking ? "Checking..." : "Check"}
          </Button>
        }
      />

      <div className="space-y-6">
        {signIn ? (
          <AdminRequiredNotice
            title="Sign in to check your apps"
            message={adminRequiredMessage()}
            onSignedIn={() => {
              setSignIn(false);
              setErr("");
              setDecideErr("");
              void load();
            }}
          />
        ) : err ? (
          <WarningCallout tone="danger" title="Check failed" description={err} />
        ) : null}

        {!data && checking && (
          <p
            role="status"
            aria-live="polite"
            className="flex items-center gap-2 text-sm text-muted-foreground"
          >
            <RefreshCw aria-hidden className="size-4 shrink-0 animate-spin" />
            Checking your apps. This can take 30 seconds.
          </p>
        )}

        {data && (pendingHandshakes.length > 0 || (decideErr && !signIn) || decided) && (
          <section
            data-glass
            aria-label={pendingHandshakes.length > 0 ? undefined : "Approvals"}
            aria-labelledby={pendingHandshakes.length > 0 ? "approve-title" : undefined}
            className={cn(
              "rounded-2xl border bg-card p-4 sm:p-5",
              pendingHandshakes.length > 0 ? "border-warning-border" : "border-border",
            )}
          >
            {/* Kept mounted after the last answer so the result line below is still read out. */}
            {pendingHandshakes.length > 0 ? (
              <>
                <h2 id="approve-title" className="text-base font-semibold text-foreground">
                  Waiting for approval
                </h2>
                <p className="mt-1 text-sm text-muted-foreground">
                  Approve only apps you started yourself.
                </p>
              </>
            ) : null}
            <div
              aria-live="polite"
              className={pendingHandshakes.length > 0 ? undefined : "[&>p:first-child]:mt-0"}
            >
              {decided && <p className="mt-3 text-sm text-success">{decided}</p>}
              {decideErr && !signIn && <p className="mt-3 text-sm text-danger">{decideErr}</p>}
              {checking && pendingHandshakes.length > 0 && (
                <p className="mt-3 text-sm text-muted-foreground">Wait for the check to finish.</p>
              )}
            </div>
            {pendingHandshakes.length > 0 ? (
              <ul className="mt-3 divide-y divide-border">
                {pendingHandshakes.map((hs) => {
                  const mine = deciding?.id === hs.request_id;
                  const name = displayName(hs.peer_kind, hs.name);
                  // A check running now would save its older copy over this answer.
                  const disabled = busyDeciding || checking;
                  return (
                    <li
                      key={hs.request_id}
                      className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2 py-3 last:pb-0"
                    >
                      <div className="min-w-0 flex-[1_1_10rem]">
                        {/* Not truncated: the full name is what you approve. */}
                        <p className="break-words text-sm font-medium text-foreground">{name}</p>
                        {hs.name && hs.name !== name && (
                          <p className="break-words text-xs text-muted-foreground">{hs.name}</p>
                        )}
                        {hs.base_url && (
                          <p className="break-all font-mono text-sm text-foreground">{hs.base_url}</p>
                        )}
                      </div>
                      <div className="flex shrink-0 gap-2">
                        <Button
                          size="sm"
                          variant="outline"
                          disabled={disabled}
                          onClick={() => void decideHandshake(hs, true)}
                        >
                          {mine && deciding?.approve ? "Approving..." : "Approve"}
                        </Button>
                        <Button
                          size="sm"
                          variant="ghost"
                          disabled={disabled}
                          onClick={() => void decideHandshake(hs, false)}
                        >
                          {mine && !deciding?.approve ? "Denying..." : "Deny"}
                        </Button>
                      </div>
                    </li>
                  );
                })}
              </ul>
            ) : null}
          </section>
        )}

        {data && (
          <section
            data-glass
            aria-labelledby="apps-title"
            className="rounded-2xl border border-border bg-card p-4 sm:p-5"
          >
            {/* The count says it; the next-step line below says what to do. */}
            <h2 id="apps-title" className="text-base font-semibold text-foreground">
              {summary.total === 0
                ? "No other apps found"
                : `${summary.connected} of ${summary.total} apps connected`}
            </h2>
            <p aria-live="polite" className="mt-1 text-sm text-muted-foreground">
              {nextStep()}
            </p>

            {peers.length > 0 && (
              <ul className="mt-4 divide-y divide-border">
                {peers.map((peer) => {
                  const optional = isOptional(peer.kind, pack);
                  const hasPending = pendingHandshakes.some((hs) => hs.peer_kind === peer.kind);
                  const view = describePeer(peer, optional, hasPending);
                  return (
                    <li key={peer.key} className="flex items-start justify-between gap-3 py-3 last:pb-0">
                      <div className="min-w-0">
                        <h3 className="truncate text-sm font-medium text-foreground">
                          {displayName(peer.kind, peer.name)}
                        </h3>
                        <p className="text-sm text-muted-foreground">{view.line}</p>
                      </div>
                      <StatusBadge tone={view.tone}>{view.label}</StatusBadge>
                    </li>
                  );
                })}
              </ul>
            )}
          </section>
        )}

        {/* One collapsed block for every app's address, last check and the shared settings. */}
        {data && (peers.length > 0 || Object.keys(env).length > 0) && (
          <TechnicalDetails>
            {peers.map((peer) => (
              <TechnicalDetails
                key={peer.key}
                defaultOpen
                summary={displayName(peer.kind, peer.name)}
                rows={[
                  ["Name", peer.name],
                  ["Address", peer.base_url],
                  ["Last seen", peer.kind === "openvault" ? null : formatSeen(peer.last_seen)],
                  ["Last check", peer.detail],
                ]}
              />
            ))}
            <TechnicalDetails
              defaultOpen
              summary="Settings other apps use"
              rows={Object.entries(env).map(([key, value]) => [key, value] as const)}
            />
          </TechnicalDetails>
        )}
      </div>
    </PageContainer>
  );
}
