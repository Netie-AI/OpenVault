/**
 * Console sign-in: the session value, the sign-in link code, the
 * /console/login and /console/session handlers, the middleware wiring and the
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
  CONSOLE_SESSION_HEADER,
  LOGIN_CODE_TTL_S,
  SESSION_TTL_S,
  mintLoginCode,
  mintSessionValue,
  nowSeconds,
  pastedTokenMatches,
  verifyLoginCode,
  verifySessionValue,
} from "./consoleSession.ts";
import { CONSOLE_AUTH_PATHS, handleConsoleAuth } from "./consoleSignin.ts";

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

function post(body: unknown, headers: Record<string, string> = fromPage(), base?: string) {
  return handleConsoleAuth(
    request("/console/login", {
      method: "POST",
      headers,
      body: typeof body === "string" ? body : JSON.stringify(body),
      base,
    }),
  );
}

function assertNoSecret(res: Response, body: string): void {
  assert.equal(body.includes(TOKEN), false);
  for (const [, value] of res.headers) assert.equal(value.includes(TOKEN), false);
}

function assertNoCookie(res: Response): void {
  assert.equal(res.headers.get("set-cookie"), null);
}

/** A good sign-in answer: a fresh session value in a no-store body, no cookie. */
async function assertSignedIn(res: Response): Promise<string> {
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("cache-control"), "no-store");
  assertNoCookie(res);
  const text = await res.text();
  assertNoSecret(res, text);
  const body = JSON.parse(text) as { signed_in: boolean; session: string; expires_in: number };
  assert.equal(body.signed_in, true);
  assert.equal(body.expires_in, SESSION_TTL_S);
  assert.equal(verifySessionValue(body.session, TOKEN), true);
  return body.session;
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
    ` ${code}`,
    `${code}\n`,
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

test("a code or session with a non-canonical timestamp is refused", () => {
  const now = 1_800_000_000;
  for (const [mint, check] of [
    [mintLoginCode, verifyLoginCode],
    [mintSessionValue, verifySessionValue],
  ] as const) {
    const good = mint(TOKEN, now);
    const [ts, mac] = good.split(".");
    assert.equal(check(good, TOKEN, now), true);
    // Same number, same MAC, different spelling.
    assert.equal(check(`0${ts}.${mac}`, TOKEN, now), false);
    assert.equal(check(`00${ts}.${mac}`, TOKEN, now), false);
  }
});

test("a pasted token must match exactly", () => {
  assert.equal(pastedTokenMatches(TOKEN, TOKEN), true);
  for (const pasted of ["", `${TOKEN}x`, TOKEN.slice(1), TOKEN.toUpperCase(), ` ${TOKEN}`]) {
    assert.equal(pastedTokenMatches(pasted, TOKEN), false, JSON.stringify(pasted));
  }
  assert.equal(pastedTokenMatches(TOKEN, ""), false);
});

/* ── POST /console/login ───────────────────────────────────────────── */

test("pasting the right token from the console page returns a session value, not a cookie", async () => {
  await withTokenFile(true, async () => {
    await assertSignedIn(await post({ token: `  ${TOKEN}\n` }));
  });
});

test("a fresh sign-in link code returns a session value", async () => {
  await withTokenFile(true, async () => {
    await assertSignedIn(await post({ code: mintLoginCode(TOKEN) }));
    // A code stamped nine minutes ago still works.
    await assertSignedIn(await post({ code: mintLoginCode(TOKEN, nowSeconds() - 540) }));
  });
});

test("an old, foreign, wrong-purpose or broken code signs nobody in", async () => {
  await withTokenFile(true, async () => {
    const now = nowSeconds();
    for (const code of [
      mintLoginCode(TOKEN, now - LOGIN_CODE_TTL_S - 5),
      mintLoginCode("another-token", now),
      mintSessionValue(TOKEN, now),
      "",
      "garbage",
      TOKEN,
    ]) {
      const res = await post({ code });
      assert.equal(res.status, 401, code.slice(0, 12));
      assertNoCookie(res);
      const text = await res.text();
      assertNoSecret(res, text);
      assert.equal(text.includes("session"), false);
    }
  });
});

test("a wrong token, a foreign page or no token file signs nobody in", async () => {
  await withTokenFile(true, async () => {
    const wrong = await post({ token: "not-the-token" });
    assert.equal(wrong.status, 401);
    assertNoCookie(wrong);
    assertNoSecret(wrong, await wrong.text());

    for (const body of ["{", "null", "[]", "{}", JSON.stringify({ token: 1 })]) {
      const res = await post(body);
      assert.equal(res.status, 401, body);
    }

    for (const headers of [
      { "content-type": "application/json" },
      fromPage({ origin: "http://127.0.0.1:8080" }),
      fromPage({ origin: "http://localhost:3010" }),
      fromPage({ "sec-fetch-site": "same-site" }),
      fromPage({ "sec-fetch-site": "cross-site", origin: "http://evil.example" }),
    ]) {
      const res = await post({ token: TOKEN }, headers);
      assert.equal(res.status, 403, JSON.stringify(headers));
      assertNoCookie(res);
      assert.equal((await res.text()).includes("session"), false);
    }

    // DNS rebinding: the bound URL is loopback, the Host header is not.
    const rebound = await post(
      { token: TOKEN },
      fromPage({ host: "evil.example:3010", origin: "http://evil.example:3010" }),
    );
    assert.equal(rebound.status, 403);

    const remote = await post(
      { token: TOKEN },
      fromPage({ origin: "http://192.168.1.20:3010" }),
      "http://192.168.1.20:3010",
    );
    assert.equal(remote.status, 403);
  });
  await withTokenFile(false, async () => {
    const res = await post({ token: TOKEN });
    assert.equal(res.status, 503);
    assertNoCookie(res);
  });
});

test("sign-in only works with Host 127.0.0.1, not localhost or [::1]", async () => {
  await withTokenFile(true, async () => {
    for (const base of ["http://localhost:3010", "http://[::1]:3010"]) {
      const host = new URL(base).host;
      const res = await post({ token: TOKEN }, fromPage({ origin: base, host }), base);
      assert.equal(res.status, 403, base);
      assert.match(await res.text(), /127\.0\.0\.1/);
      const code = await post({ code: mintLoginCode(TOKEN) }, fromPage({ origin: base, host }), base);
      assert.equal(code.status, 403, base);
      const session = await handleConsoleAuth(request("/console/session", { base }));
      assert.equal(session.status, 403, base);
    }
    // The bound URL is 127.0.0.1 but the browser dialed localhost.
    const named = await post(
      { token: TOKEN },
      fromPage({ host: "localhost:3010", origin: "http://localhost:3010" }),
    );
    assert.equal(named.status, 403);
  });
});

test("an oversized sign-in body is refused before it is read", async () => {
  await withTokenFile(true, async () => {
    const big = await post({ token: TOKEN, pad: "x".repeat(5000) });
    assert.equal(big.status, 401);
    const declared = await handleConsoleAuth(
      request("/console/login", {
        method: "POST",
        headers: fromPage({ "content-length": "999999" }),
        body: JSON.stringify({ token: TOKEN }),
      }),
    );
    assert.equal(declared.status, 401);
  });
});

test("only POST signs in; GET /console/login does nothing", async () => {
  await withTokenFile(true, async () => {
    const get = await handleConsoleAuth(request(`/console/login?code=${mintLoginCode(TOKEN)}`));
    assert.equal(get.status, 405);
    assertNoCookie(get);
    assert.equal(get.headers.get("location"), null);
  });
});

/* ── GET /console/session ──────────────────────────────────────────── */

test("the session endpoint checks the session header and says nothing else", async () => {
  await withTokenFile(true, async () => {
    const out = await handleConsoleAuth(request("/console/session"));
    assert.equal(out.status, 200);
    assert.equal(out.headers.get("cache-control"), "no-store");
    assert.deepEqual(await out.json(), { signed_in: false, ready: true });

    const value = mintSessionValue(TOKEN);
    const signed = await handleConsoleAuth(
      request("/console/session", { headers: { [CONSOLE_SESSION_HEADER]: value } }),
    );
    const body = await signed.text();
    assert.deepEqual(JSON.parse(body), { signed_in: true, ready: true });
    assertNoSecret(signed, body);
    assert.equal(body.includes(value), false);

    for (const bad of [
      mintSessionValue(TOKEN, nowSeconds() - SESSION_TTL_S - 1),
      mintSessionValue("rotated-admin-token"),
      mintLoginCode(TOKEN),
      "garbage",
    ]) {
      const res = await handleConsoleAuth(
        request("/console/session", { headers: { [CONSOLE_SESSION_HEADER]: bad } }),
      );
      assert.deepEqual(await res.json(), { signed_in: false, ready: true }, bad.slice(0, 12));
    }

    // The old cookie no longer counts.
    const cookie = await handleConsoleAuth(
      request("/console/session", { headers: { cookie: `ov_console=${value}` } }),
    );
    assert.deepEqual(await cookie.json(), { signed_in: false, ready: true });

    const postSession = await handleConsoleAuth(
      request("/console/session", { method: "POST", headers: fromPage() }),
    );
    assert.equal(postSession.status, 405);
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

test("there is no sign-out endpoint: signing out forgets the value in the browser", async () => {
  await withTokenFile(true, async () => {
    assert.equal(CONSOLE_AUTH_PATHS.includes("/console/logout"), false);
    assert.equal(proxyConfig.matcher.includes("/console/logout"), false);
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
    const signIn = await proxy(
      request("/console/login", {
        method: "POST",
        headers: fromPage(),
        body: JSON.stringify({ token: TOKEN }),
      }),
    );
    await assertSignedIn(signIn);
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
