import type { NextRequest } from "next/server";
import { NextResponse } from "next/server";

import { CONSOLE_AUTH_PATHS, handleConsoleAuth } from "./server/authz/consoleSignin";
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
 * The other paths are not documents: the console sign-in endpoints
 * (`/console/login`, `/console/logout`, `/console/session`), answered here so
 * only the middleware ever reads the admin file, and the provider-cards API
 * route, which only gets the loopback admin header attached under the console
 * rules.
 */
export async function proxy(request: NextRequest) {
  const { pathname } = request.nextUrl;
  if (CONSOLE_AUTH_PATHS.includes(pathname)) {
    return handleConsoleAuth(request);
  }
  if (pathname === PROVIDER_CARDS_ROUTE) {
    return attachLoopbackAdminForConsoleRoute(request);
  }
  if (!pathname.startsWith("/ov-api")) {
    return NextResponse.next();
  }
  return runAuthzPipeline(request, { enforce: true });
}

export const config = {
  matcher: [
    "/ov-api",
    "/ov-api/:path*",
    "/api/provider-cards",
    "/console/login",
    "/console/logout",
    "/console/session",
  ],
};
