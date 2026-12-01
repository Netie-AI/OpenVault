import { isApiError } from "../lib/api/client.ts";
import { ADMIN_REQUIRED } from "./copy.ts";

/** Message for a failed key save or Cortex key issue. A 401 says what to do next. */
export function keyActionError(err: unknown, fallback: string): string {
  if (!isApiError(err)) return fallback;
  if (err.status === 401) return ADMIN_REQUIRED;
  return err.message || fallback;
}
