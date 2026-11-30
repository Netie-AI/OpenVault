/**
 * Console sign-in: the signed cookie, the sign-in link code, the
 * /console/login|logout|session handlers, the middleware wiring and the
 * framing headers. Fixture token only. No live credential. No network.
 *
 * Run: npx tsx --test src/server/authz/consoleSignin.test.ts
 */

import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { test } from "node:test";
import { tmpdir } from "node:os";
import path from "node:path";
import { NextRequest } from "next/server";

import { config as proxyConfig, proxy } from "../../proxy.ts";
import {
  CONSOLE_SESSION_COOKIE,
  LOGIN_CODE_TTL_S,
  SESSION_TTL_S,
  mintLoginCode,
  mintSessionValue,
  nowSeconds,
  pastedTokenMatches,
  sessionCookieAttributes,
  verifyLoginCode,
  verifySessionValue,
} from "./consoleSession.ts";
import { CONSOLE_AUTH_PATHS, handleConsoleAuth, safeNextPath } from "./consoleSignin.ts";

const TOKEN = "unit-console-signin-not-a-live-token";
const CONSOLE = "http://127.0.0.1:3010";

async function withTokenFile(present: boolean, run: () => Promise<void>): Promise<void> {
  const dir = mkdtempSync(path.join(tmpdir(), "ov-signin-"));
  const file = path.join(dir, "admin_token");
  const prevPath = process.env.OPENVAULT_ADMIN_TOKEN_PATH;
  const prevHome = process.env.OPENVAULT_HOME;
  process.env.OPENVAULT_ADMIN_TOKEN_PATH = file;
  delete process.env.OPENVAULT_HOME;
  if (present) writeFileSync(file, `${TOKEN}\n`, "utf8");
  try {
    await run();
  } finally {
    if (prevPath === undefined) delete process.env.OPENVAULT_ADMIN_TOKEN_PATH;
    else process.env.OPENVAULT_ADMIN_TOKEN_PATH = prevPath;
    if (prevHome === undefined) delete process.env.OPENVAULT_HOME;
    else process.env.OPENVAULT_HOME = prevHome;
    rmSync(dir, { recursive: true, force: true });
  }
}

function request(
  pathAndQuery: string,
  init: { method?: string; headers?: Record<string, string>; body?: string; base?: string } = {},
): NextRequest {
  const base = init.base ?? CONSOLE;
  return new NextRequest(`${base}${pathAndQuery}`, {
    method: init.method ?? "GET",
    headers: { host: new URL(base).host, ...(init.headers ?? {}) },
    body: init.body,
  });
}

function fromPage(extra: Record<string, string> = {}): Record<string, string> {
  return {
    origin: CONSOLE,
    "sec-fetch-site": "same-origin",
    "content-type": "application/json",
    ...extra,
  };
}

function signIn(token: string, headers: Record<string, string> = fromPage()) {
  return handleConsoleAuth(
    request("/console/login", { method: "POST", headers, body: JSON.stringify({ token }) }),
  );
}

/** The session cookie a response sets, or null. */
function setCookie(res: Response): string | null {
  const raw = res.headers.get("set-cookie");
  if (!raw || !raw.startsWith(`${CONSOLE_SESSION_COOKIE}=`)) return null;
  return raw;
}

function cookieValue(raw: string): string {
  return raw.slice(`${CONSOLE_SESSION_COOKIE}=`.length).split(";")[0] ?? "";
}

function assertNoSecret(res: Response, body: string): void {
  assert.equal(body.includes(TOKEN), false);
  for (const [, value] of res.headers) assert.equal(value.includes(TOKEN), false);
}

/* ── consoleSession.ts ─────────────────────────────────────────────── */

test("a login code is good for ten minutes and only for this token", () => {
  const now = 1_800_000_000;
  const code = mintLoginCode(TOKEN, now);
  assert.match(code, /^\d{10}\.[0-9a-f]{64}$/);
  assert.equal(verifyLoginCode(code, TOKEN, now), true);
  assert.equal(verifyLoginCode(code, TOKEN, now + LOGIN_CODE_TTL_S), true);
  assert.equal(verifyLoginCode(code, TOKEN, now + LOGIN_CODE_TTL_S + 1), false);
  // Stamped up to a minute ahead is clock skew; more is refused.
  assert.equal(verifyLoginCode(mintLoginCode(TOKEN, now + 60), TOKEN, now), true);
  assert.equal(verifyLoginCode(mintLoginCode(TOKEN, now + 61), TOKEN, now), false);
  assert.equal(verifyLoginCode(code, "another-token", now), false);
  assert.equal(verifyLoginCode(code, "", now), false);
  // A session value is not a login code, and the other way round.
  assert.equal(verifyLoginCode(mintSessionValue(TOKEN, now), TOKEN, now), false);
  assert.equal(verifySessionValue(code, TOKEN, now), false);
  for (const bad of [
    null,
    undefined,
    "",
    "abc",
    code.toUpperCase(),
    `${code}.x`,
    `x${code}`,
    code.slice(0, -2),
    `${now}.${"0".repeat(64)}`,
    `-${code}`,
  ]) {
    assert.equal(verifyLoginCode(bad, TOKEN, now), false, String(bad));
  }
});

test("a session lasts thirty days and dies when the admin token changes", () => {
  const now = 1_800_000_000;
  const value = mintSessionValue(TOKEN, now);
  assert.equal(verifySessionValue(value, TOKEN, now), true);
  assert.equal(verifySessionValue(value, TOKEN, now + SESSION_TTL_S), true);
  assert.equal(verifySessionValue(value, TOKEN, now + SESSION_TTL_S + 1), false);
  assert.equal(verifySessionValue(value, "rotated-admin-token", now), false);
  assert.equal(value.includes(TOKEN), false);
});

test("a pasted token must match exactly", () => {
  assert.equal(pastedTokenMatches(TOKEN, TOKEN), true);
  for (const pasted of ["", `${TOKEN}x`, TOKEN.slice(1), TOKEN.toUpperCase(), ` ${TOKEN}`]) {
    assert.equal(pastedTokenMatches(pasted, TOKEN), false, JSON.stringify(pasted));
  }
  assert.equal(pastedTokenMatches(TOKEN, ""), false);
});

test("the cookie is HttpOnly, SameSite=Strict, host-only and whole-console", () => {
  assert.deepEqual(sessionCookieAttributes(), {
    httpOnly: true,
    sameSite: "strict",
    path: "/",
    maxAge: SESSION_TTL_S,
    secure: false,
  });
  assert.equal(sessionCookieAttributes(0).maxAge, 0);
});

test("the next path after sign-in stays inside the console", () => {
  assert.equal(safeNextPath("/vault"), "/vault");
  assert.equal(safeNextPath("/keys#byok"), "/keys#byok");
  assert.equal(safeNextPath("/settings?x=1"), "/settings?x=1");
  for (const bad of [
    null,
    "",
    "vault",
    "//evil.example",
    "/\\evil.example",
    "\\\\evil.example",
    "https://evil.example",
    "javascript:alert(1)",
    "/console/login?code=x",
  ]) {
    assert.equal(safeNextPath(bad), "/", String(bad));
  }
});

/* ── POST /console/login (paste once) ──────────────────────────────── */

test("pasting the right token from the console page signs the browser in", async () => {
  await withTokenFile(true, async () => {
    const res = await signIn(`  ${TOKEN}\n`);
    assert.equal(res.status, 200);
    const body = await res.text();
    assert.deepEqual(JSON.parse(body), { signed_in: true });
    assertNoSecret(res, body);
    assert.equal(res.headers.get("cache-control"), "no-store");
    const raw = setCookie(res);
    assert.ok(raw, "sets the session cookie");
    assert.match(raw, /HttpOnly/i);
    assert.match(raw, /SameSite=strict/i);
    assert.match(raw, /Path=\//);
    assert.match(raw, new RegExp(`Max-Age=${SESSION_TTL_S}`));
    assert.doesNotMatch(raw, /Domain=/i);
    assert.equal(verifySessionValue(cookieValue(raw), TOKEN), true);
  });
});

test("a wrong token, a foreign page or no token file signs nobody in", async () => {
  await withTokenFile(true, async () => {
    const wrong = await signIn("not-the-token");
    assert.equal(wrong.status, 401);
    assert.equal(setCookie(wrong), null);
    assertNoSecret(wrong, await wrong.text());

    const malformed = await handleConsoleAuth(
      request("/console/login", { method: "POST", headers: fromPage(), body: "{" }),
    );
    assert.equal(malformed.status, 401);
    assert.equal(setCookie(malformed), null);

    for (const headers of [
      { "content-type": "application/json" },
      fromPage({ origin: "http://127.0.0.1:8080" }),
      fromPage({ origin: "http://localhost:3010" }),
      fromPage({ "sec-fetch-site": "same-site" }),
      fromPage({ "sec-fetch-site": "cross-site", origin: "http://evil.example" }),
    ]) {
      const res = await signIn(TOKEN, headers);
      assert.equal(res.status, 403, JSON.stringify(headers));
      assert.equal(setCookie(res), null);
    }

    // DNS rebinding: the bound URL is loopback, the Host header is not.
    const rebound = await handleConsoleAuth(
      request("/console/login", {
        method: "POST",
        headers: fromPage({ host: "evil.example:3010", origin: "http://evil.example:3010" }),
        body: JSON.stringify({ token: TOKEN }),
      }),
    );
    assert.equal(rebound.status, 403);
    assert.equal(setCookie(rebound), null);

    const remote = await handleConsoleAuth(
      request("/console/login", {
        method: "POST",
        base: "http://192.168.1.20:3010",
        headers: fromPage({ origin: "http://192.168.1.20:3010" }),
        body: JSON.stringify({ token: TOKEN }),
      }),
    );
    assert.equal(remote.status, 403);
    assert.equal(setCookie(remote), null);
  });
  await withTokenFile(false, async () => {
    const res = await signIn(TOKEN);
    assert.equal(res.status, 503);
    assert.equal(setCookie(res), null);
  });
});

/* ── GET /console/login?code= (sign-in link) ───────────────────────── */

test("a fresh sign-in link sets the cookie and lands on the asked page", async () => {
  await withTokenFile(true, async () => {
    const code = mintLoginCode(TOKEN);
    const res = await handleConsoleAuth(
      request(`/console/login?code=${code}&next=${encodeURIComponent("/vault")}`),
    );
    assert.equal(res.status, 303);
    assert.equal(res.headers.get("location"), `${CONSOLE}/vault`);
    assert.equal(res.headers.get("referrer-policy"), "no-referrer");
    assert.equal(res.headers.get("cache-control"), "no-store");
    const raw = setCookie(res);
    assert.ok(raw);
    assert.equal(verifySessionValue(cookieValue(raw), TOKEN), true);

    // The redirect keeps the loopback name the browser used.
    const viaLocalhost = await handleConsoleAuth(
      request(`/console/login?code=${code}`, { base: "http://localhost:3010" }),
    );
    assert.equal(viaLocalhost.headers.get("location"), "http://localhost:3010/");

    // An off-site next is ignored.
    const offsite = await handleConsoleAuth(
      request(`/console/login?code=${code}&next=${encodeURIComponent("//evil.example/x")}`),
    );
    assert.equal(offsite.headers.get("location"), `${CONSOLE}/`);
  });
});

test("an old, foreign or missing link code sends the browser to Settings, signed out", async () => {
  await withTokenFile(true, async () => {
    const now = nowSeconds();
    for (const code of [
      mintLoginCode(TOKEN, now - LOGIN_CODE_TTL_S - 5),
      mintLoginCode("another-token", now),
      mintSessionValue(TOKEN, now),
      "",
      "garbage",
    ]) {
      const res = await handleConsoleAuth(request(`/console/login?code=${code}&next=/vault`));
      assert.equal(res.status, 303, code);
      assert.equal(res.headers.get("location"), `${CONSOLE}/settings?signin=expired`);
      assert.equal(setCookie(res), null, code);
    }
    const noCode = await handleConsoleAuth(request("/console/login"));
    assert.equal(noCode.headers.get("location"), `${CONSOLE}/settings?signin=expired`);

    const rebound = await handleConsoleAuth(
      request(`/console/login?code=${mintLoginCode(TOKEN)}`, {
        headers: { host: "evil.example:3010" },
      }),
    );
    assert.equal(rebound.status, 403);
    assert.equal(setCookie(rebound), null);
  });
  await withTokenFile(false, async () => {
    const res = await handleConsoleAuth(request(`/console/login?code=${mintLoginCode(TOKEN)}`));
    assert.equal(res.headers.get("location"), `${CONSOLE}/settings?signin=expired`);
    assert.equal(setCookie(res), null);
  });
});

/* ── /console/session and /console/logout ──────────────────────────── */

test("the session endpoint says whether this browser is signed in, and nothing else", async () => {
  await withTokenFile(true, async () => {
    const out = await handleConsoleAuth(request("/console/session"));
    assert.equal(out.status, 200);
    assert.deepEqual(await out.json(), { signed_in: false, ready: true });

    const value = mintSessionValue(TOKEN);
    const signed = await handleConsoleAuth(
      request("/console/session", { headers: { cookie: `${CONSOLE_SESSION_COOKIE}=${value}` } }),
    );
    const body = await signed.text();
    assert.deepEqual(JSON.parse(body), { signed_in: true, ready: true });
    assertNoSecret(signed, body);
    assert.equal(body.includes(value), false);

    const stale = await handleConsoleAuth(
      request("/console/session", {
        headers: {
          cookie: `${CONSOLE_SESSION_COOKIE}=${mintSessionValue(TOKEN, nowSeconds() - SESSION_TTL_S - 1)}`,
        },
      }),
    );
    assert.deepEqual(await stale.json(), { signed_in: false, ready: true });

    const post = await handleConsoleAuth(request("/console/session", { method: "POST", headers: fromPage() }));
    assert.equal(post.status, 405);
    const rebound = await handleConsoleAuth(
      request("/console/session", { headers: { host: "evil.example:3010" } }),
    );
    assert.equal(rebound.status, 403);
  });
  await withTokenFile(false, async () => {
    const res = await handleConsoleAuth(request("/console/session"));
    assert.deepEqual(await res.json(), { signed_in: false, ready: false });
  });
});

test("sign-out clears the cookie, only from the console page", async () => {
  await withTokenFile(true, async () => {
    const res = await handleConsoleAuth(
      request("/console/logout", { method: "POST", headers: fromPage() }),
    );
    assert.equal(res.status, 200);
    const raw = setCookie(res);
    assert.ok(raw);
    assert.equal(cookieValue(raw), "");
    assert.match(raw, /Max-Age=0/);

    const foreign = await handleConsoleAuth(
      request("/console/logout", {
        method: "POST",
        headers: fromPage({ origin: "http://127.0.0.1:8080", "sec-fetch-site": "same-site" }),
      }),
    );
    assert.equal(foreign.status, 403);
    assert.equal(setCookie(foreign), null);
    const get = await handleConsoleAuth(request("/console/logout"));
    assert.equal(get.status, 405);
  });
});

/* ── Middleware wiring and headers ─────────────────────────────────── */

test("the middleware answers the sign-in paths itself", async () => {
  for (const p of CONSOLE_AUTH_PATHS) {
    assert.equal(proxyConfig.matcher.includes(p), true, p);
  }
  assert.equal(proxyConfig.matcher.includes("/api/provider-cards"), true);
  await withTokenFile(true, async () => {
    const res = await proxy(request("/console/session"));
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { signed_in: false, ready: true });
    // Pages are not touched.
    const page = await proxy(request("/settings"));
    assert.equal(page.headers.get("x-middleware-next"), "1");
    assert.equal(page.headers.get("x-middleware-override-headers"), null);
  });
});

test("next.config refuses framing and makes /OV-API a plain 404", async () => {
  const mod = (await import(new URL("../../../next.config.mjs", import.meta.url).href)) as {
    default: {
      experimental?: { caseSensitiveRoutes?: boolean };
      headers: () => Promise<Array<{ source: string; headers: Array<{ key: string; value: string }> }>>;
    };
  };
  const cfg = mod.default;
  assert.equal(cfg.experimental?.caseSensitiveRoutes, true);
  const all = (await cfg.headers()).find((row) => row.source === "/:path*");
  assert.ok(all);
  const byKey = new Map(all.headers.map((h) => [h.key.toLowerCase(), h.value]));
  assert.equal(byKey.get("x-frame-options"), "DENY");
  assert.match(byKey.get("content-security-policy") ?? "", /frame-ancestors 'none'/);
});
