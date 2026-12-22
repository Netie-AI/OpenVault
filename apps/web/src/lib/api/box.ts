/**
 * The simple Vault page's data: `/api/vault/box/*` (routers/vault_items.py).
 *
 * No route here gives a value back. A secret goes up once, in the body of
 * `items/add` or `items/replace`, and is never held in this module.
 */

import { apiPost, isApiError, LONG_TIMEOUT_MS } from "./client";

export type ItemKind = "ai" | "key" | "signin" | "card" | "identity" | "codes" | "kept";

export interface ServiceField {
  id: string;
  label: string;
  secret: boolean;
  hint: string;
  optional: boolean;
}

export interface Service {
  id: string;
  name: string;
  kind: "ai" | "key" | "signin";
  fields: ServiceField[];
  steps: string[];
  link: string;
  tested: boolean;
}

export interface Helper {
  id: string;
  helper: string;
  app: string;
  app_id: string;
  service: string;
  until: string | null;
  over: boolean;
}

export interface Use {
  at: number;
  item_id: string;
  label: string;
  service: string;
  app: string;
  helper: string;
  why: string;
  result: string;
}

export interface Item {
  id: string;
  kind: ItemKind;
  service: string;
  service_name: string;
  label: string;
  account: string;
  site: string;
  last4: string;
  tested_at: number | null;
  tested: string;
  added_at: number;
  can_replace: boolean;
  helpers: Helper[];
  last_used: Pick<Use, "at" | "helper" | "app"> | null;
}

export interface JoinedApp {
  id: string;
  name: string;
  created_at: number;
  last_used_at: number | null;
}

const at = <T>(path: string, body: unknown = {}, slow = false, signal?: AbortSignal) =>
  apiPost<T>(`/api/vault/box/${path}`, body, { signal, ...(slow ? { timeoutMs: LONG_TIMEOUT_MS } : {}) });

export const listItems = (signal?: AbortSignal) =>
  at<{ items: Item[] }>("items", {}, false, signal).then((r) => r.items);
export const listServices = (signal?: AbortSignal) =>
  at<{ services: Service[] }>("services", {}, false, signal).then((r) => r.services);
export const listApps = (signal?: AbortSignal) =>
  at<{ apps: JoinedApp[] }>("apps", {}, false, signal).then((r) => r.apps);
export const listUses = (item = "", limit = 50, signal?: AbortSignal) =>
  at<{ uses: Use[] }>("uses", { item, limit }, false, signal).then((r) => r.uses);

export interface NewItem {
  service: string;
  label: string;
  fields: Record<string, string>;
  helpers: { helper: string; app_id: string; until: string | null }[];
  untested: boolean;
}

export const addItem = (body: NewItem) =>
  at<{ item: Item }>("items/add", body, true).then((r) => r.item);
export const replaceItem = (item: string, fields: Record<string, string>, untested: boolean) =>
  at<{ item: Item }>("items/replace", { item, fields, untested }, true).then((r) => r.item);
export const testItem = (item: string) =>
  at<{ item: Item & { said?: string } }>("items/test", { item }, true).then((r) => r.item);
export const removeItem = (item: string) => at<{ removed: boolean }>("items/remove", { item });
export const allowHelper = (item: string, app_id: string, helper: string, until: string | null) =>
  at<{ item: Item }>("items/allow", { item, app_id, helper, until }).then((r) => r.item);
export const stopHelper = (item: string, grant: string) =>
  at<{ item: Item }>("items/disallow", { item, grant }).then((r) => r.item);
export const removeApp = (app_id: string) =>
  at<{ apps: JoinedApp[] }>("apps/remove", { app_id }).then((r) => r.apps);

/** The server's own sentence and reason, or a plain one of ours. */
export function boxError(err: unknown): { why: string; text: string } {
  if (isApiError(err)) {
    const detail = err.detail as { why?: unknown; text?: unknown } | null;
    if (detail && typeof detail === "object" && typeof detail.text === "string") {
      return { why: String(detail.why ?? ""), text: detail.text };
    }
    if (err.status === 401) return { why: "signin", text: "Sign in on this browser first." };
  }
  return { why: "down", text: "OpenVault is not answering. Check it is running, then try again." };
}
