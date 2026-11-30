"use client";

/**
 * Control -- the SYSTEM control plane: bind policy, account plans
 * (unlock / seats / lock) and what this hardware lets OpenVault control.
 * Loopback-only API. Not the Marketing netie.ai /rates page. Usage $/unit
 * stays NEEDS-YOU (DR-0013).
 */

import { useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { Cpu, Globe, Lock, RefreshCw, ShieldCheck, ShieldAlert, Users } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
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
import { apiGet, apiPost, isApiError } from "@/lib/api/client";
import { AdminAccessBar } from "@/app/keys/AdminAccessBar";
import { deniedAdmin, friendlyError, useAdminRetry, wasAborted } from "./consoleErrors";

type Bind = {
  public_bind_allowed?: boolean;
  default_host?: string;
  custody_port?: number;
  internal_writers_url?: string;
  jwks_uri?: string;
  jwks_url?: string;
  jwks_alt?: string;
  root_uri?: string;
  mint_loopback_only?: boolean;
  live_key_id?: string | null;
  live_key_id_env?: string;
  live_key_secret_manager?: string;
  escape_hatch_env?: string;
  services_allow_env?: string;
};

type Plan = {
  id: string;
  display_name: string;
  family?: string;
  display_usd?: number;
  display_usd_prefix?: string;
  display_usd_sign?: string;
  seat_usd?: number;
  seat_usd_sign?: string;
  usage_credit_discount_pct?: number;
};

type Catalog = {
  public_rate_page?: boolean;
  usage?: { unit_status?: string; priced?: boolean };
  plans?: Record<string, Plan>;
  bind?: Bind;
};

type Account = {
  id: string;
  display_name: string;
  email?: string;
  status?: string;
};

type Entitlement = {
  account_id: string;
  plan_id: string | null;
  unlocked: boolean;
  seats: number;
  family: string | null;
  monthly_display_usd_sign: string | null;
};

type Capabilities = {
  platform?: string;
  gpu_status_read?: boolean;
  gpu_status_detail?: string;
  gpu_power_write?: boolean;
  gpu_power_detail?: string;
  cpu_hint?: boolean;
  cpu_hint_detail?: string;
  fan_write?: boolean;
  fan_detail?: string;
};

type GpuDevice = {
  index: number;
  name: string;
  util_gpu_pct: number;
  mem_used_mb: number;
  mem_total_mb: number;
  temp_c: number | null;
};

type ControlActionResponse = {
  result?: { ok?: boolean; error?: string; devices?: GpuDevice[] };
};

type EntitlementResponse = { entitlement?: Entitlement };

const SELECT =
  "h-8 max-w-full rounded-lg border border-input bg-background px-2.5 text-xs text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 disabled:opacity-50";
const MONO = "font-mono text-xs text-muted-foreground break-all";

function planPrice(plan: Plan): string {
  const base = plan.display_usd_sign ?? (plan.display_usd != null ? `$${plan.display_usd}` : "");
  if (plan.family === "team" && plan.seat_usd) {
    return `${base} + ${plan.seat_usd_sign ?? `$${plan.seat_usd}`}/seat`;
  }
  return base;
}

function familyLabel(family: string | undefined | null): string {
  if (family === "team") return "Team";
  if (family === "individual") return "Individual";
  return family ? family.charAt(0).toUpperCase() + family.slice(1) : "";
}

function formatGb(mb: number): string {
  return (mb / 1024).toFixed(1);
}

export default function SystemPage() {
  const [loading, setLoading] = useState(true);
  const [catalog, setCatalog] = useState<Catalog | null>(null);
  const [bind, setBind] = useState<Bind | null>(null);
  const [planeErr, setPlaneErr] = useState("");
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [entitlements, setEntitlements] = useState<Record<string, Entitlement>>({});
  const [accountsErr, setAccountsErr] = useState("");
  const [caps, setCaps] = useState<Capabilities | null>(null);
  const [capsErr, setCapsErr] = useState("");
  const [gpu, setGpu] = useState<GpuDevice[] | null>(null);
  const [gpuBusy, setGpuBusy] = useState(false);
  const [gpuMsg, setGpuMsg] = useState<{ tone: Tone; text: string } | null>(null);
  const { needsAdmin, requestAdmin, onAdminSaved, dismissAdmin } = useAdminRetry();

  const load = useCallback(
    async (signal?: AbortSignal): Promise<void> => {
      setLoading(true);
      setPlaneErr("");
      setAccountsErr("");
      setCapsErr("");
      const [cat, b, acc, cap] = await Promise.allSettled([
        apiGet<Catalog>("/api/system/catalog", { signal }),
        apiGet<Bind>("/api/system/bind", { signal }),
        apiGet<{ accounts?: Account[] }>("/api/accounts", { signal }),
        apiGet<Capabilities>("/api/control/capabilities", { signal }),
      ]);
      if (signal?.aborted) return;

      let wantsAdmin = false;
      if (cat.status === "fulfilled") setCatalog(cat.value);
      if (b.status === "fulfilled") setBind(b.value);
      else if (cat.status === "fulfilled") setBind(cat.value.bind ?? null);
      const planeFail = cat.status === "rejected" ? cat.reason : b.status === "rejected" ? b.reason : null;
      if (planeFail && !wasAborted(planeFail)) {
        wantsAdmin ||= deniedAdmin(planeFail);
        setPlaneErr(friendlyError(planeFail, "Reading the control plane"));
      }

      if (acc.status === "fulfilled") {
        const list = acc.value.accounts ?? [];
        setAccounts(list);
        const rows = await Promise.allSettled(
          list.map((a) =>
            apiGet<EntitlementResponse>(
              `/api/system/entitlements/${encodeURIComponent(a.id)}`,
              { signal },
            ),
          ),
        );
        if (signal?.aborted) return;
        const next: Record<string, Entitlement> = {};
        rows.forEach((row, i) => {
          if (row.status === "fulfilled" && row.value.entitlement) {
            next[list[i].id] = row.value.entitlement;
          }
        });
        setEntitlements(next);
        const failed = rows.find((r) => r.status === "rejected");
        if (failed && failed.status === "rejected" && !wasAborted(failed.reason)) {
          wantsAdmin ||= deniedAdmin(failed.reason);
          setAccountsErr(friendlyError(failed.reason, "Reading account plans"));
        }
      } else if (!wasAborted(acc.reason)) {
        wantsAdmin ||= deniedAdmin(acc.reason);
        setAccountsErr(friendlyError(acc.reason, "Loading accounts"));
      }

      if (cap.status === "fulfilled") setCaps(cap.value);
      else if (!wasAborted(cap.reason)) {
        wantsAdmin ||= deniedAdmin(cap.reason);
        setCapsErr(friendlyError(cap.reason, "Reading hardware controls"));
      }

      if (wantsAdmin) requestAdmin(() => void load());
      setLoading(false);
    },
    [requestAdmin],
  );

  useEffect(() => {
    const ac = new AbortController();
    void load(ac.signal);
    return () => ac.abort();
  }, [load]);

  async function readGpu() {
    setGpuBusy(true);
    setGpuMsg(null);
    try {
      const res = await apiPost<ControlActionResponse>("/api/control/action", {
        action: "gpu.status",
      });
      if (res.result?.ok) {
        setGpu(res.result.devices ?? []);
        if (!res.result.devices?.length) {
          setGpuMsg({ tone: "neutral", text: "The driver reported no GPU." });
        }
      } else {
        setGpu(null);
        setGpuMsg({
          tone: "error",
          text: `Could not read the GPU${res.result?.error ? `: ${res.result.error}` : ""}. Check the NVIDIA driver.`,
        });
      }
    } catch (err) {
      if (deniedAdmin(err)) requestAdmin(() => void readGpu());
      setGpuMsg({ tone: "error", text: friendlyError(err, "Reading the GPU") });
    } finally {
      setGpuBusy(false);
    }
  }

  const plans = useMemo(() => Object.values(catalog?.plans ?? {}), [catalog]);
  const publicBind = bind?.public_bind_allowed === true;
  const host = bind?.default_host ?? "127.0.0.1";
  const hostPort = bind?.custody_port ? `${host}:${bind.custody_port}` : host;

  return (
    <PageContainer>
      <PageHeader
        title="Control"
        description="Who can reach this vault, which plan each account has, and what this machine lets OpenVault control."
        actions={
          <Button variant="outline" size="sm" onClick={() => void load()} disabled={loading}>
            <RefreshCw className={loading ? "animate-spin" : undefined} />
            {loading ? "Refreshing..." : "Refresh"}
          </Button>
        }
      />

      {needsAdmin ? (
        <div className="max-w-4xl">
          <AdminAccessBar onSaved={onAdminSaved} onDismiss={dismissAdmin} />
        </div>
      ) : null}

      <div className="max-w-4xl space-y-6">

        {planeErr ? (
          <StatusBar
            tone="error"
            icon={<ShieldAlert />}
            title="Could not read the control plane"
            detail={planeErr}
            actions={
              <Button size="sm" variant="outline" onClick={() => void load()}>
                Try again
              </Button>
            }
          />
        ) : bind ? (
          <StatusBar
            tone={publicBind ? "warn" : "ok"}
            icon={publicBind ? <ShieldAlert /> : <ShieldCheck />}
            title={publicBind ? "Public network access is allowed" : "Private to this machine"}
            detail={
              publicBind
                ? "The custody API may listen beyond this machine. Turn the escape hatch off unless you meant it."
                : `The custody API listens on ${hostPort} only. Key minting stays on this machine.`
            }
          />
        ) : loading ? (
          <StatusBar icon={<Globe />} title="Reading the control plane..." />
        ) : null}

        <Panel
          title="Network"
          description="Where the custody API listens and where signed keys come from."
          flush
          footer={
            <>
              <p className="text-xs text-muted-foreground">
                Never paste ov_ tokens here. Cortex prove refreshes the public keys.
              </p>
              <div className="flex shrink-0 items-center gap-2">
                <Button asChild variant="outline" size="sm">
                  <Link href="/keys">Keys</Link>
                </Button>
                <Button asChild variant="outline" size="sm">
                  <Link href="/freeroute">FreeRoute</Link>
                </Button>
              </div>
            </>
          }
        >
          {bind ? (
            <>
              <PanelRow
                label="Public network access"
                description="Off keeps the custody API reachable from this machine only."
              >
                <StatusBadge tone={publicBind ? "warn" : "ok"}>{publicBind ? "On" : "Off"}</StatusBadge>
              </PanelRow>
              <PanelRow label="Listens on">
                <code className={MONO}>{hostPort}</code>
              </PanelRow>
              <PanelRow label="Key minting" description="Signing keys are only issued to callers on this machine.">
                <StatusBadge tone={bind.mint_loopback_only ? "ok" : "warn"}>
                  {bind.mint_loopback_only ? "This machine only" : "Check policy"}
                </StatusBadge>
              </PanelRow>
              <PanelRow label="Internal writers" description="The private service that writes signed records.">
                <code className={MONO}>{bind.internal_writers_url ?? "Not set"}</code>
              </PanelRow>
              <PanelRow
                label="Live signing key"
                description={
                  bind.live_key_id ? undefined : (
                    <>
                      Set <code className="font-mono">{bind.live_key_id_env ?? "LIVE_KEY_ID"}</code> to
                      the key id (the id only, never the token).
                    </>
                  )
                }
              >
                {bind.live_key_id ? (
                  <code className={MONO}>{bind.live_key_id}</code>
                ) : (
                  <StatusBadge>Not set</StatusBadge>
                )}
              </PanelRow>
              <details className="group px-6 py-3 text-xs text-muted-foreground">
                <summary className="cursor-pointer select-none font-medium hover:text-foreground">
                  Details
                </summary>
                <dl className="mt-3 grid gap-x-6 gap-y-2 sm:grid-cols-[max-content_minmax(0,1fr)]">
                  <dt>Public keys (JWKS)</dt>
                  <dd className="font-mono break-all">{bind.jwks_url ?? bind.jwks_uri ?? "/.well-known/jwks.json"}</dd>
                  {bind.jwks_alt ? (
                    <>
                      <dt>JWKS alias</dt>
                      <dd className="font-mono break-all">{bind.jwks_alt}</dd>
                    </>
                  ) : null}
                  {bind.root_uri ? (
                    <>
                      <dt>Trust root</dt>
                      <dd className="font-mono break-all">{bind.root_uri}</dd>
                    </>
                  ) : null}
                  <dt>Secret Manager name</dt>
                  <dd className="font-mono break-all">{bind.live_key_secret_manager ?? "openvault-dms-writer-token"}</dd>
                  {bind.escape_hatch_env ? (
                    <>
                      <dt>Public bind switch</dt>
                      <dd className="font-mono break-all">{bind.escape_hatch_env}=1</dd>
                    </>
                  ) : null}
                  {bind.services_allow_env ? (
                    <>
                      <dt>Extra allowed networks</dt>
                      <dd className="font-mono break-all">{bind.services_allow_env}</dd>
                    </>
                  ) : null}
                </dl>
              </details>
            </>
          ) : (
            <div className="px-6 py-6 text-sm text-muted-foreground">
              {loading ? "Loading network settings..." : "Network settings are not available. Press Refresh."}
            </div>
          )}
        </Panel>

        <Panel
          title="Account plans"
          description="Unlock a plan for an account, change team seats, or lock it again. Display prices only. Nothing here charges a card."
          flush
          testId="system-account-plans"
        >
          {accountsErr ? (
            <div className="px-6 py-3">
              <Notice tone="error">{accountsErr}</Notice>
            </div>
          ) : null}
          {loading && accounts.length === 0 ? (
            <div className="px-6 py-6 text-sm text-muted-foreground">Loading accounts...</div>
          ) : accounts.length === 0 && accountsErr ? null : accounts.length === 0 ? (
            <div className="p-6">
              <EmptyState
                icon={<Users />}
                title="No accounts yet"
                description="Accounts appear here once someone signs up through Netie or an operator creates one."
              />
            </div>
          ) : (
            accounts.map((account) => (
              <AccountPlanRow
                key={account.id}
                account={account}
                entitlement={entitlements[account.id] ?? null}
                plans={plans}
                onChanged={(ent) => setEntitlements((prev) => ({ ...prev, [account.id]: ent }))}
                onNeedsAdmin={requestAdmin}
              />
            ))
          )}
        </Panel>

        <Panel
          title="Plans"
          description={
            catalog?.usage?.priced
              ? "Display prices for each plan."
              : "Display prices for each plan. Usage pricing is not set yet."
          }
        >
          {plans.length === 0 ? (
            <p className="text-sm text-muted-foreground">
              {loading ? "Loading plans..." : "No plans in the catalog. Press Refresh."}
            </p>
          ) : (
            <ul className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
              {plans.map((plan) => (
                <li key={plan.id} className="rounded-lg border border-border p-4">
                  <div className="flex items-start justify-between gap-2">
                    <p className="text-sm font-semibold text-foreground">{plan.display_name}</p>
                    {plan.family ? (
                      <StatusBadge tone={plan.family === "team" ? "info" : "neutral"}>
                        {familyLabel(plan.family)}
                      </StatusBadge>
                    ) : null}
                  </div>
                  <p className="mt-2 text-lg font-semibold tabular-nums text-foreground">
                    {planPrice(plan)}
                  </p>
                  {plan.usage_credit_discount_pct ? (
                    <p className="mt-1 text-xs text-success">
                      {plan.usage_credit_discount_pct}% off usage credit
                    </p>
                  ) : (
                    <p className="mt-1 text-xs text-muted-foreground">Standard usage credit</p>
                  )}
                </li>
              ))}
            </ul>
          )}
          {catalog?.usage?.unit_status ? (
            <details className="mt-4 text-xs text-muted-foreground">
              <summary className="cursor-pointer select-none font-medium hover:text-foreground">
                Details
              </summary>
              <p className="mt-2 font-mono">
                usage unit: {catalog.usage.unit_status} · priced: {String(catalog.usage.priced ?? false)} ·
                public rate page: {String(catalog.public_rate_page ?? false)}
              </p>
            </details>
          ) : null}
        </Panel>

        <Panel
          title="This machine"
          description="What OpenVault can read or change on this hardware. Changes stay off until they are proven safe."
          flush
        >
          {capsErr ? (
            <div className="px-6 py-3">
              <Notice tone="error">{capsErr}</Notice>
            </div>
          ) : null}
          {caps ? (
            <>
              <PanelRow label="GPU readings" description={caps.gpu_status_detail}>
                <StatusBadge tone={caps.gpu_status_read ? "ok" : "neutral"}>
                  {caps.gpu_status_read ? "Available" : "Not available"}
                </StatusBadge>
                {caps.gpu_status_read ? (
                  <Button size="sm" variant="outline" disabled={gpuBusy} onClick={() => void readGpu()}>
                    <Cpu />
                    {gpuBusy ? "Reading..." : "Read GPU"}
                  </Button>
                ) : null}
              </PanelRow>
              {gpu?.length || gpuMsg ? (
                <div className="space-y-1.5 px-6 py-3">
                  {gpu?.map((d) => (
                    <p key={d.index} className="text-xs text-foreground">
                      <span className="font-medium">{d.name}</span>
                      <span className="text-muted-foreground">
                        {" "}
                        · {d.util_gpu_pct}% busy · {formatGb(d.mem_used_mb)} of {formatGb(d.mem_total_mb)} GB
                        memory{d.temp_c != null ? ` · ${d.temp_c} °C` : ""}
                      </span>
                    </p>
                  ))}
                  {gpuMsg ? <Notice tone={gpuMsg.tone}>{gpuMsg.text}</Notice> : null}
                </div>
              ) : null}
              <PanelRow label="GPU power limits" description={caps.gpu_power_detail}>
                <StatusBadge tone={caps.gpu_power_write ? "ok" : "neutral"}>
                  <Lock className="size-3" />
                  {caps.gpu_power_write ? "Available" : "Locked"}
                </StatusBadge>
              </PanelRow>
              <PanelRow label="CPU power hints" description={caps.cpu_hint_detail}>
                <StatusBadge tone={caps.cpu_hint ? "info" : "neutral"}>
                  {caps.cpu_hint ? "Hints only" : "Not available"}
                </StatusBadge>
              </PanelRow>
              <PanelRow label="Fan speed" description={caps.fan_detail}>
                <StatusBadge tone={caps.fan_write ? "ok" : "neutral"}>
                  <Lock className="size-3" />
                  {caps.fan_write ? "Available" : "Locked"}
                </StatusBadge>
              </PanelRow>
            </>
          ) : !capsErr ? (
            <div className="px-6 py-6 text-sm text-muted-foreground">
              {loading ? "Checking this machine..." : "Hardware controls are not available. Press Refresh."}
            </div>
          ) : null}
        </Panel>
      </div>
    </PageContainer>
  );
}

function AccountPlanRow({
  account,
  entitlement,
  plans,
  onChanged,
  onNeedsAdmin,
}: {
  account: Account;
  entitlement: Entitlement | null;
  plans: Plan[];
  onChanged: (ent: Entitlement) => void;
  onNeedsAdmin: (retry?: () => void) => void;
}) {
  const [planId, setPlanId] = useState(entitlement?.plan_id ?? "");
  const [seats, setSeats] = useState(String(entitlement?.seats || 1));
  const [busy, setBusy] = useState<"save" | "lock" | null>(null);
  const [msg, setMsg] = useState<{ tone: Tone; text: string } | null>(null);

  useEffect(() => {
    setPlanId(entitlement?.plan_id ?? "");
    setSeats(String(entitlement?.seats || 1));
  }, [entitlement]);

  const chosen = plans.find((p) => p.id === planId);
  const current = plans.find((p) => p.id === entitlement?.plan_id);
  const isTeam = chosen?.family === "team";
  const seatCount = Number.parseInt(seats, 10);
  const seatsValid = Number.isInteger(seatCount) && seatCount >= 1 && seatCount <= 10000;
  const unlocked = entitlement?.unlocked === true;
  const planChanged = planId !== (entitlement?.plan_id ?? "");
  const seatsChanged = isTeam && seatCount !== entitlement?.seats;
  const canSave = Boolean(planId) && (planChanged || seatsChanged) && (!isTeam || seatsValid);

  async function save() {
    if (!canSave) return;
    setBusy("save");
    setMsg(null);
    try {
      const res =
        !planChanged && unlocked && isTeam
          ? await apiPost<EntitlementResponse>("/api/system/seats", {
              account_id: account.id,
              seats: seatCount,
            })
          : await apiPost<EntitlementResponse>("/api/system/unlock", {
              account_id: account.id,
              plan_id: planId,
              ...(isTeam ? { seats: seatCount } : {}),
            });
      if (res.entitlement) onChanged(res.entitlement);
      setMsg({
        tone: "ok",
        text: planChanged ? `Unlocked ${chosen?.display_name ?? planId}.` : `Seats set to ${seatCount}.`,
      });
    } catch (err) {
      if (deniedAdmin(err)) onNeedsAdmin(() => void save());
      setMsg({
        tone: "error",
        text:
          isApiError(err) && err.status === 404
            ? "This account no longer exists. Press Refresh."
            : friendlyError(err, "Saving the plan"),
      });
    } finally {
      setBusy(null);
    }
  }

  async function lock() {
    setBusy("lock");
    setMsg(null);
    try {
      const res = await apiPost<EntitlementResponse>("/api/system/lock", { account_id: account.id });
      if (res.entitlement) onChanged(res.entitlement);
      setMsg({ tone: "ok", text: "Plan locked." });
    } catch (err) {
      if (deniedAdmin(err)) onNeedsAdmin(() => void lock());
      setMsg({ tone: "error", text: friendlyError(err, "Locking the plan") });
    } finally {
      setBusy(null);
    }
  }

  const summary = unlocked
    ? [
        current?.display_name ?? entitlement?.plan_id,
        entitlement?.monthly_display_usd_sign ? `${entitlement.monthly_display_usd_sign}/mo` : "",
        entitlement?.family === "team" ? `${entitlement.seats} seats` : "",
      ]
        .filter(Boolean)
        .join(" · ")
    : entitlement
      ? "No plan unlocked"
      : "Plan unknown";

  return (
    <PanelRow
      label={
        <span className="flex flex-wrap items-center gap-2">
          {account.display_name}
          <StatusBadge tone={unlocked ? "ok" : "neutral"}>{unlocked ? "Unlocked" : "Locked"}</StatusBadge>
        </span>
      }
      description={
        <>
          <span>{[account.email, summary].filter(Boolean).join(" · ")}</span>
          {msg ? <Notice tone={msg.tone} className="mt-1">{msg.text}</Notice> : null}
        </>
      }
    >
      <label className="sr-only" htmlFor={`plan-${account.id}`}>
        Plan for {account.display_name}
      </label>
      <select
        id={`plan-${account.id}`}
        className={SELECT}
        value={planId}
        onChange={(e) => setPlanId(e.target.value)}
        disabled={busy !== null || plans.length === 0}
      >
        <option value="" disabled>
          Choose a plan
        </option>
        {plans.map((p) => (
          <option key={p.id} value={p.id}>
            {p.display_name} · {planPrice(p)}
          </option>
        ))}
      </select>
      {isTeam ? (
        <>
          <label className="sr-only" htmlFor={`seats-${account.id}`}>
            Seats for {account.display_name}
          </label>
          <Input
            id={`seats-${account.id}`}
            type="number"
            min={1}
            max={10000}
            inputMode="numeric"
            className="h-8 w-20 rounded-lg text-xs"
            value={seats}
            onChange={(e) => setSeats(e.target.value)}
            aria-invalid={!seatsValid}
            disabled={busy !== null}
          />
        </>
      ) : null}
      {unlocked ? (
        <Button size="sm" variant="outline" disabled={busy !== null} onClick={() => void lock()}>
          {busy === "lock" ? "Locking..." : "Lock"}
        </Button>
      ) : null}
      <Button size="sm" disabled={busy !== null || !canSave} onClick={() => void save()}>
        {busy === "save" ? "Saving..." : unlocked ? "Save" : "Unlock"}
      </Button>
    </PanelRow>
  );
}
