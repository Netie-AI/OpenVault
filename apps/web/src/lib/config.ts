/**
 * Backend origin for code that cannot use the /ov-api rewrite (server-side
 * SSE). It falls back to the same OPENVAULT_API variable as the rewrite in
 * next.config.mjs and SERVER_API_ORIGIN in lib/api/client.ts, so they point at
 * the same backend. Browser code should call lib/api/client.ts instead.
 *
 * Plain `process.env.NAME` on purpose: Next inlines NEXT_PUBLIC_* only in that
 * exact form.
 */
export const OPENVAULT_API =
  process.env.NEXT_PUBLIC_OPENVAULT_API || process.env.OPENVAULT_API || "http://127.0.0.1:5000";
