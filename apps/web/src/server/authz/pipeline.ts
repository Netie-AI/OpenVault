import { randomUUID } from "node:crypto";

import { NextResponse, type NextRequest } from "next/server";

import { classifyRoute } from "./classify";
import { CONSOLE_SESSION_HEADER } from "./consoleSession";
import { validateBrowserMutationOrigin, isMutationMethod } from "./csrf";
import {
  AUTHZ_HEADER_PEER_LOCALITY,
  AUTHZ_HEADER_REQUEST_ID,
  AUTHZ_HEADER_ROUTE_CLASS,
  AUTHZ_TRUSTED_HEADERS,
} from "./headers";
import {
  applyLoopbackAdminHeader,
  consoleOriginMatches,
  loopbackAdminAllowed,
  readLocalAdminToken,
} from "./loopbackVaultAdmin";
import { classifyRequestPeerLocality } from "./peerStamp";
import { isLocalOnlyPath } from "./routeGuard";
import type { AuthOutcome, RouteClassification } from "./types";

export interface AuthzPipelineOptions {
  enforce?: boolean;
}

function generateRequestId(): string {
  return randomUUID();
}

/**
 * CORS is echoed only for the console's own origin (the loopback Host this
 * request was sent to). Another local port is a different origin and gets no
 * Access-Control-Allow-Origin, so a page there cannot read a console response,
 * including a bootstrap read that carried the local admin header.
 */
function applyCorsHeaders(response: NextResponse, request: NextRequest): void {
  const origin = request.headers.get("origin");
  if (!consoleOriginMatches(origin, null, request.headers.get("host"))) return;

  response.headers.set("Access-Control-Allow-Origin", origin!);
  response.headers.set("Vary", "Origin");
  response.headers.set("Access-Control-Allow-Methods", "GET,HEAD,POST,PUT,PATCH,DELETE,OPTIONS");
  response.headers.set(
    "Access-Control-Allow-Headers",
    request.headers.get("access-control-request-headers") ?? "Content-Type, Authorization"
  );
  response.headers.set("Access-Control-Max-Age", "600");
}

function rejectionResponse(
  outcome: Extract<AuthOutcome, { allow: false }>,
  classification: RouteClassification,
  requestId: string
): NextResponse {
  const response = NextResponse.json(
    {
      error: {
        code: outcome.code,
        message: outcome.message,
        correlation_id: requestId,
      },
    },
    { status: outcome.status }
  );
  response.headers.set(AUTHZ_HEADER_REQUEST_ID, requestId);
  response.headers.set(AUTHZ_HEADER_ROUTE_CLASS, classification.routeClass);
  return response;
}

function stampResponse(
  response: NextResponse,
  requestId: string,
  classification: RouteClassification,
  peerLocality: "loopback" | "remote"
): NextResponse {
  response.headers.set(AUTHZ_HEADER_REQUEST_ID, requestId);
  response.headers.set(AUTHZ_HEADER_ROUTE_CLASS, classification.routeClass);
  response.headers.set(AUTHZ_HEADER_PEER_LOCALITY, peerLocality);
  return response;
}

export async function runAuthzPipeline(
  request: NextRequest,
  options: AuthzPipelineOptions = {}
): Promise<NextResponse> {
  const enforce = options.enforce ?? true;
  const { pathname } = request.nextUrl;
  const method = request.method.toUpperCase();

  const requestHeaders = new Headers(request.headers);
  for (const trusted of AUTHZ_TRUSTED_HEADERS) {
    requestHeaders.delete(trusted);
  }

  const requestId = generateRequestId();
  const classification = classifyRoute(pathname, method);
  const checkPath = pathname.startsWith("/ov-api") ? pathname : classification.normalizedPath;

  if (enforce && isLocalOnlyPath(checkPath)) {
    const peerLocality = classifyRequestPeerLocality(request);
    if (peerLocality !== "loopback") {
      const blocked = rejectionResponse(
        {
          allow: false,
          status: 403,
          code: "LOCAL_ONLY",
          message: "This route is only available from loopback.",
        },
        classification,
        requestId
      );
      applyCorsHeaders(blocked, request);
      return stampResponse(blocked, requestId, classification, peerLocality);
    }
  }

  if (method === "OPTIONS") {
    const preflight = new NextResponse(null, { status: 204 });
    applyCorsHeaders(preflight, request);
    return stampResponse(
      preflight,
      requestId,
      classification,
      classifyRequestPeerLocality(request)
    );
  }

  if (enforce && isMutationMethod(method) && !validateBrowserMutationOrigin(request)) {
    const rejected = rejectionResponse(
      {
        allow: false,
        status: 403,
        code: "INVALID_ORIGIN",
        message:
          "Mutation requests must include a loopback or same-origin Origin/Referer header.",
      },
      classification,
      requestId
    );
    applyCorsHeaders(rejected, request);
    return stampResponse(
      rejected,
      requestId,
      classification,
      classifyRequestPeerLocality(request)
    );
  }

  const peerLocality = classifyRequestPeerLocality(request);
  requestHeaders.set(AUTHZ_HEADER_ROUTE_CLASS, classification.routeClass);
  requestHeaders.set(AUTHZ_HEADER_REQUEST_ID, requestId);
  requestHeaders.set(AUTHZ_HEADER_PEER_LOCALITY, peerLocality);

  // The URL host alone is not a gate: `next start -H 127.0.0.1` builds it from
  // the bind address, so it is loopback for a DNS-rebinding request too. The raw
  // Host header must also be loopback. A spoofed X-Forwarded-For must not load
  // the admin file. Console admin routes also need Host 127.0.0.1, a
  // same-origin proof and the console session header.
  const attach = attachInput(request);
  let attached = false;
  if (loopbackAdminAllowed(attach)) {
    attached = applyLoopbackAdminHeader(requestHeaders, {
      ...attach,
      token: readLocalAdminToken(),
    });
  }
  dropSessionHeader(requestHeaders);

  const response = NextResponse.next({ request: { headers: requestHeaders } });
  // An answer made with the local admin token is for the console page itself,
  // which is same-origin and needs no CORS. No other origin may read it.
  if (!attached) applyCorsHeaders(response, request);
  return stampResponse(response, requestId, classification, peerLocality);
}

/**
 * The console's provider-cards route (`/api/provider-cards`) is a Next route,
 * not an /ov-api rewrite, and it must never read the admin file itself. This
 * attaches the local admin header for it under the same rules as /ov-api
 * console writes, and drops the console session header and the trusted authz
 * headers. The route still runs its own origin check and forwards the admin
 * header to POST /api/keys/cards.
 */
export function attachLoopbackAdminForConsoleRoute(request: NextRequest): NextResponse {
  const attach = attachInput(request);
  const requestHeaders = new Headers(request.headers);
  for (const trusted of AUTHZ_TRUSTED_HEADERS) {
    requestHeaders.delete(trusted);
  }
  if (loopbackAdminAllowed(attach)) {
    applyLoopbackAdminHeader(requestHeaders, { ...attach, token: readLocalAdminToken() });
  }
  dropSessionHeader(requestHeaders);
  return NextResponse.next({ request: { headers: requestHeaders } });
}

function attachInput(request: NextRequest) {
  return {
    method: request.method.toUpperCase(),
    pathname: request.nextUrl.pathname,
    urlHost: request.nextUrl.hostname,
    hostHeader: request.headers.get("host"),
    origin: request.headers.get("origin"),
    fetchSite: request.headers.get("sec-fetch-site"),
    session: request.headers.get(CONSOLE_SESSION_HEADER),
  };
}

/** The console session header is for this middleware only; never forward it. */
function dropSessionHeader(headers: Headers): void {
  headers.delete(CONSOLE_SESSION_HEADER);
}
