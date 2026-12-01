import { NextResponse, type NextRequest } from "next/server";

import { validateBrowserMutationOrigin } from "@/server/authz/csrf";
import { isLoopbackHost } from "@/server/authz/routeGuard";

export const dynamic = "force-dynamic";

const ADMIN_HEADER = "x-openvault-admin";

/** Route-level outcomes. The page shows these as written. */
const NEEDS_TOKEN =
  "Paste the admin token at the top of this page first, or save this key on the Keys page.";
const WRONG_ORIGIN =
  "This request did not come from the OpenVault console. Reload the page, then try again.";
const TOKEN_REJECTED =
  "The admin token was not accepted. Copy it again from your OpenVault folder, then retry.";
const BAD_BODY = "The request could not be read. Reload the page, then try again.";
const NOT_SET_UP = "This console is not set up to reach OpenVault on this computer.";
const UPSTREAM_ERROR = "OpenVault hit an error while testing the key. Try again in a moment.";
const UNREACHABLE =
  "Could not reach OpenVault on this computer. Check that it is running, then try again.";

type AddBody = {
  label?: unknown;
  masked_id?: unknown;
  outcome?: unknown;
};

function scrub(text: string, hidden: string): string {
  if (!hidden || !text.includes(hidden)) return text;
  return text.split(hidden).join("");
}

function apiOrigin(): string | null {
  const raw = (process.env.OPENVAULT_API || "http://127.0.0.1:5000").trim();
  try {
    const url = new URL(raw);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    if (!isLoopbackHost(url.hostname)) return null;
    return url.origin;
  } catch {
    return null;
  }
}

function publicBody(
  data: AddBody | null,
  secret: string,
  admin: string,
  fallback: string,
) {
  const hide = (value: string) => scrub(scrub(value, secret), admin);
  const label = hide(typeof data?.label === "string" ? data.label : "");
  const masked = hide(typeof data?.masked_id === "string" ? data.masked_id : "");
  const outcome = hide(typeof data?.outcome === "string" ? data.outcome : fallback);
  return { label, masked_id: masked, outcome };
}

function refuse(outcome: string, status: number) {
  return NextResponse.json({ label: "", masked_id: "", outcome }, { status });
}

/** Wording for an upstream reply that carried no outcome of its own. */
function fallbackFor(status: number): string {
  return status === 401 || status === 403 ? TOKEN_REJECTED : UPSTREAM_ERROR;
}

export function GET() {
  return new NextResponse(null, { status: 405, headers: { allow: "POST" } });
}

export async function POST(request: NextRequest) {
  if (!validateBrowserMutationOrigin(request)) {
    return refuse(WRONG_ORIGIN, 401);
  }
  const presented = request.headers.get(ADMIN_HEADER);
  if (presented === null || presented.trim() === "") {
    return refuse(NEEDS_TOKEN, 401);
  }

  let provider = "";
  let secret = "";
  try {
    const body = (await request.json()) as { provider?: unknown; secret?: unknown };
    if (typeof body?.provider === "string") provider = body.provider;
    if (typeof body?.secret === "string") secret = body.secret;
  } catch {
    return refuse(BAD_BODY, 400);
  }

  const origin = apiOrigin();
  if (!origin) {
    return refuse(NOT_SET_UP, 500);
  }

  try {
    const upstream = await fetch(`${origin}/api/keys/cards`, {
      method: "POST",
      redirect: "manual",
      headers: {
        "content-type": "application/json",
        accept: "application/json",
        "X-OpenVault-Admin": presented,
      },
      body: JSON.stringify({ provider, secret }),
      signal: AbortSignal.timeout(30_000),
    });
    // A rejected admin header comes back as an `error` envelope with no
    // outcome; without this the card would report "probe failed".
    if (upstream.status === 401) {
      return refuse("unauthorized", 401);
    }
    const data = (await upstream.json().catch(() => null)) as AddBody | null;
    const status = upstream.status >= 200 && upstream.status < 600 ? upstream.status : 502;
    return NextResponse.json(publicBody(data, secret, presented, fallbackFor(status)), {
      status,
    });
  } catch {
    return NextResponse.json(publicBody(null, secret, presented, UNREACHABLE), {
      status: 502,
    });
  }
}
