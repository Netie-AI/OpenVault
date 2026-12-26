"use client";

/** Add to the vault: choose the service, paste, say who may use it. It is tested before it is saved. */

import { useEffect, useMemo, useState, type FormEvent } from "react";
import { ArrowLeft, ExternalLink } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Modal } from "@/components/ui/Modal";
import { addItem, boxError, type Item, type JoinedApp, type Service, type ServiceField } from "@/lib/api/box";

export type Share = { app_id: string; helper: string; until: string | null };

const GROUPS: { kinds: Service["kind"][]; title: string }[] = [
  { kinds: ["signin", "key"], title: "Mail, shops and sites" },
  { kinds: ["ai"], title: "AI" },
];
const SELECT =
  "h-11 w-full rounded-xl border border-input bg-background px-3 text-sm text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40";

/** The part of an app that a service belongs to, as Netie Crew names its parts. */
export function usualHelper(service: string): string {
  if (service === "mail") return "mail";
  return ["hubspot", "stripe", "shopify", "airtable", "github"].includes(service) ? "connections" : "";
}

function dayFromNow(days: number): string {
  const d = new Date();
  d.setDate(d.getDate() + days);
  const two = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`;
}

export function SecretFields({
  fields, values, onChange, idPrefix,
}: {
  fields: ServiceField[];
  values: Record<string, string>;
  onChange: (next: Record<string, string>) => void;
  idPrefix: string;
}) {
  return (
    <>
      {fields.map((f, i) => (
        <div key={f.id} className="space-y-1.5">
          <Label htmlFor={`${idPrefix}-${f.id}`}>
            {f.label}
            {f.optional ? <span className="font-normal text-muted-foreground"> (if you have it)</span> : null}
          </Label>
          <Input
            id={`${idPrefix}-${f.id}`}
            type={f.secret ? "password" : "text"}
            value={values[f.id] ?? ""}
            onChange={(e) => onChange({ ...values, [f.id]: e.target.value })}
            placeholder={f.secret ? `Paste it here${f.hint ? `, ${f.hint}` : ""}` : f.hint}
            autoFocus={i === 0}
            autoComplete="off"
            data-1p-ignore=""
            data-lpignore="true"
            data-bwignore=""
            autoCapitalize="none"
            spellCheck={false}
            required={!f.optional}
          />
        </div>
      ))}
    </>
  );
}

export function ShareFields({ apps, service, onChange }: { apps: JoinedApp[]; service: string; onChange: (s: Share | null) => void }) {
  const [app, setApp] = useState(apps[0]?.id ?? "");
  const [helper, setHelper] = useState(usualHelper(service));
  const [days, setDays] = useState(usualHelper(service) ? "0" : "30");
  useEffect(() => {
    onChange(app ? { app_id: app, helper, until: days === "0" ? null : dayFromNow(Number(days)) } : null);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the setter is stable
  }, [app, helper, days]);
  if (apps.length === 0) {
    return <p className="text-sm text-muted-foreground">No app is let in yet. You can choose who may use it later.</p>;
  }
  return (
    <div className="grid gap-3 sm:grid-cols-3">
      <div className="space-y-1.5">
        <Label htmlFor="share-app">App</Label>
        <select id="share-app" className={SELECT} value={app} onChange={(e) => setApp(e.target.value)}>
          {apps.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
        </select>
      </div>
      <div className="space-y-1.5">
        <Label htmlFor="share-helper">Helper</Label>
        <Input id="share-helper" value={helper} onChange={(e) => setHelper(e.target.value)} placeholder="its name" autoComplete="off" />
      </div>
      <div className="space-y-1.5">
        <Label htmlFor="share-until">For</Label>
        <select id="share-until" className={SELECT} value={days} onChange={(e) => setDays(e.target.value)}>
          <option value="1">Today and tomorrow</option>
          <option value="30">30 days</option>
          <option value="90">90 days</option>
          <option value="365">1 year</option>
          <option value="0">Until I stop it</option>
        </select>
      </div>
    </div>
  );
}

export function AddItemDialog({
  isOpen, services, apps, onClose, onAdded,
}: {
  isOpen: boolean;
  services: Service[];
  apps: JoinedApp[];
  onClose: () => void;
  onAdded: (item: Item) => void;
}) {
  const [chosen, setChosen] = useState<Service | null>(null);
  const [find, setFind] = useState("");
  const [name, setName] = useState("");
  const [values, setValues] = useState<Record<string, string>>({});
  const [share, setShare] = useState<Share | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ why: string; text: string } | null>(null);

  useEffect(() => {
    // Closed or finished: nothing that was typed stays in this page.
    setChosen(null);
    setFind("");
    setName("");
    setValues({});
    setError(null);
  }, [isOpen]);

  const groups = useMemo(() => {
    const want = find.trim().toLowerCase();
    return GROUPS.map((g) => ({
      title: g.title,
      rows: services.filter((s) => g.kinds.includes(s.kind) && s.name.toLowerCase().includes(want)),
    })).filter((g) => g.rows.length > 0);
  }, [services, find]);

  async function save(untested: boolean) {
    if (!chosen) return;
    setBusy(true);
    setError(null);
    try {
      const helpers = share && share.helper.trim() && chosen.kind !== "ai" ? [{ ...share, helper: share.helper.trim() }] : [];
      onAdded(await addItem({ service: chosen.id, label: name.trim(), fields: values, helpers, untested }));
    } catch (err) {
      setError(boxError(err));
    } finally {
      setBusy(false);
    }
  }

  const missing = chosen?.fields.some((f) => !f.optional && !(values[f.id] ?? "").trim());

  return (
    <Modal isOpen={isOpen} onClose={onClose} width="560px" maxWidth="94vw" closable={!busy}>
      <div className="p-5 sm:p-6">
        {!chosen ? (
          <>
            <h2 className="pr-10 text-lg font-semibold text-foreground">What do you want to add?</h2>
            <Input className="mt-4" autoFocus value={find} onChange={(e) => setFind(e.target.value)} placeholder="Find a service" aria-label="Find a service" />
            {groups.map((g) => (
              <section key={g.title} className="mt-5">
                <h3 className="mb-2 text-sm font-medium text-muted-foreground">{g.title}</h3>
                <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
                  {g.rows.map((s) => (
                    <button
                      key={s.id}
                      type="button"
                      onClick={() => { setChosen(s); setName(s.name); setShare(null); }}
                      className="min-h-11 rounded-xl border border-border bg-background px-3 py-2.5 text-left text-sm font-medium text-foreground transition-colors hover:border-ring hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
                    >
                      {s.name}
                    </button>
                  ))}
                </div>
              </section>
            ))}
            {groups.length === 0 ? <p className="mt-5 text-sm text-muted-foreground">Not on the list. Clear the search and choose Something else.</p> : null}
          </>
        ) : (
          <form className="space-y-4" onSubmit={(e: FormEvent) => { e.preventDefault(); void save(false); }}>
            <div className="flex items-center gap-2 pr-10">
              <Button variant="ghost" size="icon" aria-label="Choose another service" onClick={() => { setChosen(null); setValues({}); setError(null); }}>
                <ArrowLeft aria-hidden />
              </Button>
              <h2 className="text-lg font-semibold text-foreground">{chosen.name}</h2>
            </div>
            {chosen.steps.length > 0 ? (
              <ol className="list-decimal space-y-1 pl-5 text-sm text-muted-foreground">
                {chosen.steps.map((s) => <li key={s}>{s}</li>)}
              </ol>
            ) : null}
            {chosen.link ? (
              <Button asChild variant="outline" size="sm">
                <a href={chosen.link} target="_blank" rel="noreferrer noopener">
                  <ExternalLink aria-hidden />
                  Open {chosen.name}
                </a>
              </Button>
            ) : null}
            <SecretFields fields={chosen.fields} values={values} onChange={setValues} idPrefix="add" />
            <div className="space-y-1.5">
              <Label htmlFor="add-name">Name in your list</Label>
              <Input id="add-name" value={name} maxLength={80} onChange={(e) => setName(e.target.value)} autoComplete="off" />
            </div>
            {chosen.kind === "ai" ? (
              <p className="text-sm text-muted-foreground">
                OpenVault spends this key when a helper asks an AI. It is never handed out.
                {chosen.id === "anthropic" ? " Claude is used only where the FreeRoute policy names it." : ""}
              </p>
            ) : (
              <fieldset className="space-y-2 rounded-xl border border-border p-4">
                <legend className="px-1 text-sm font-medium text-foreground">Who may use it</legend>
                <ShareFields apps={apps} service={chosen.id} onChange={setShare} />
              </fieldset>
            )}
            <div className="sticky bottom-0 -mx-5 -mb-5 space-y-3 border-t border-border bg-card px-5 py-4 sm:-mx-6 sm:-mb-6 sm:px-6">
            {error ? (
              <div role="alert" className="rounded-xl border border-danger-border bg-danger-bg p-3 text-sm text-danger">
                {error.text}
                {error.why === "no_answer" ? (
                  <Button variant="outline" size="sm" className="mt-2 block" disabled={busy} onClick={() => void save(true)}>
                    Save it without a test
                  </Button>
                ) : null}
              </div>
            ) : null}
              <div className="flex justify-end gap-2">
              <Button variant="outline" disabled={busy} onClick={onClose}>Cancel</Button>
              <Button type="submit" disabled={busy || missing}>
                {busy ? (chosen.tested ? "Testing..." : "Saving...") : chosen.tested ? "Test and save" : "Save"}
              </Button>
              </div>
            </div>
          </form>
        )}
      </div>
    </Modal>
  );
}
