import type { NextRequest } from "next/server";
import { NextResponse } from "next/server";

import { PROVIDER_CARDS_ROUTE } from "./server/authz/loopbackVaultAdmin";
import { attachLoopbackAdminForConsoleRoute, runAuthzPipeline } from "./server/authz/pipeline";

/**
 * Next 16 middleware entry (`src/proxy.ts`).
 *
 * CRITICAL: only enforce authz on `/ov-api/*`. Running
 * `NextResponse.next({ request: { headers } })` on document/RSC navigations
 * rewrites request headers and prevents client hydration (SSR HTML paints,
 * React never attaches — Detect stuck on DEMO forever).
 *
 * The one other path is the provider-cards API route (not a document): it
 * only gets the loopback admin header attached, under the console rules.
 */
export async function proxy(request: NextRequest) {
  const { pathname } = request.nextUrl;
  if (pathname === PROVIDER_CARDS_ROUTE) {
    return attachLoopbackAdminForConsoleRoute(request);
  }
  if (!pathname.startsWith("/ov-api")) {
    return NextResponse.next();
  }
  return runAuthzPipeline(request, { enforce: true });
}

export const config = {
  matcher: ["/ov-api", "/ov-api/:path*", "/api/provider-cards"],
};
