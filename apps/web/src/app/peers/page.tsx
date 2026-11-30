"use client";

/**
 * Peers -- the local mesh: OpenVault, Cortex, FreeIDE and the optional auth
 * console on this machine. Every load re-probes each peer, so an offline peer
 * can make one load take ~20s.
 */

import { useCallback, useEffect, useMemo, useState } from "react";
import { Check, Copy, Network, RefreshCw, ShieldAlert, ShieldCheck } from "lucide-react";
import { apiPost, apiPut, isApiError, LONG_TIMEOUT_MS } from "@/lib/api/client";
import { Button } from "@/components/ui/button";
import { PageContainer } from "@/components/ui/PageContainer";
import { PageHeader } from "@/components/ui/PageHeader";
import {
  EmptyState,
  Notice,
  Panel,
  PanelRow,
  StatusBadge,
  StatusBar,
  type Tone,
} from "@/components/ui/Panel";
import { Switch } from "@/components/ui/Switch";
import { AdminAccessBar } from "@/app/keys/AdminAccessBar";
import {
  deniedAdmin,
  friendlyError,
  useAdminRetry,
  wasAborted,
} from "@/app/system/consoleErrors";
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
  perfect_local?: PerfectLocal;
};

/** POST /api/local/mesh sends perfect_local at the top; /refresh and PUT /config only inside connect_pack. */
type MeshPayload = {
  mesh: MeshState;
  connect_pack: ConnectPack;
  perfect_local?: PerfectLocal;
};

type DecideResponse = { handshake?: Handshake; peer?: Peer | null };

/** The auth console is a sandbox (DR-0015); it being down is not a problem. */
const OPTIONAL_PEERS = new Set(["rust_console"]);

const ENV_LABELS: Record<string, string> = {
  OPENVAULT_URL: "OpenVault",
  CORTEX_URL: "Cortex",
  OPENIDE_URL: "FreeIDE",
  OPENVAULT_RUST_URL: "Auth console",
};

function peerBadge(peer: Peer): { label: string; tone: Tone } {
  switch (peer.status) {
    case "online":
    case "approved":
      return { label: "Online", tone: "ok" };
    case "offline":
      return { label: "Offline", tone: OPTIONAL_PEERS.has(peer.kind) ? "neutral" : "error" };
    case "pending_approve":
      return { label: "Waiting for approval", tone: "warn" };
    case "rejected":
      return { label: "Rejected", tone: "error" };
    default:
      return { label: "Not checked", tone: "neutral" };
  }
}

function formatSeen(ts: number | null | undefined, now: number): string {
  if (ts == null) return "never";
  const ms = ts * 1000;
  if (Number.isNaN(ms)) return "never";
  const sec = Math.round((now - ms) / 1000);
  if (sec < 60) return "just now";
  if (sec < 3600) return `${Math.floor(sec / 60)} min ago`;
  return new Date(ms).toLocaleString();
}

function peerSentence(peer: Peer, now: number): string {
  if (peer.kind === "openvault") return "This console.";
  switch (peer.status) {
    case "online":
    case "approved":
      return `Answering. Last seen ${formatSeen(peer.last_seen, now)}.`;
    case "offline":
      return OPTIONAL_PEERS.has(peer.kind)
        ? "Not running. Optional."
        : "Not answering. Start it on this machine, then Refresh.";
    case "pending_approve":
      return "Asked to join. Approve or deny it below.";
    case "rejected":
      return "You denied this app. It cannot use the vault.";
    default:
      return "Not checked yet.";
  }
}

function missingSentence(item: string, peers: Record<string, Peer>): string {
  const [key, why] = item.split(":");
  const name = peers[key]?.name ?? key;
  if (why === "not_approved") return `${name} has not joined yet`;
  if (why === "offline") return `${name} is offline`;
  return `${name}: ${why ?? "not ready"}`;
}

function withPerfect(payload: MeshPayload): MeshPayload {
  return { ...payload, perfect_local: payload.perfect_local ?? payload.connect_pack?.perfect_local };
}

export default function PeersPage() {
  const [data, setData] = useState<MeshPayload | null>(null);
  const [err, setErr] = useState("");
  const [loading, setLoading] = useState(true);
  const [now, setNow] = useState(() => Date.now());
  const [decideBusy, setDecideBusy] = useState<{ id: string; approve: boolean } | null>(null);
  const [decideMsg, setDecideMsg] = useState<{ tone: Tone; text: string } | null>(null);
  const [configBusy, setConfigBusy] = useState(false);
  const [configMsg, setConfigMsg] = useState<{ tone: Tone; text: string } | null>(null);
  const [copied, setCopied] = useState(false);
  const [copyErr, setCopyErr] = useState("");
  const { needsAdmin, requestAdmin, onAdminSaved, dismissAdmin } = useAdminRetry();

  const load = useCallback(
    async (refresh = false, signal?: AbortSignal): Promise<void> => {
      setErr("");
      setLoading(true);
      try {
        // Both routes re-probe every peer; refresh is the explicit "probe now" path.
        const payload = await apiPost<MeshPayload>(
          refresh ? "/api/local/mesh/refresh" : "/api/local/mesh",
          undefined,
          { timeoutMs: LONG_TIMEOUT_MS, signal },
        );
        setData(withPerfect(payload));
        setNow(Date.now());
      } catch (e) {
        if (wasAborted(e)) return;
        if (deniedAdmin(e)) requestAdmin(() => void load(refresh));
        setErr(friendlyError(e, "Checking peers"));
      } finally {
        if (!signal?.aborted) setLoading(false);
      }
    },
    [requestAdmin],
  );

  useEffect(() => {
    const ac = new AbortController();
    void load(false, ac.signal);
    return () => ac.abort();
  }, [load]);

  useEffect(() => {
    if (!copied) return;
    const t = window.setTimeout(() => setCopied(false), 2000);
    return () => window.clearTimeout(t);
  }, [copied]);

  const peerMap = useMemo(() => data?.mesh?.peers ?? {}, [data]);

  const peers = useMemo(
    () => Object.entries(peerMap).map(([key, peer]) => ({ key, ...peer })),
    [peerMap],
  );

  const pending = useMemo(
    () => Object.values(data?.mesh?.handshakes ?? {}).filter((h) => h.status === "pending"),
    [data],
  );

  const summary = useMemo(() => {
    let online = 0;
    let approved = 0;
    for (const peer of peers) {
      if (peer.approved) approved += 1;
      if (peer.status === "online" || peer.status === "approved") online += 1;
    }
    return { online, approved, total: peers.length };
  }, [peers]);

  async function decide(hs: Handshake, approve: boolean) {
    setDecideBusy({ id: hs.request_id, approve });
    setDecideMsg(null);
    try {
      const res = await apiPost<DecideResponse>(
        `/api/local/handshake/${encodeURIComponent(hs.request_id)}/decide`,
        { approve },
        { timeoutMs: LONG_TIMEOUT_MS },
      );
      setData((prev) => {
        if (!prev) return prev;
        const handshakes = { ...(prev.mesh.handshakes ?? {}) };
        if (res.handshake) handshakes[hs.request_id] = res.handshake;
        const peersNext = { ...prev.mesh.peers };
        if (res.peer) peersNext[hs.peer_kind] = res.peer;
        return { ...prev, mesh: { ...prev.mesh, handshakes, peers: peersNext } };
      });
      setDecideMsg({
        tone: "ok",
        text: approve ? `${hs.name} approved.` : `${hs.name} denied. It cannot use the vault.`,
      });
      void load();
    } catch (e) {
      if (deniedAdmin(e)) requestAdmin(() => void decide(hs, approve));
      setDecideMsg({
        tone: "error",
        text:
          isApiError(e) && e.status === 404
            ? "That request is gone. Press Refresh to see the current list."
            : friendlyError(e, approve ? "Approving" : "Denying"),
      });
    } finally {
      setDecideBusy(null);
    }
  }

  async function setAutoApprove(next: boolean) {
    setConfigBusy(true);
    setConfigMsg({ tone: "neutral", text: "Saving and re-checking peers..." });
    try {
      const payload = await apiPut<MeshPayload>(
        "/api/local/mesh/config",
        { auto_approve_loopback: next },
        { timeoutMs: LONG_TIMEOUT_MS },
      );
      setData(withPerfect(payload));
      setNow(Date.now());
      setConfigMsg({
        tone: "ok",
        text: next
          ? "Apps on this machine now join without asking."
          : "New apps now wait for you to approve them.",
      });
    } catch (e) {
      if (deniedAdmin(e)) requestAdmin(() => void setAutoApprove(next));
      setConfigMsg({ tone: "error", text: friendlyError(e, "Saving the setting") });
    } finally {
      setConfigBusy(false);
    }
  }

  async function copyEnv() {
    const env = data?.connect_pack?.env;
    if (!env) return;
    const text = Object.entries(env)
      .map(([k, v]) => `${k}=${v}`)
      .join("\n");
    try {
      await navigator.clipboard.writeText(text);
      setCopyErr("");
      setCopied(true);
    } catch {
      setCopied(false);
      setCopyErr("Could not copy. Select the values and copy them by hand.");
    }
  }

  const perfect = data?.perfect_local;
  const autoApprove = data?.mesh?.auto_approve_loopback !== false;
  const env = data?.connect_pack?.env;

  return (
    <PageContainer>
      <PageHeader
        title="Peers"
        description="Apps on this machine that share the vault: Cortex, FreeIDE and the auth console."
        actions={
          <Button variant="outline" size="sm" onClick={() => void load(true)} disabled={loading}>
            <RefreshCw className={cn(loading && "animate-spin")} />
            {loading ? "Checking..." : "Refresh"}
          </Button>
        }
      />

      {needsAdmin ? (
        <div className="max-w-4xl">
          <AdminAccessBar onSaved={onAdminSaved} onDismiss={dismissAdmin} />
        </div>
      ) : null}

      <div className="max-w-4xl space-y-6">

        {err ? (
          <StatusBar
            tone="error"
            icon={<ShieldAlert />}
            title="Could not check peers"
            detail={err}
            actions={
              <Button size="sm" variant="outline" disabled={loading} onClick={() => void load(true)}>
                Try again
              </Button>
            }
          />
        ) : null}

        {perfect ? (
          <StatusBar
            tone={perfect.ready ? "ok" : "warn"}
            icon={perfect.ready ? <ShieldCheck /> : <Network />}
            title={perfect.ready ? "Local mesh ready" : "Local mesh not ready"}
            detail={
              perfect.ready
                ? "OpenVault, Cortex and FreeIDE are approved and can reach each other."
                : perfect.missing?.length
                  ? `${perfect.missing.map((m) => missingSentence(m, peerMap)).join(". ")}. Start the missing apps on this machine.`
                  : perfect.message
            }
          />
        ) : null}

        <Panel
          title="Peers"
          description={
            data
              ? `${summary.online} of ${summary.total} online · ${summary.approved} approved`
              : "Each app OpenVault knows about on this machine."
          }
          flush
          testId="peers-list"
        >
          {!data && loading ? (
            <div className="p-6">
              <EmptyState
                icon={<RefreshCw className="animate-spin" />}
                title="Checking peers..."
                description="This can take up to 20 seconds when a peer is offline."
              />
            </div>
          ) : peers.length === 0 ? (
            <div className="p-6">
              <EmptyState
                icon={<Network />}
                title="No peers yet"
                description={
                  err
                    ? "Peers show up here once OpenVault answers."
                    : "Start Cortex or FreeIDE on this machine and they will join here."
                }
              />
            </div>
          ) : (
            peers.map((peer) => {
              const badge = peerBadge(peer);
              return (
                <PanelRow
                  key={peer.key}
                  label={
                    <span className="flex flex-wrap items-center gap-2">
                      {peer.name}
                      {OPTIONAL_PEERS.has(peer.kind) ? <StatusBadge>Optional</StatusBadge> : null}
                    </span>
                  }
                  description={
                    <>
                      <span className="block">{peerSentence(peer, now)}</span>
                      <code className="mt-0.5 block break-all font-mono text-[11px]">
                        {peer.base_url}
                        {peer.detail && peer.detail !== "self" ? ` · ${peer.detail}` : ""}
                      </code>
                    </>
                  }
                >
                  <StatusBadge tone={badge.tone}>{badge.label}</StatusBadge>
                  <StatusBadge tone={peer.approved ? "info" : "neutral"}>
                    {peer.approved ? "Approved" : "Not approved"}
                  </StatusBadge>
                </PanelRow>
              );
            })
          )}
        </Panel>

        {pending.length > 0 || decideMsg ? (
          <Panel
            title="Waiting for approval"
            description="These apps asked to join. Approve only apps you started yourself."
            flush
            testId="peers-pending"
          >
            {pending.map((hs) => (
              <PanelRow
                key={hs.request_id}
                label={hs.name}
                description={
                  <code className="break-all font-mono text-[11px]">
                    {hs.base_url}
                    {hs.capabilities?.length ? ` · ${hs.capabilities.join(", ")}` : ""}
                  </code>
                }
              >
                <Button
                  size="sm"
                  variant="outline"
                  disabled={decideBusy !== null}
                  onClick={() => void decide(hs, false)}
                >
                  {decideBusy?.id === hs.request_id && !decideBusy.approve ? "Denying..." : "Deny"}
                </Button>
                <Button size="sm" disabled={decideBusy !== null} onClick={() => void decide(hs, true)}>
                  {decideBusy?.id === hs.request_id && decideBusy.approve ? "Approving..." : "Approve"}
                </Button>
              </PanelRow>
            ))}
            {pending.length === 0 ? (
              <div className="px-6 py-4 text-sm text-muted-foreground">Nothing is waiting.</div>
            ) : null}
            {decideMsg ? (
              <div className="px-6 py-3">
                <Notice tone={decideMsg.tone}>{decideMsg.text}</Notice>
              </div>
            ) : null}
          </Panel>
        ) : null}

        <Panel title="Settings" flush>
          <PanelRow
            label="Auto-approve apps on this machine"
            description={
              <>
                <span className="block">
                  When on, a local app that answers joins without asking. Turn off to approve each one
                  yourself.
                </span>
                {configMsg ? (
                  <Notice tone={configMsg.tone} className="mt-1">
                    {configMsg.text}
                  </Notice>
                ) : null}
              </>
            }
          >
            <Switch
              checked={autoApprove}
              disabled={!data || configBusy}
              onChange={(next) => void setAutoApprove(next)}
              ariaLabel="Auto-approve apps on this machine"
            />
          </PanelRow>
        </Panel>

        {env && Object.keys(env).length > 0 ? (
          <Panel
            title="Connection settings"
            description="Point other apps at these addresses. Paste them into that app's environment."
            flush
            actions={
              <Button variant="outline" size="sm" onClick={() => void copyEnv()}>
                {copied ? <Check /> : <Copy />}
                {copied ? "Copied" : "Copy all"}
              </Button>
            }
          >
            {copyErr ? (
              <div className="px-6 py-3">
                <Notice tone="error">{copyErr}</Notice>
              </div>
            ) : null}
            {Object.entries(env).map(([key, value]) => (
              <PanelRow
                key={key}
                label={ENV_LABELS[key] ?? key}
                description={<code className="font-mono text-[11px]">{key}</code>}
              >
                <code className="break-all font-mono text-xs text-foreground">{value}</code>
              </PanelRow>
            ))}
          </Panel>
        ) : null}
      </div>
    </PageContainer>
  );
}
