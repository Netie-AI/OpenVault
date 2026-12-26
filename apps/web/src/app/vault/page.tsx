"use client";

/**
 * The vault, the easy way: one list, one Add button.
 *
 * A row says what it is, its last 4, whether it worked when it was last tried, who may use
 * it and who used it last. Press a row to test, replace, share or take away. A saved value
 * never comes back to this page: there is no "show" here. Roles, routing and the reveal of
 * an old key stay on All details (/vault/all).
 */

import { useCallback, useEffect, useMemo, useState, type FormEvent } from "react";
import Link from "next/link";
import {
  ChevronDown,
  CreditCard,
  Fingerprint,
  Globe,
  KeyRound,
  Mail,
  Plus,
  Sparkles,
  type LucideIcon,
} from "lucide-react";
import { AdminRequiredNotice } from "@/components/shared/AdminRequiredNotice";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Modal } from "@/components/ui/Modal";
import { PageContainer } from "@/components/ui/PageContainer";
import { PageHeader } from "@/components/ui/PageHeader";
import { StatusBadge, type StatusTone } from "@/components/ui/StatusBadge";
import { VaultSealBar } from "@/components/vault/VaultSealBar";
import { AddItemDialog, SecretFields, ShareFields, type Share } from "@/components/vault/AddItemDialog";
import {
  allowHelper,
  boxError,
  listApps,
  listItems,
  listServices,
  listUses,
  removeApp,
  removeItem,
  replaceItem,
  stopHelper,
  testItem,
  type Item,
  type JoinedApp,
  type Service,
  type Use,
} from "@/lib/api/box";
import { useConsoleSession } from "@/lib/api/useConsoleSession";

const RESULT_WORDS: Record<string, string> = {
  used: "used it",
  refused: "was refused",
  added: "Added",
  replaced: "Replaced",
  tested: "Tested, it works",
  "test failed": "Tested, it did not work",
  "not tested": "Could not be tested",
  allowed: "may use it now",
  stopped: "may not use it any more",
  "taken away": "Taken away",
};

function iconFor(item: Item): LucideIcon {
  if (item.kind === "ai") return Sparkles;
  if (item.service === "mail") return Mail;
  if (item.kind === "signin") return Globe;
  if (item.kind === "card") return CreditCard;
  if (item.kind === "identity") return Fingerprint;
  return KeyRound;
}

function ago(seconds: number | null | undefined, now = Date.now()): string {
  if (!seconds) return "never";
  const s = Math.max(0, now / 1000 - seconds);
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86_400) return `${Math.floor(s / 3600)} h ago`;
  if (s < 86_400 * 30) return `${Math.floor(s / 86_400)} days ago`;
  return new Date(seconds * 1000).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" });
}

function day(iso: string): string {
  return new Date(`${iso}T12:00:00`).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" });
}

function stateOf(item: Item): { label: string; tone: StatusTone } | null {
  if (item.tested === "off") return { label: "Off", tone: "muted" };
  if (item.tested === "ok") return { label: "Works", tone: "success" };
  if (["failed", "auth_fail"].includes(item.tested)) return { label: "Not accepted", tone: "danger" };
  if (item.tested && item.tested !== "unknown") return { label: "No answer", tone: "warning" };
  if (["card", "identity", "codes"].includes(item.kind)) return null;
  return { label: "Not tested", tone: "muted" };
}

function whoMay(item: Item): string {
  if (item.kind === "ai") return "Every helper";
  if (["card", "identity", "codes"].includes(item.kind)) return "Only you";
  const live = item.helpers.filter((h) => !h.over);
  if (live.length === 0) return "Nobody yet";
  const names = live.slice(0, 2).map((h) => h.helper);
  return live.length > 2 ? `${names.join(", ")} and ${live.length - 2} more` : names.join(", ");
}

export default function VaultPage() {
  const [items, setItems] = useState<Item[] | null>(null);
  const [services, setServices] = useState<Service[]>([]);
  const [apps, setApps] = useState<JoinedApp[]>([]);
  const [uses, setUses] = useState<Use[]>([]);
  const [open, setOpen] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [sealed, setSealed] = useState<boolean | null>(null);
  const [problem, setProblem] = useState("");
  const [needSignIn, setNeedSignIn] = useState(false);
  const [round, setRound] = useState(0);
  const [said, setSaid] = useState("");
  const [find, setFind] = useState("");
  const session = useConsoleSession();
  const showSignIn = needSignIn || ["signed-out", "other-local", "remote"].includes(session.status);
  const reload = useCallback(() => setRound((n) => n + 1), []);

  useEffect(() => {
    if (session.status === "checking") return;
    const ac = new AbortController();
    void Promise.all([
      listItems(ac.signal),
      listServices(ac.signal),
      listApps(ac.signal),
      listUses("", 30, ac.signal),
    ]).then(
      ([rows, offered, joined, log]) => {
        if (ac.signal.aborted) return;
        setItems(rows);
        setServices(offered);
        setApps(joined);
        setUses(log);
        setProblem("");
        setNeedSignIn(false);
      },
      (err: unknown) => {
        if (ac.signal.aborted) return;
        const { why, text } = boxError(err);
        if (why === "signin") setNeedSignIn(true);
        else setProblem(text);
      },
    );
    return () => ac.abort();
  }, [round, session.status]);

  const shown = useMemo(() => {
    const want = find.trim().toLowerCase();
    return (items ?? []).filter((i) =>
      want ? `${i.label} ${i.service_name} ${i.account} ${i.last4}`.toLowerCase().includes(want) : true,
    );
  }, [items, find]);

  const change = (next: Item, words: string) => {
    setItems((rows) => (rows ?? []).map((r) => (r.id === next.id ? next : r)));
    setSaid(words);
    reload();
  };

  return (
    <PageContainer className="max-w-4xl">
      <PageHeader
        title="Vault"
        className="mb-5"
        description="Keys and sign-ins, saved once. Helpers use them without seeing them."
        actions={
          items !== null ? (
            <Button onClick={() => setAdding(true)} disabled={sealed !== false}>
              <Plus aria-hidden />
              Add
            </Button>
          ) : null
        }
      />
      <VaultSealBar onStatus={(st) => setSealed(st.sealed)} pageShowsSignIn={showSignIn} />

      {showSignIn ? (
        <AdminRequiredNotice
          title="Sign in to see the vault"
          message="You sign in once on this browser. It lasts 30 days."
          className="mb-5"
          onSignedIn={() => {
            setNeedSignIn(false);
            session.refresh();
            reload();
          }}
        />
      ) : null}

      {problem ? (
        <div role="alert" className="mb-5 flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-danger-border bg-danger-bg p-4">
          <p className="min-w-0 flex-1 text-sm text-danger">{problem}</p>
          <Button variant="outline" size="sm" onClick={reload}>
            Try again
          </Button>
        </div>
      ) : null}
      <p role="status" className={said ? "mb-3 text-sm text-success" : "sr-only"}>
        {said}
      </p>

      {items === null ? (
        showSignIn || problem ? null : <p className="text-sm text-muted-foreground">Opening the vault...</p>
      ) : items.length === 0 ? (
        <section data-glass className="rounded-2xl border border-border bg-card px-6 py-12 text-center">
          <KeyRound aria-hidden className="mx-auto mb-3 size-8 text-muted-foreground" />
          <h2 className="text-lg font-semibold text-foreground">Nothing saved yet</h2>
          <p className="mx-auto mt-1 max-w-sm text-sm text-muted-foreground">
            Add a mailbox, a shop or an AI key. You paste it once and only its last 4 show after that.
          </p>
          <Button className="mt-5" onClick={() => setAdding(true)} disabled={sealed !== false}>
            <Plus aria-hidden />
            Add the first one
          </Button>
        </section>
      ) : (
        <>
          {items.length > 8 ? (
            <Input
              value={find}
              onChange={(e) => setFind(e.target.value)}
              placeholder="Find by name, service or last 4"
              aria-label="Find in the vault"
              className="mb-3"
            />
          ) : null}
          <ul data-glass className="divide-y divide-border overflow-hidden rounded-2xl border border-border bg-card">
            {shown.map((item) => (
              <Row
                key={item.id}
                item={item}
                service={services.find((s) => s.id === item.service)}
                apps={apps}
                open={open === item.id}
                locked={sealed !== false}
                onToggle={() => setOpen((id) => (id === item.id ? null : item.id))}
                onChange={change}
                onGone={(words) => {
                  setOpen(null);
                  setItems((rows) => (rows ?? []).filter((r) => r.id !== item.id));
                  setSaid(words);
                  reload();
                }}
              />
            ))}
            {shown.length === 0 ? (
              <li className="px-4 py-6 text-center text-sm text-muted-foreground">Nothing matches.</li>
            ) : null}
          </ul>
        </>
      )}

      {items !== null ? (
        <div className="mt-8 grid gap-6 md:grid-cols-2">
          <AppsCard apps={apps} onChange={(rows, words) => { setApps(rows); setSaid(words); reload(); }} />
          <LogCard uses={uses} />
        </div>
      ) : null}
      <p className="mt-8 text-sm text-muted-foreground">
        Order of AI keys, files to import, cards and old keys are on{" "}
        <Link href="/vault/all" className="font-medium text-foreground underline underline-offset-4">
          All details
        </Link>
        .
      </p>

      <AddItemDialog
        isOpen={adding}
        services={services}
        apps={apps}
        onClose={() => setAdding(false)}
        onAdded={(item) => {
          setAdding(false);
          setItems((rows) => [item, ...(rows ?? [])]);
          setOpen(item.id);
          setSaid(item.tested === "ok" ? `${item.label} is saved, and it works.` : `${item.label} is saved. It is not tested.`);
          reload();
        }}
      />
    </PageContainer>
  );
}

function Row({
  item, service, apps, open, locked, onToggle, onChange, onGone,
}: {
  item: Item;
  service: Service | undefined;
  apps: JoinedApp[];
  open: boolean;
  locked: boolean;
  onToggle: () => void;
  onChange: (item: Item, said: string) => void;
  onGone: (said: string) => void;
}) {
  const Icon = iconFor(item);
  const state = stateOf(item);
  const last = item.last_used;
  const about = [item.service_name !== item.label ? item.service_name : "", item.account].filter(Boolean).join(", ");
  return (
    <li>
      <button
        type="button"
        onClick={onToggle}
        aria-expanded={open}
        className="flex w-full items-center gap-3 px-4 py-3.5 text-left transition-colors hover:bg-accent/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40 sm:gap-4"
      >
        <span className="grid size-10 shrink-0 place-items-center rounded-xl bg-muted text-foreground">
          <Icon aria-hidden className="size-5" />
        </span>
        <span className="min-w-0 flex-1">
          <span className="flex min-w-0 items-baseline gap-2">
            <span className="truncate font-medium text-foreground">{item.label}</span>
            {item.last4 ? (
              <span className="hidden shrink-0 font-mono text-xs text-muted-foreground sm:inline">ends in {item.last4}</span>
            ) : null}
          </span>
          <span className="block truncate text-sm text-muted-foreground">{about || item.service_name}</span>
          <span className="block truncate text-sm text-muted-foreground sm:hidden">
            {item.last4 ? `Ends in ${item.last4}. ` : ""}
            {whoMay(item)}
          </span>
        </span>
        <span className="hidden w-52 shrink-0 text-sm sm:block">
          <span className="block truncate text-foreground">{whoMay(item)}</span>
          <span className="block truncate text-muted-foreground">
            {last ? `Used ${last.helper ? `by ${last.helper} ` : ""}${ago(last.at)}` : "Not used yet"}
          </span>
        </span>
        <span className="flex shrink-0 justify-end sm:w-28">
          {state ? <StatusBadge tone={state.tone}>{state.label}</StatusBadge> : null}
        </span>
        <ChevronDown
          aria-hidden
          className={`size-4 shrink-0 text-muted-foreground transition-transform ${open ? "rotate-180" : ""}`}
        />
      </button>
      {open ? (
        <Details item={item} service={service} apps={apps} locked={locked} onChange={onChange} onGone={onGone} />
      ) : null}
    </li>
  );
}

function Details({
  item, service, apps, locked, onChange, onGone,
}: {
  item: Item;
  service: Service | undefined;
  apps: JoinedApp[];
  locked: boolean;
  onChange: (item: Item, said: string) => void;
  onGone: (said: string) => void;
}) {
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [part, setPart] = useState<"" | "replace" | "share" | "remove">("");
  const [log, setLog] = useState<Use[]>([]);
  const canShare = item.kind === "key" || item.kind === "signin";

  useEffect(() => {
    const ac = new AbortController();
    listUses(item.id, 6, ac.signal).then((rows) => !ac.signal.aborted && setLog(rows), () => undefined);
    return () => ac.abort();
  }, [item]);

  async function run(name: string, act: () => Promise<void>) {
    setBusy(name);
    setError("");
    try {
      await act();
      setPart("");
    } catch (err) {
      setError(boxError(err).text);
    } finally {
      setBusy("");
    }
  }

  return (
    <div className="space-y-5 border-t border-border bg-muted/20 px-4 py-5 sm:pl-[4.5rem]">
      <div className="flex flex-wrap gap-2">
        {service?.tested && item.can_replace ? (
          <Button
            variant="outline"
            size="sm"
            disabled={locked || busy !== ""}
            onClick={() =>
              void run("test", async () => {
                const next = await testItem(item.id);
                onChange(next, next.tested === "ok" ? `${item.label} works.` : "");
                if (next.tested !== "ok" || next.said) setError(next.tested === "ok" ? "" : next.said || "It did not work.");
              })
            }
          >
            {busy === "test" ? "Testing..." : "Test"}
          </Button>
        ) : null}
        {item.can_replace ? (
          <Button variant="outline" size="sm" disabled={locked} onClick={() => setPart(part === "replace" ? "" : "replace")}>
            Replace
          </Button>
        ) : null}
        {canShare ? (
          <Button variant="outline" size="sm" disabled={locked} onClick={() => setPart(part === "share" ? "" : "share")}>
            Let a helper use it
          </Button>
        ) : null}
        <Button variant="outline" size="sm" className="text-danger" disabled={locked} onClick={() => setPart("remove")}>
          Take away
        </Button>
      </div>
      {error ? <p role="alert" className="text-sm text-danger">{error}</p> : null}

      {part === "replace" && service ? (
        <ReplaceForm
          service={service}
          busy={busy === "replace"}
          onSave={(fields) =>
            void run("replace", async () => {
              onChange(await replaceItem(item.id, fields, false), `${item.label} is replaced. Who may use it stays the same.`);
            })
          }
        />
      ) : null}
      {part === "share" ? (
        <ShareForm
          apps={apps}
          service={item.service}
          busy={busy === "share"}
          onSave={(share) =>
            void run("share", async () => {
              const next = await allowHelper(item.id, share.app_id, share.helper.trim(), share.until);
              onChange(next, `${share.helper.trim()} may use ${item.label} now.`);
            })
          }
        />
      ) : null}

      <div className="grid gap-5 md:grid-cols-2">
        <section>
          <h3 className="mb-2 text-sm font-semibold text-foreground">Who may use it</h3>
          {item.kind === "ai" ? (
            <p className="text-sm text-muted-foreground">
              OpenVault spends this key when a helper asks an AI. The key is never handed to anyone.
            </p>
          ) : !canShare ? (
            <p className="text-sm text-muted-foreground">Only you. It is never given to an app.</p>
          ) : item.helpers.length === 0 ? (
            <p className="text-sm text-muted-foreground">Nobody yet.</p>
          ) : (
            <ul className="space-y-2">
              {item.helpers.map((h) => (
                <li key={h.id} className="flex items-center gap-3 text-sm">
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-foreground">{h.helper}</span>
                    <span className="block truncate text-muted-foreground">
                      {h.app}, {h.over ? "ended" : h.until ? `until ${day(h.until)}` : "until you stop it"}
                    </span>
                  </span>
                  <Button
                    variant="ghost"
                    size="sm"
                    disabled={busy !== ""}
                    onClick={() =>
                      void run(h.id, async () => {
                        onChange(await stopHelper(item.id, h.id), `${h.helper} may not use ${item.label} any more.`);
                      })
                    }
                  >
                    Stop
                  </Button>
                </li>
              ))}
            </ul>
          )}
        </section>
        <section>
          <h3 className="mb-2 text-sm font-semibold text-foreground">What happened</h3>
          <UseList uses={log} />
        </section>
      </div>

      <Modal isOpen={part === "remove"} onClose={() => setPart("")} maxWidth="420px">
        <div className="space-y-4 p-6">
          <h2 className="pr-8 text-lg font-semibold text-foreground">Take away {item.label}?</h2>
          <p className="text-sm text-muted-foreground">
            It is deleted from the vault and nobody can use it from now on. This cannot be undone. The list of who used it stays.
          </p>
          <div className="flex justify-end gap-2">
            <Button variant="outline" onClick={() => setPart("")}>Keep it</Button>
            <Button
              variant="destructive"
              disabled={busy !== ""}
              onClick={() => void run("remove", async () => { await removeItem(item.id); onGone(`${item.label} is taken away.`); })}
            >
              {busy === "remove" ? "Taking away..." : "Take away"}
            </Button>
          </div>
        </div>
      </Modal>
    </div>
  );
}

function ReplaceForm({ service, busy, onSave }: { service: Service; busy: boolean; onSave: (f: Record<string, string>) => void }) {
  const [values, setValues] = useState<Record<string, string>>({});
  const secret = service.fields.filter((f) => f.secret);
  const submit = (e: FormEvent) => {
    e.preventDefault();
    const given = values;
    setValues({});
    onSave(given);
  };
  return (
    <form onSubmit={submit} className="max-w-md space-y-3 rounded-xl border border-border bg-card p-4">
      <SecretFields fields={secret} values={values} onChange={setValues} idPrefix="replace" />
      <p className="text-xs text-muted-foreground">It is tested first. If it does not work, the old one stays.</p>
      <Button type="submit" size="sm" disabled={busy || secret.some((f) => !(values[f.id] ?? "").trim())}>
        {busy ? "Testing..." : "Test and replace"}
      </Button>
    </form>
  );
}

function ShareForm({ apps, service, busy, onSave }: { apps: JoinedApp[]; service: string; busy: boolean; onSave: (s: Share) => void }) {
  const [share, setShare] = useState<Share | null>(null);
  return (
    <form
      onSubmit={(e) => { e.preventDefault(); if (share) onSave(share); }}
      className="max-w-md space-y-3 rounded-xl border border-border bg-card p-4"
    >
      <ShareFields apps={apps} service={service} onChange={setShare} />
      {apps.length > 0 ? (
        <Button type="submit" size="sm" disabled={busy || !share?.helper.trim()}>
          {busy ? "Saving..." : "Allow"}
        </Button>
      ) : null}
    </form>
  );
}

function UseList({ uses }: { uses: Use[] }) {
  if (uses.length === 0) return <p className="text-sm text-muted-foreground">Nothing yet.</p>;
  return (
    <ul className="space-y-2">
      {uses.map((u, i) => (
        <li key={`${u.at}-${i}`} className="flex items-baseline justify-between gap-3 text-sm">
          <span className={`min-w-0 truncate ${u.result === "refused" ? "text-danger" : "text-foreground"}`}>
            {u.helper ? `${u.helper} ` : ""}
            {RESULT_WORDS[u.result] ?? u.result}
            {u.why && u.result === "used" ? <span className="text-muted-foreground">, {u.why}</span> : null}
          </span>
          <span className="shrink-0 text-xs text-muted-foreground">{ago(u.at)}</span>
        </li>
      ))}
    </ul>
  );
}

function AppsCard({ apps, onChange }: { apps: JoinedApp[]; onChange: (apps: JoinedApp[], said: string) => void }) {
  const [error, setError] = useState("");
  const [sure, setSure] = useState<JoinedApp | null>(null);
  return (
    <section data-glass className="rounded-2xl border border-border bg-card p-4">
      <h2 className="text-sm font-semibold text-foreground">Apps that were let in</h2>
      {apps.length === 0 ? (
        <p className="mt-2 text-sm text-muted-foreground">
          None yet. Press Join on an app&apos;s Vault page, then answer it under App requests.
        </p>
      ) : (
        <ul className="mt-3 space-y-3">
          {apps.map((a) => (
            <li key={a.id} className="flex items-center gap-3 text-sm">
              <span className="min-w-0 flex-1">
                <span className="block truncate text-foreground">{a.name}</span>
                <span className="block text-muted-foreground">Last used something: {ago(a.last_used_at)}</span>
              </span>
              <Button variant="ghost" size="sm" onClick={() => setSure(a)}>Remove</Button>
            </li>
          ))}
        </ul>
      )}
      {error ? <p role="alert" className="mt-2 text-sm text-danger">{error}</p> : null}
      <Modal isOpen={sure !== null} onClose={() => setSure(null)} maxWidth="420px">
        <div className="space-y-4 p-6">
          <h2 className="pr-8 text-lg font-semibold text-foreground">Remove {sure?.name}?</h2>
          <p className="text-sm text-muted-foreground">
            It cannot use anything here from now on. What it saved stays in the vault.
          </p>
          <div className="flex justify-end gap-2">
            <Button variant="outline" onClick={() => setSure(null)}>Keep it</Button>
            <Button
              variant="destructive"
              onClick={() => {
                const app = sure;
                setSure(null);
                if (app) removeApp(app.id).then((rows) => onChange(rows, `${app.name} is removed.`), (e: unknown) => setError(boxError(e).text));
              }}
            >
              Remove
            </Button>
          </div>
        </div>
      </Modal>
    </section>
  );
}

function LogCard({ uses }: { uses: Use[] }) {
  const [all, setAll] = useState(false);
  const rows = uses.map((u) => ({ ...u, why: "", helper: u.helper }));
  return (
    <section data-glass className="rounded-2xl border border-border bg-card p-4">
      <h2 className="text-sm font-semibold text-foreground">Who used what</h2>
      <div className="mt-3">
        {rows.length === 0 ? (
          <p className="text-sm text-muted-foreground">Nothing yet.</p>
        ) : (
          <ul className="space-y-2.5">
            {rows.slice(0, all ? 30 : 6).map((u, i) => (
              <li key={`${u.at}-${i}`} className="flex items-baseline justify-between gap-3 text-sm">
                <span className="min-w-0">
                  <span className="block truncate text-foreground">{u.label}</span>
                  <span className={`block truncate ${u.result === "refused" ? "text-danger" : "text-muted-foreground"}`}>
                    {u.helper ? `${u.helper} ` : ""}
                    {RESULT_WORDS[u.result] ?? u.result}
                  </span>
                </span>
                <span className="shrink-0 text-xs text-muted-foreground">{ago(u.at)}</span>
              </li>
            ))}
          </ul>
        )}
      </div>
      {rows.length > 6 ? (
        <Button variant="ghost" size="sm" className="mt-2" onClick={() => setAll((v) => !v)}>
          {all ? "Show less" : "Show more"}
        </Button>
      ) : null}
    </section>
  );
}
