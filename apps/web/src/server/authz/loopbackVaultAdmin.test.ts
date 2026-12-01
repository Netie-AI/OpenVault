/**
 * Loopback console attaches the admin file token for vault bootstrap, and for
 * console admin routes only from a signed-in browser on the console page at
 * http://127.0.0.1 (same-origin proof plus the X-OpenVault-Console session
 * header, which only that page's own code can send).
 * Fixture token only. No live credential. No network.
 *
 * Run: npx tsx --test src/server/authz/loopbackVaultAdmin.test.ts
 */

import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { test } from "node:test";
import { tmpdir } from "node:os";
import path from "node:path";
import { NextRequest } from "next/server";

import {
  CONSOLE_SESSION_HEADER,
  SESSION_TTL_S,
  mintLoginCode,
  mintSessionValue,
  nowSeconds,
} from "./consoleSession.ts";
import { attachLoopbackAdminForConsoleRoute, runAuthzPipeline } from "./pipeline.ts";
import {
  applyLoopbackAdminHeader,
  bootstrapCallerAllowed,
  consoleOriginMatches,
  consoleReadIsSameOrigin,
  hostHeaderIsLoopback,
  hostHeaderIsSignInHost,
  isConsoleAdminPath,
  isLoopbackConsoleRead,
  isLoopbackConsoleWrite,
  isLoopbackVaultBootstrap,
  localAdminTokenPath,
  loopbackAdminAllowed,
  readLocalAdminToken,
  sanitizeAdminToken,
  vaultBackendPath,
} from "./loopbackVaultAdmin.ts";

const TOKEN = "unit-loopback-admin-not-a-live-token";
const CALLER = "caller-supplied-not-the-file";

const SESSION_HEADER = CONSOLE_SESSION_HEADER.toLowerCase();

/** The session value a browser holds after signing in with the fixture token. */
function session(token = TOKEN, nowS = nowSeconds()): string {
  return mintSessionValue(token, nowS);
}

/** Request headers of a signed-in console page. */
function signedIn(extra: Record<string, string> = {}): Record<string, string> {
  return { [SESSION_HEADER]: session(), ...extra };
}

function upstreamAdmin(res: Response): string | null {
  return res.headers.get("x-middleware-request-x-openvault-admin");
}

function assertTokenNotInBody(res: Response, token: string): Promise<void> {
  return res.text().then((body) => {
    assert.equal(body.includes(token), false);
  });
}

/** The rewrite header is the only place the fixture may appear. Next strips it. */
function assertTokenOnlyOnRewrite(res: Response, token: string): void {
  for (const [key, value] of res.headers) {
    if (!value.includes(token)) continue;
    assert.equal(key, "x-middleware-request-x-openvault-admin");
  }
}

async function withTokenFile(
  present: "token" | "empty" | "missing" | "broken",
  run: () => Promise<void>,
): Promise<void> {
  const dir = mkdtempSync(path.join(tmpdir(), "ov-admin-"));
  const file = path.join(dir, "admin_token");
  const prevPath = process.env.OPENVAULT_ADMIN_TOKEN_PATH;
  const prevHome = process.env.OPENVAULT_HOME;
  const prevTrust = process.env.OPENVAULT_TRUST_PROXY;
  process.env.OPENVAULT_ADMIN_TOKEN_PATH = file;
  delete process.env.OPENVAULT_HOME;
  if (present === "token") writeFileSync(file, `${TOKEN}\n`, "utf8");
  if (present === "empty") writeFileSync(file, " \n", "utf8");
  if (present === "broken") writeFileSync(file, `${TOKEN}\nsecond`, "utf8");
  try {
    await run();
  } finally {
    if (prevPath === undefined) delete process.env.OPENVAULT_ADMIN_TOKEN_PATH;
    else process.env.OPENVAULT_ADMIN_TOKEN_PATH = prevPath;
    if (prevHome === undefined) delete process.env.OPENVAULT_HOME;
    else process.env.OPENVAULT_HOME = prevHome;
    if (prevTrust === undefined) delete process.env.OPENVAULT_TRUST_PROXY;
    else process.env.OPENVAULT_TRUST_PROXY = prevTrust;
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * A real client always sends Host, and it names what the client dialed. The
 * default follows the URL so existing cases keep meaning "a console request";
 * a case that wants a different Host passes `host` itself.
 */
function call(url: string, method = "GET", headers: Record<string, string> = {}) {
  const withHost = { host: new URL(url).host, ...headers };
  return runAuthzPipeline(new NextRequest(url, { method, headers: withHost }), {
    enforce: true,
  });
}

/** What `next start -H 127.0.0.1 --port 3010` hands the middleware for ANY Host. */
const BOUND_URL = "http://127.0.0.1:3010";

function assertTokenNowhere(res: Response, token: string): void {
  for (const [, value] of res.headers) {
    assert.equal(value.includes(token), false);
  }
}

test("handshake decide POST and mesh config PUT are console writes; nothing near them is", () => {
  for (const [method, route] of [
    ["POST", "/ov-api/api/local/handshake/abc/decide"],
    ["POST", "/ov-api/api/local/handshake/abc/decide/"],
    ["PUT", "/ov-api/api/local/mesh/config"],
  ]) {
    assert.equal(isLoopbackConsoleWrite(method, route), true, `${method} ${route}`);
  }
  for (const [method, route] of [
    ["POST", "/ov-api/api/local/handshake"],
    ["GET", "/ov-api/api/local/handshake/abc/decide"],
    ["GET", "/ov-api/api/local/mesh/config"],
    ["POST", "/ov-api/api/local/mesh/config"],
    ["PUT", "/ov-api/api/local/handshake/abc/decide"],
    ["POST", "/ov-api/api/local/handshake/x/decide/extra"],
    ["POST", "/ov-api/api/local/handshake/a/b/decide"],
    ["PUT", "/ov-api/api/local/mesh"],
  ]) {
    assert.equal(isLoopbackConsoleWrite(method, route), false, `${method} ${route}`);
  }
  const ok = {
    urlHost: "127.0.0.1",
    hostHeader: "127.0.0.1:3010",
    origin: "http://127.0.0.1:3010",
    fetchSite: "same-origin",
    session: session(),
  };
  assert.equal(
    loopbackAdminAllowed({ ...ok, method: "POST", pathname: "/ov-api/api/local/handshake/abc/decide" }),
    true,
  );
  assert.equal(
    loopbackAdminAllowed({ ...ok, method: "PUT", pathname: "/ov-api/api/local/mesh/config" }),
    true,
  );
  assert.equal(
    loopbackAdminAllowed({ ...ok, origin: "http://evil.example", method: "PUT", pathname: "/ov-api/api/local/mesh/config" }),
    false,
  );
  assert.equal(
    loopbackAdminAllowed({ ...ok, method: "POST", pathname: "/ov-api/api/local/handshake" }),
    false,
  );
});

test("bootstrap paths are exact", () => {
  assert.equal(vaultBackendPath("/ov-api/api/vault/status"), "/api/vault/status");
  assert.equal(vaultBackendPath("/ov-api/api/../api/keys"), "");
  assert.equal(isLoopbackVaultBootstrap("GET", "/ov-api/api/vault/status"), true);
  assert.equal(isLoopbackVaultBootstrap("get", "/api/vault/status/"), true);
  assert.equal(isLoopbackVaultBootstrap("POST", "/ov-api/api/vault/unseal"), true);
  assert.equal(
    isLoopbackVaultBootstrap("POST", "/ov-api/api/vault/webauthn/unseal/begin"),
    true,
  );
  assert.equal(
    isLoopbackVaultBootstrap("POST", "/ov-api/api/vault/webauthn/unseal/finish"),
    true,
  );
  // The key list needs a signed-in browser since the sign-in change.
  assert.equal(isLoopbackVaultBootstrap("GET", "/ov-api/api/keys"), false);
  assert.equal(isLoopbackVaultBootstrap("GET", "/ov-api/api/keys?x=1"), false);
  assert.equal(isLoopbackVaultBootstrap("POST", "/ov-api/api/keys"), false);
  assert.equal(isLoopbackVaultBootstrap("GET", "/ov-api/api/keys/abc/secret"), false);
  assert.equal(isLoopbackVaultBootstrap("POST", "/ov-api/api/vault/lock"), false);
  assert.equal(
    isLoopbackVaultBootstrap("POST", "/ov-api/api/vault/webauthn/register/begin"),
    false,
  );
  // #204's masked reads are console reads now: they need the session, not bootstrap.
  for (const route of [
    "/ov-api/api/keys/packs",
    "/ov-api/api/keys/abc123/health?window=24h",
    "/ov-api/api/secrets",
    "/ov-api/api/vault/env-scan",
  ]) {
    assert.equal(isLoopbackVaultBootstrap("GET", route), false, route);
    assert.equal(isLoopbackConsoleRead("GET", route), true, route);
  }
  assert.equal(isLoopbackVaultBootstrap("HEAD", "/ov-api/api/vault/status"), false);
  assert.equal(sanitizeAdminToken(`  ${TOKEN}\n`), TOKEN);
  assert.equal(sanitizeAdminToken(`${TOKEN}\nnope`), "");
  assert.equal(sanitizeAdminToken(""), "");
});

test("token path follows the vault home override", () => {
  const home = localAdminTokenPath(
    { NODE_ENV: "test", OPENVAULT_HOME: "~/vault-home", OPENVAULT_ADMIN_TOKEN_PATH: "" },
    "/home/founder",
  );
  assert.equal(home, path.join("/home/founder", "vault-home", "admin_token"));
  const override = localAdminTokenPath(
    { NODE_ENV: "test", OPENVAULT_ADMIN_TOKEN_PATH: "~/secret-file" },
    "/home/founder",
  );
  assert.equal(override, path.join("/home/founder", "secret-file"));
});

test("apply refuses a non-loopback host and a mutation", () => {
  const headers = new Headers();
  assert.equal(
    applyLoopbackAdminHeader(headers, {
      method: "GET",
      pathname: "/ov-api/api/vault/status",
      urlHost: "203.0.113.10",
      hostHeader: "127.0.0.1:3010",
      token: TOKEN,
    }),
    false,
  );
  assert.equal(headers.get("x-openvault-admin"), null);
  assert.equal(
    applyLoopbackAdminHeader(headers, {
      method: "POST",
      pathname: "/ov-api/api/keys",
      urlHost: "127.0.0.1",
      hostHeader: "127.0.0.1:3010",
      token: TOKEN,
    }),
    false,
  );
  assert.equal(headers.get("x-openvault-admin"), null);
  // The key list without a session gets nothing; the vault status does.
  assert.equal(
    applyLoopbackAdminHeader(headers, {
      method: "GET",
      pathname: "/ov-api/api/keys",
      urlHost: "127.0.0.1",
      hostHeader: "127.0.0.1:3010",
      fetchSite: "same-origin",
      token: TOKEN,
    }),
    false,
  );
  assert.equal(headers.get("x-openvault-admin"), null);
  assert.equal(
    applyLoopbackAdminHeader(headers, {
      method: "GET",
      pathname: "/ov-api/api/vault/status",
      urlHost: "127.0.0.1",
      hostHeader: "127.0.0.1:3010",
      token: TOKEN,
    }),
    true,
  );
  assert.equal(headers.get("x-openvault-admin"), TOKEN);
});

test("loopback bootstrap attaches; console admin routes need a same-origin proof and the session header", async () => {
  await withTokenFile("token", async () => {
    assert.equal(readLocalAdminToken(), TOKEN);

    const status = await call("http://127.0.0.1:3010/ov-api/api/vault/status?fresh=1");
    assert.equal(status.status, 200);
    assert.equal(upstreamAdmin(status), TOKEN);
    assertTokenOnlyOnRewrite(status, TOKEN);

    const unseal = await call("http://127.0.0.1:3010/ov-api/api/vault/unseal", "POST", {
      origin: "http://127.0.0.1:3010",
      "content-type": "application/json",
    });
    assert.equal(upstreamAdmin(unseal), TOKEN);

    const helloBegin = await call(
      "http://127.0.0.1:3010/ov-api/api/vault/webauthn/unseal/begin",
      "POST",
      { origin: "http://127.0.0.1:3010" },
    );
    assert.equal(upstreamAdmin(helloBegin), TOKEN);
    // A page on another loopback name or port is not the console page.
    const helloOther = await call(
      "http://127.0.0.1:3010/ov-api/api/vault/webauthn/unseal/begin",
      "POST",
      { origin: "http://localhost:3010" },
    );
    assert.equal(upstreamAdmin(helloOther), null);
    const helloFinish = await call(
      "http://127.0.0.1:3010/ov-api/api/vault/webauthn/unseal/finish",
      "POST",
      { origin: "http://127.0.0.1:3010" },
    );
    assert.equal(upstreamAdmin(helloFinish), TOKEN);

    // The key list is a console read now: no session, no header.
    const listed = await call("http://127.0.0.1:3010/ov-api/api/keys", "GET", {
      "sec-fetch-site": "same-origin",
    });
    assert.equal(upstreamAdmin(listed), null);
    const listedSigned = await call(
      "http://127.0.0.1:3010/ov-api/api/keys",
      "GET",
      signedIn({ "sec-fetch-site": "same-origin" }),
    );
    assert.equal(upstreamAdmin(listedSigned), TOKEN);

    const v6 = await call("http://[::1]:3010/ov-api/api/vault/status");
    assert.equal(upstreamAdmin(v6), TOKEN);

    // A read with no Sec-Fetch-Site (curl, an old client) has no proof, session or not.
    const secret = await call(
      "http://127.0.0.1:3010/ov-api/api/keys/abc/secret",
      "GET",
      signedIn(),
    );
    assert.equal(upstreamAdmin(secret), null);
    // The signed-in console page's own fetch says same-origin, so reveal
    // attaches (founder decision 2026-11-30: reveal included).
    const reveal = await call(
      "http://127.0.0.1:3010/ov-api/api/keys/abc/secret",
      "GET",
      signedIn({ "sec-fetch-site": "same-origin" }),
    );
    assert.equal(upstreamAdmin(reveal), TOKEN);
    assertTokenOnlyOnRewrite(reveal, TOKEN);
    await assertTokenNotInBody(reveal, TOKEN);
    // Saving a key from the signed-in console page attaches (same-origin Origin).
    const create = await call(
      "http://127.0.0.1:3010/ov-api/api/keys",
      "POST",
      signedIn({ origin: "http://127.0.0.1:3010", "content-type": "application/json" }),
    );
    assert.equal(upstreamAdmin(create), TOKEN);
    assertTokenOnlyOnRewrite(create, TOKEN);
    await assertTokenNotInBody(create, TOKEN);
    // Every other console admin write from the console page attaches too
    // (founder decision 2026-11-30; before it these stayed without a header).
    const rotate = await call(
      "http://127.0.0.1:3010/ov-api/api/keys/abc/rotate",
      "POST",
      signedIn({ origin: "http://127.0.0.1:3010", "content-type": "application/json" }),
    );
    assert.equal(upstreamAdmin(rotate), TOKEN);
    const lock = await call(
      "http://127.0.0.1:3010/ov-api/api/vault/lock",
      "POST",
      signedIn({ origin: "http://127.0.0.1:3010" }),
    );
    assert.equal(upstreamAdmin(lock), TOKEN);
    const register = await call(
      "http://127.0.0.1:3010/ov-api/api/vault/webauthn/register/begin",
      "POST",
      signedIn({ origin: "http://127.0.0.1:3010" }),
    );
    assert.equal(upstreamAdmin(register), TOKEN);
    const removed = await call(
      "http://127.0.0.1:3010/ov-api/api/keys/abc",
      "DELETE",
      signedIn({ origin: "http://127.0.0.1:3010", "sec-fetch-site": "same-origin" }),
    );
    assert.equal(upstreamAdmin(removed), TOKEN);
    assertTokenOnlyOnRewrite(removed, TOKEN);

    const overwritten = await call("http://127.0.0.1:3010/ov-api/api/vault/status", "GET", {
      "x-openvault-admin": CALLER,
    });
    assert.equal(upstreamAdmin(overwritten), TOKEN);
    // A mutation outside the console admin paths keeps the caller's own header.
    const kept = await call("http://127.0.0.1:3010/ov-api/api/apikeys/abc/revoke", "POST", {
      origin: "http://127.0.0.1:3010",
      "x-openvault-admin": CALLER,
    });
    assert.equal(upstreamAdmin(kept), CALLER);
    await assertTokenNotInBody(kept, TOKEN);
    // A console key save replaces a caller value with the file token, as status does.
    const saveOver = await call(
      "http://127.0.0.1:3010/ov-api/api/keys",
      "POST",
      signedIn({ origin: "http://127.0.0.1:3010", "x-openvault-admin": CALLER }),
    );
    assert.equal(upstreamAdmin(saveOver), TOKEN);
  });
});

test("console admin paths are the four roots, their sub-paths and the GitHub token path", () => {
  for (const [method, route] of [
    ["POST", "/ov-api/api/keys"],
    ["post", "/api/keys/"],
    ["POST", "/ov-api/api/keys/cortex"],
    ["PUT", "/ov-api/api/keys"],
    ["PATCH", "/ov-api/api/keys/abc"],
    ["DELETE", "/ov-api/api/keys/abc"],
    ["POST", "/ov-api/api/keys/abc/rotate"],
    ["POST", "/ov-api/api/keys/abc/revoke"],
    ["POST", "/ov-api/api/keys/abc/precheck"],
    ["POST", "/ov-api/api/keys/precheck-all"],
    ["POST", "/ov-api/api/secrets"],
    ["POST", "/ov-api/api/secrets/passwords"],
    ["DELETE", "/ov-api/api/secrets/abc"],
    ["POST", "/ov-api/api/vault/lock"],
    ["POST", "/ov-api/api/vault/passphrase"],
    ["POST", "/ov-api/api/vault/webauthn/register/begin"],
    ["POST", "/ov-api/api/vault/ingest-env"],
    ["POST", "/ov-api/api/ship/github/pat"],
    ["DELETE", "/ov-api/api/ship/github/pat"],
    ["POST", "/api/provider-cards"],
  ]) {
    assert.equal(isLoopbackConsoleWrite(method, route), true, `${method} ${route}`);
  }
  for (const [method, route] of [
    ["GET", "/ov-api/api/keys/abc/secret"],
    ["GET", "/ov-api/api/keys/abc/health"],
    ["GET", "/ov-api/api/keys/packs"],
    ["GET", "/ov-api/api/secrets"],
    ["GET", "/ov-api/api/secrets/abc/reveal"],
    ["GET", "/ov-api/api/vault/env-scan"],
    ["GET", "/ov-api/api/keyvault/snapshot"],
  ]) {
    assert.equal(isLoopbackConsoleRead(method, route), true, `${method} ${route}`);
    assert.equal(isLoopbackConsoleWrite(method, route), false, `${method} ${route}`);
  }
  // Not console paths, a prefix trick, traversal (plain or encoded), odd verbs.
  for (const [method, route] of [
    ["POST", "/ov-api/api/apikeys"],
    ["POST", "/ov-api/api/apikeys/abc/revoke"],
    ["POST", "/ov-api/api/accounts/acct/keys"],
    ["POST", "/ov-api/api/accounts/acct/cortex-key"],
    ["POST", "/ov-api/keys/services"],
    ["POST", "/ov-api/keys/intermediate"],
    ["POST", "/ov-api/api/keysx"],
    ["POST", "/ov-api/api/vaultx/lock"],
    ["POST", "/ov-api/api/ship/github"],
    ["POST", "/ov-api/api/ship/github/pat/extra"],
    ["POST", "/ov-api/api/keys/../apikeys"],
    ["POST", "/ov-api/api/keys/%2e%2e/apikeys"],
    ["POST", "/ov-api/api/keys/%2E%2E%2Fapikeys"],
    ["POST", "/ov-api/api/keys/abc%2Fsecret"],
    ["POST", "/ov-api/api/keys/abc%5csecret"],
    ["HEAD", "/ov-api/api/keys/abc/secret"],
    ["OPTIONS", "/ov-api/api/keys"],
    ["GET", "/api/provider-cards"],
    ["PUT", "/api/provider-cards"],
  ]) {
    assert.equal(isLoopbackConsoleWrite(method, route), false, `${method} ${route}`);
    assert.equal(isLoopbackConsoleRead(method, route), false, `${method} ${route}`);
  }
  assert.equal(isConsoleAdminPath("/ov-api/api/keys/%2e%2e/apikeys"), false);
  assert.equal(vaultBackendPath("/ov-api/api/keys/%2F"), "");
});

test("a console read needs Sec-Fetch-Site same-origin and a matching Origin when sent", () => {
  const host = "127.0.0.1:3010";
  assert.equal(consoleReadIsSameOrigin(null, "same-origin", host), true);
  assert.equal(consoleReadIsSameOrigin(undefined, "same-origin", host), true);
  assert.equal(consoleReadIsSameOrigin("http://127.0.0.1:3010", "same-origin", host), true);
  // Another local port is same-site, not same-origin; a typed URL is none.
  for (const site of [null, undefined, "", "same-site", "cross-site", "none", "SAME-ORIGIN"]) {
    assert.equal(consoleReadIsSameOrigin(null, site, host), false, String(site));
  }
  for (const origin of ["http://127.0.0.1:8080", "http://localhost:3010", "http://evil.example", "null"]) {
    assert.equal(consoleReadIsSameOrigin(origin, "same-origin", host), false, origin);
  }
  for (const badHost of [null, "", "evil.example:3010", "127.0.0.1:3010, evil.example"]) {
    assert.equal(consoleReadIsSameOrigin(null, "same-origin", badHost), false, String(badHost));
  }
});

test("a console read from anything but the console page never gets the admin header", async () => {
  await withTokenFile("token", async () => {
    const url = "http://127.0.0.1:3010/ov-api/api/secrets/abc/reveal";
    for (const headers of [
      {},
      { "sec-fetch-site": "same-site", origin: "http://127.0.0.1:8080" },
      { "sec-fetch-site": "same-site" },
      { "sec-fetch-site": "cross-site", origin: "http://evil.example" },
      { "sec-fetch-site": "none" },
      { "sec-fetch-site": "same-origin", origin: "http://127.0.0.1:8080" },
      { referer: "http://127.0.0.1:3010/vault" },
    ] as Array<Record<string, string>>) {
      // Even with a session value, a read needs the browser's same-origin proof.
      const res = await call(url, "GET", signedIn(headers));
      assert.equal(upstreamAdmin(res), null, JSON.stringify(headers));
      assertTokenNowhere(res, TOKEN);
      await assertTokenNotInBody(res, TOKEN);
    }
    const ok = await call(url, "GET", signedIn({ "sec-fetch-site": "same-origin" }));
    assert.equal(upstreamAdmin(ok), TOKEN);
    assertTokenOnlyOnRewrite(ok, TOKEN);
    await assertTokenNotInBody(ok, TOKEN);
  });
});

test("the provider-cards route gets the admin header only from the console page", async () => {
  await withTokenFile("token", async () => {
    const url = "http://127.0.0.1:3010/api/provider-cards";
    const send = (method: string, headers: Record<string, string>) =>
      attachLoopbackAdminForConsoleRoute(
        new NextRequest(url, { method, headers: { host: "127.0.0.1:3010", ...headers } }),
      );
    const pageHeaders = { origin: "http://127.0.0.1:3010", "sec-fetch-site": "same-origin" };
    const ok = send("POST", signedIn(pageHeaders));
    assert.equal(upstreamAdmin(ok), TOKEN);
    assertTokenOnlyOnRewrite(ok, TOKEN);
    // Not signed in: perfect browser headers alone get nothing.
    const noSession = send("POST", pageHeaders);
    assert.equal(upstreamAdmin(noSession), null);
    assertTokenNowhere(noSession, TOKEN);
    // The page's pasted token is replaced by the file token, as on /ov-api.
    const pasted = send(
      "POST",
      signedIn({ origin: "http://127.0.0.1:3010", "x-openvault-admin": CALLER }),
    );
    assert.equal(upstreamAdmin(pasted), TOKEN);
    for (const headers of [
      {},
      { origin: "http://127.0.0.1:8080" },
      { origin: "http://127.0.0.1:3010", "sec-fetch-site": "same-site" },
      { origin: "http://evil.example" },
      { referer: "http://127.0.0.1:3010/providers" },
    ] as Array<Record<string, string>>) {
      const res = send("POST", signedIn(headers));
      assert.equal(upstreamAdmin(res), null, JSON.stringify(headers));
      assertTokenNowhere(res, TOKEN);
    }
    const get = send("GET", signedIn({ "sec-fetch-site": "same-origin" }));
    assert.equal(upstreamAdmin(get), null);
    const rebind = attachLoopbackAdminForConsoleRoute(
      new NextRequest(url, {
        method: "POST",
        headers: signedIn({ host: "evil.example:3010", origin: "http://evil.example:3010" }),
      }),
    );
    assert.equal(upstreamAdmin(rebind), null);
    assertTokenNowhere(rebind, TOKEN);
  });
});

test("console origin must equal the loopback Host it was sent to", () => {
  for (const [origin, host] of [
    ["http://127.0.0.1:3010", "127.0.0.1:3010"],
    ["http://localhost:3010", "localhost:3010"],
    ["http://LOCALHOST:3010", "localhost:3010"],
    ["http://[::1]:3010", "[::1]:3010"],
    ["https://127.0.0.1:3010", "127.0.0.1:3010"],
    ["http://localhost", "localhost"],
  ]) {
    assert.equal(consoleOriginMatches(origin, null, host), true, `${origin} @ ${host}`);
    assert.equal(consoleOriginMatches(origin, "same-origin", host), true, `${origin} @ ${host}`);
  }
  const host = "127.0.0.1:3010";
  for (const origin of [
    null,
    undefined,
    "",
    "null",
    "http://127.0.0.1:8080",
    "http://localhost:3010",
    "http://127.0.0.1:3010/",
    "http://127.0.0.1:3010/keys",
    " http://127.0.0.1:3010",
    "http://127.0.0.1:3010, http://evil.example",
    "http://evil.example",
    "http://127.0.0.1.evil.example:3010",
    "file://",
    "ftp://127.0.0.1:3010",
  ]) {
    assert.equal(consoleOriginMatches(origin, null, host), false, JSON.stringify(origin));
  }
  for (const site of ["same-site", "cross-site", "none", ""]) {
    assert.equal(consoleOriginMatches("http://127.0.0.1:3010", site, host), false, site);
  }
  for (const badHost of [null, "", "evil.example:3010", "127.0.0.1.evil.example:3010"]) {
    assert.equal(
      consoleOriginMatches(`http://${badHost ?? ""}`, null, badHost),
      false,
      String(badHost),
    );
  }
});

test("apply attaches a console key save only with the console Origin and a valid session", () => {
  const save = { method: "POST", pathname: "/ov-api/api/keys", urlHost: "127.0.0.1" };
  const host = "127.0.0.1:3010";
  for (const pathname of ["/ov-api/api/keys", "/ov-api/api/keys/cortex"]) {
    const headers = new Headers();
    assert.equal(
      applyLoopbackAdminHeader(headers, {
        ...save,
        pathname,
        hostHeader: host,
        origin: "http://127.0.0.1:3010",
        fetchSite: "same-origin",
        session: session(),
        token: TOKEN,
      }),
      true,
      pathname,
    );
    assert.equal(headers.get("x-openvault-admin"), TOKEN);
  }
  for (const origin of [null, "http://127.0.0.1:8080", "http://localhost:3010"]) {
    const headers = new Headers();
    assert.equal(
      applyLoopbackAdminHeader(headers, {
        ...save,
        hostHeader: host,
        origin,
        session: session(),
        token: TOKEN,
      }),
      false,
      String(origin),
    );
    assert.equal(headers.get("x-openvault-admin"), null);
  }
  assert.equal(
    loopbackAdminAllowed({
      ...save,
      urlHost: "203.0.113.10",
      hostHeader: host,
      origin: "http://127.0.0.1:3010",
    }),
    false,
  );
  assert.equal(
    loopbackAdminAllowed({
      ...save,
      hostHeader: host,
      origin: "http://127.0.0.1:3010",
      fetchSite: "cross-site",
    }),
    false,
  );
});

test("a key save from another page never gets the admin header", async () => {
  await withTokenFile("token", async () => {
    const url = "http://127.0.0.1:3010/ov-api/api/keys";
    // Another local port passes the loopback CSRF check; only the attach refuses it.
    const otherPort = await call(
      url,
      "POST",
      signedIn({ origin: "http://127.0.0.1:8080", "content-type": "application/json" }),
    );
    assert.notEqual(otherPort.status, 403);
    assert.equal(upstreamAdmin(otherPort), null);
    assertTokenNowhere(otherPort, TOKEN);

    // A Referer satisfies CSRF but is not an Origin.
    const refererOnly = await call(
      url,
      "POST",
      signedIn({ referer: "http://127.0.0.1:3010/keys", "content-type": "application/json" }),
    );
    assert.equal(upstreamAdmin(refererOnly), null);

    const crossSite = await call(
      url,
      "POST",
      signedIn({ origin: "http://127.0.0.1:3010", "sec-fetch-site": "cross-site" }),
    );
    assert.equal(upstreamAdmin(crossSite), null);

    const evil = await call(url, "POST", { origin: "http://evil.example" });
    assert.equal(evil.status, 403);
    assert.equal(upstreamAdmin(evil), null);

    const remote = await call("http://192.168.1.20:3010/ov-api/api/keys", "POST", {
      origin: "http://192.168.1.20:3010",
    });
    assert.equal(remote.status, 403);
    assert.equal(upstreamAdmin(remote), null);

    const cortex = await call(
      "http://127.0.0.1:3010/ov-api/api/keys/cortex",
      "POST",
      signedIn({ origin: "http://127.0.0.1:3010", "sec-fetch-site": "same-origin" }),
    );
    assert.equal(upstreamAdmin(cortex), TOKEN);
    assertTokenOnlyOnRewrite(cortex, TOKEN);
    await assertTokenNotInBody(cortex, TOKEN);

    // localhost can resolve to ::1, where another local user could listen,
    // so console admin routes only attach on 127.0.0.1.
    const viaLocalhost = await call(
      "http://localhost:3010/ov-api/api/keys/cortex",
      "POST",
      signedIn({ origin: "http://localhost:3010", "sec-fetch-site": "same-origin" }),
    );
    assert.equal(upstreamAdmin(viaLocalhost), null);
    assertTokenNowhere(viaLocalhost, TOKEN);
  });
});

test("non-loopback and a spoofed forwarded header do not attach", async () => {
  await withTokenFile("token", async () => {
    const remote = await call("http://203.0.113.10:3010/ov-api/api/vault/status", "GET", {
      "x-forwarded-for": "127.0.0.1",
      "x-real-ip": "127.0.0.1",
      host: "127.0.0.1:3010",
    });
    assert.equal(remote.status, 403);
    assert.equal(upstreamAdmin(remote), null);
    await assertTokenNotInBody(remote, TOKEN);

    const remoteUnseal = await call("http://192.168.1.20:3010/ov-api/api/vault/unseal", "POST", {
      origin: "http://192.168.1.20:3010",
      "x-forwarded-for": "127.0.0.1",
    });
    assert.equal(remoteUnseal.status, 403);
    assert.equal(upstreamAdmin(remoteUnseal), null);
    await assertTokenNotInBody(remoteUnseal, TOKEN);

    const remoteKeys = await call("http://10.0.0.8:3010/ov-api/api/keys");
    assert.equal(remoteKeys.status, 403);
    assert.equal(upstreamAdmin(remoteKeys), null);

    process.env.OPENVAULT_TRUST_PROXY = "1";
    const spoofed = await call("http://203.0.113.10:3010/ov-api/api/vault/unseal", "POST", {
      origin: "http://203.0.113.10:3010",
      "x-forwarded-for": "127.0.0.1",
    });
    assert.equal(upstreamAdmin(spoofed), null);
    await assertTokenNotInBody(spoofed, TOKEN);
  });
});

test("missing, empty, or broken token file does not invent a header", async () => {
  await withTokenFile("missing", async () => {
    const res = await call("http://127.0.0.1:3010/ov-api/api/vault/status");
    assert.equal(res.status, 200);
    assert.equal(upstreamAdmin(res), null);
  });
  await withTokenFile("empty", async () => {
    const res = await call("http://127.0.0.1:3010/ov-api/api/keys");
    assert.equal(upstreamAdmin(res), null);
  });
  await withTokenFile("broken", async () => {
    const res = await call("http://127.0.0.1:3010/ov-api/api/vault/unseal", "POST", {
      origin: "http://127.0.0.1:3010",
    });
    assert.equal(upstreamAdmin(res), null);
  });
});

test("unseal without a loopback origin does not attach", async () => {
  await withTokenFile("token", async () => {
    const res = await call("http://127.0.0.1:3010/ov-api/api/vault/unseal", "POST");
    assert.equal(res.status, 403);
    assert.equal(upstreamAdmin(res), null);
    await assertTokenNotInBody(res, TOKEN);
  });
});

test("Host header parser accepts only loopback names, port optional", () => {
  for (const ok of [
    "127.0.0.1",
    "127.0.0.1:3010",
    "localhost",
    "localhost:3010",
    "LocalHost:3010",
    "[::1]",
    "[::1]:3010",
    "::1",
  ]) {
    assert.equal(hostHeaderIsLoopback(ok), true, ok);
  }
  for (const bad of [
    null,
    undefined,
    "",
    " ",
    "evil.example",
    "evil.example:3010",
    "127.0.0.1.evil.example",
    "127.0.0.1.evil.example:3010",
    "localhost.evil.example:3010",
    "evil.example.127.0.0.1",
    // A trailing-dot FQDN is a different DNS name. Refused on purpose.
    "localhost.",
    "localhost.:3010",
    "127.0.0.1.:3010",
    "127.0.0.1@evil.example",
    "evil.example@127.0.0.1:3010",
    "127.0.0.1:3010, evil.example",
    "evil.example, 127.0.0.1:3010",
    "127.0.0.1:3010 evil.example",
    "127.0.0.1 ",
    " 127.0.0.1",
    "127.0.0.1\t",
    "127.0.0.1\u0000",
    "127.0.0.1:",
    "127.0.0.1:abc",
    "127.0.0.1:3010:3010",
    "127.0.0.1:123456",
    "127.1",
    "0.0.0.0:3010",
    "[::1",
    "[::1]x",
    "[::1]:",
    "[::1]:abc",
    "[::2]:3010",
    "[::ffff:127.0.0.1]:3010",
    "::ffff:127.0.0.1",
    "::1:3010",
    "[evil.example]:3010",
  ]) {
    assert.equal(hostHeaderIsLoopback(bad), false, JSON.stringify(bad));
  }
});

test("apply needs a loopback Host header as well as a loopback URL host", () => {
  const route = { method: "GET", pathname: "/ov-api/api/vault/status", urlHost: "127.0.0.1" };
  for (const hostHeader of [
    null,
    "",
    "evil.example:3010",
    "127.0.0.1.evil.example",
    "localhost.:3010",
    "127.0.0.1:3010, evil.example",
  ]) {
    const headers = new Headers();
    assert.equal(
      applyLoopbackAdminHeader(headers, { ...route, hostHeader, token: TOKEN }),
      false,
      String(hostHeader),
    );
    assert.equal(headers.get("x-openvault-admin"), null);
  }
  for (const hostHeader of ["127.0.0.1:3010", "localhost:3010", "[::1]:3010"]) {
    const headers = new Headers();
    assert.equal(
      applyLoopbackAdminHeader(headers, { ...route, hostHeader, token: TOKEN }),
      true,
      hostHeader,
    );
    assert.equal(headers.get("x-openvault-admin"), TOKEN);
  }
});

/**
 * DNS rebinding (#123 review). `next start -H 127.0.0.1` builds the middleware
 * URL from the bind address, so the URL is loopback for every request and only
 * the Host header carries what the browser dialed. These requests use the URL
 * the real server produces.
 */
test("a non-loopback Host on the bound URL never gets the admin header", async () => {
  await withTokenFile("token", async () => {
    const hostile = [
      "evil.example:3010",
      "127.0.0.1.evil.example",
      "127.0.0.1.evil.example:3010",
      "localhost.evil.example:3010",
      "127.0.0.1:3010, evil.example:3010",
      "",
    ];
    // A forged loopback Origin satisfies the CSRF origin check, so these POSTs
    // reach the attach step and only the Host gate can refuse them.
    const forged = { origin: BOUND_URL, "content-type": "application/json" };
    const routes: Array<[string, string]> = [
      ["GET", "/ov-api/api/vault/status"],
      ["POST", "/ov-api/api/vault/unseal"],
      ["POST", "/ov-api/api/vault/webauthn/unseal/begin"],
      ["POST", "/ov-api/api/vault/webauthn/unseal/finish"],
      ["GET", "/ov-api/api/keys"],
      ["POST", "/ov-api/api/keys"],
      ["POST", "/ov-api/api/keys/cortex"],
      ["GET", "/ov-api/api/keys/abc/secret"],
      ["GET", "/ov-api/api/secrets/abc/reveal"],
      ["POST", "/ov-api/api/vault/lock"],
      ["DELETE", "/ov-api/api/keys/abc"],
      ["POST", "/ov-api/api/ship/github/pat"],
    ];
    assert.equal(routes.length, 12);

    for (const host of hostile) {
      for (const [method, route] of routes) {
        // A rebinding page's own fetches are same-origin to the browser, so
        // reads carry that proof here and only the Host gate can refuse them.
        const res = await call(
          `${BOUND_URL}${route}`,
          method,
          signedIn(method === "GET" ? { host, "sec-fetch-site": "same-origin" } : { ...forged, host }),
        );
        assert.equal(upstreamAdmin(res), null, `${method} ${route} host=${host}`);
        assertTokenNowhere(res, TOKEN);
        await assertTokenNotInBody(res, TOKEN);
      }
    }

    // The attacker page's own Origin is not loopback, so CSRF refuses its POSTs
    // before the attach is considered.
    const evilOrigin = await call(`${BOUND_URL}/ov-api/api/vault/unseal`, "POST", {
      host: "evil.example:3010",
      origin: "http://evil.example:3010",
    });
    assert.equal(evilOrigin.status, 403);
    assert.equal(upstreamAdmin(evilOrigin), null);
  });
});

test("a request with no Host header never gets the admin header", async () => {
  await withTokenFile("token", async () => {
    for (const route of ["/ov-api/api/vault/status", "/ov-api/api/keys"]) {
      const res = await runAuthzPipeline(new NextRequest(`${BOUND_URL}${route}`), {
        enforce: true,
      });
      assert.equal(upstreamAdmin(res), null, route);
      assertTokenNowhere(res, TOKEN);
    }
    const post = await runAuthzPipeline(
      new NextRequest(`${BOUND_URL}/ov-api/api/vault/unseal`, {
        method: "POST",
        headers: { origin: BOUND_URL },
      }),
      { enforce: true },
    );
    assert.equal(upstreamAdmin(post), null);
  });
});

test("a loopback Host on the bound URL attaches for bootstrap; console admin routes only on 127.0.0.1", async () => {
  await withTokenFile("token", async () => {
    for (const host of ["127.0.0.1:3010", "localhost:3010", "[::1]:3010", "LOCALHOST:3010"]) {
      // A browser's Origin names the page it loaded from this Host.
      const post = {
        host,
        origin: `http://${host.toLowerCase()}`,
        "content-type": "application/json",
      };
      const bootstrap: Array<[string, string, Record<string, string>]> = [
        ["GET", "/ov-api/api/vault/status", { host }],
        ["POST", "/ov-api/api/vault/unseal", post],
        ["POST", "/ov-api/api/vault/webauthn/unseal/begin", post],
        ["POST", "/ov-api/api/vault/webauthn/unseal/finish", post],
      ];
      for (const [method, route, headers] of bootstrap) {
        const res = await call(`${BOUND_URL}${route}`, method, headers);
        assert.equal(upstreamAdmin(res), TOKEN, `${method} ${route} host=${host}`);
        assertTokenOnlyOnRewrite(res, TOKEN);
      }
      const consoleCases: Array<[string, string, Record<string, string>]> = [
        // Writes need Origin to be the page the browser loaded from this Host.
        ["POST", "/ov-api/api/keys", post],
        ["POST", "/ov-api/api/keys/cortex", post],
        ["POST", "/ov-api/api/vault/lock", post],
        ["PATCH", "/ov-api/api/keys/abc", post],
        // Reads need the browser's same-origin fetch proof.
        ["GET", "/ov-api/api/keys", { host, "sec-fetch-site": "same-origin" }],
        ["GET", "/ov-api/api/keys/abc/secret", { host, "sec-fetch-site": "same-origin" }],
        ["GET", "/ov-api/api/vault/env-scan", { host, "sec-fetch-site": "same-origin" }],
      ];
      const expected = host === "127.0.0.1:3010" ? TOKEN : null;
      for (const [method, route, headers] of consoleCases) {
        const res = await call(`${BOUND_URL}${route}`, method, signedIn(headers));
        assert.equal(upstreamAdmin(res), expected, `${method} ${route} host=${host}`);
        if (expected) assertTokenOnlyOnRewrite(res, TOKEN);
        else assertTokenNowhere(res, TOKEN);
      }
    }
  });
});

test("localhost with a trailing dot is refused (documented fail-closed choice)", async () => {
  await withTokenFile("token", async () => {
    const res = await call(`${BOUND_URL}/ov-api/api/keys`, "GET", { host: "localhost.:3010" });
    assert.equal(upstreamAdmin(res), null);
  });
});

/**
 * Security review (2026-11-30): Origin and Sec-Fetch-Site are only proof
 * against other web pages. Any non-browser client on this machine (another OS
 * user, a WSL or container process) can send them. Console admin routes
 * therefore also need the console session value, which such a client cannot
 * mint without reading the admin file.
 */
const CONSOLE_CASES: Array<[string, string]> = [
  ["GET", "/ov-api/api/keys"],
  ["POST", "/ov-api/api/keys"],
  ["POST", "/ov-api/api/keys/cortex"],
  ["POST", "/ov-api/api/keys/abc/rotate"],
  ["DELETE", "/ov-api/api/keys/abc"],
  ["POST", "/ov-api/api/secrets/passwords"],
  ["POST", "/ov-api/api/vault/lock"],
  ["POST", "/ov-api/api/vault/passphrase"],
  ["POST", "/ov-api/api/ship/github/pat"],
  ["GET", "/ov-api/api/keys/abc/secret"],
  ["GET", "/ov-api/api/secrets/abc/reveal"],
  ["GET", "/ov-api/api/vault/env-scan"],
  ["GET", "/ov-api/api/keyvault/snapshot"],
];

function pageHeaders(method: string): Record<string, string> {
  return method === "GET"
    ? { "sec-fetch-site": "same-origin" }
    : {
        origin: "http://127.0.0.1:3010",
        "sec-fetch-site": "same-origin",
        "content-type": "application/json",
      };
}

test("console admin routes need the session header; forged browser headers alone get nothing", async () => {
  await withTokenFile("token", async () => {
    for (const [method, route] of CONSOLE_CASES) {
      const url = `http://127.0.0.1:3010${route}`;
      const forged = await call(url, method, pageHeaders(method));
      assert.equal(upstreamAdmin(forged), null, `${method} ${route}`);
      assertTokenNowhere(forged, TOKEN);
      await assertTokenNotInBody(forged, TOKEN);

      // A caller's own header passes through untouched; the backend checks it.
      const own = await call(url, method, { ...pageHeaders(method), "x-openvault-admin": CALLER });
      assert.equal(upstreamAdmin(own), CALLER, `${method} ${route}`);

      const signed = await call(url, method, signedIn(pageHeaders(method)));
      assert.equal(upstreamAdmin(signed), TOKEN, `${method} ${route}`);
      assertTokenOnlyOnRewrite(signed, TOKEN);
    }

    // Bootstrap keeps the #125 behaviour: no session needed.
    for (const [method, route] of [
      ["GET", "/ov-api/api/vault/status"],
      ["POST", "/ov-api/api/vault/unseal"],
    ]) {
      const res = await call(`http://127.0.0.1:3010${route}`, method, pageHeaders(method));
      assert.equal(upstreamAdmin(res), TOKEN, `${method} ${route}`);
    }

    // The apply helper itself refuses a console route without a session.
    const headers = new Headers();
    assert.equal(
      applyLoopbackAdminHeader(headers, {
        method: "POST",
        pathname: "/ov-api/api/keys",
        urlHost: "127.0.0.1",
        hostHeader: "127.0.0.1:3010",
        origin: "http://127.0.0.1:3010",
        fetchSite: "same-origin",
        token: TOKEN,
      }),
      false,
    );
    assert.equal(headers.get("x-openvault-admin"), null);
    assert.equal(
      loopbackAdminAllowed({
        method: "POST",
        pathname: "/ov-api/api/keys",
        urlHost: "127.0.0.1",
        hostHeader: "127.0.0.1:3010",
        origin: "http://127.0.0.1:3010",
        fetchSite: "same-origin",
      }),
      false,
    );
  });
});

test("an expired, foreign, future or wrong-purpose session does not count", async () => {
  await withTokenFile("token", async () => {
    const now = nowSeconds();
    const fresh = session(TOKEN, now);
    const upper = `${fresh.split(".")[0]}.${fresh.split(".")[1].toUpperCase()}`;
    const bad = [
      session(TOKEN, now - SESSION_TTL_S - 5),
      session(TOKEN, now + 3600),
      session("another-admin-token-after-rotation", now),
      mintLoginCode(TOKEN, now),
      upper,
      `${fresh}.extra`,
      fresh.slice(0, -1),
      "1",
      "",
      TOKEN,
    ];
    for (const value of bad) {
      for (const [method, route] of [
        ["POST", "/ov-api/api/keys"],
        ["GET", "/ov-api/api/keys/abc/secret"],
      ]) {
        const res = await call(`http://127.0.0.1:3010${route}`, method, {
          ...pageHeaders(method),
          [SESSION_HEADER]: value,
        });
        assert.equal(upstreamAdmin(res), null, `${method} ${route} session=${value.slice(0, 12)}`);
        assertTokenNowhere(res, TOKEN);
      }
    }
    // The old cookie does not sign anyone in, even with a good value: cookies
    // reach every port on 127.0.0.1.
    for (const [method, route] of [
      ["POST", "/ov-api/api/keys"],
      ["GET", "/ov-api/api/keys/abc/secret"],
    ]) {
      const res = await call(`http://127.0.0.1:3010${route}`, method, {
        ...pageHeaders(method),
        cookie: `ov_console=${fresh}`,
      });
      assert.equal(upstreamAdmin(res), null, `${method} ${route} cookie`);
    }
  });
});

test("the session header never reaches the backend", async () => {
  await withTokenFile("token", async () => {
    const value = session();
    const routes: Array<[string, string]> = [
      ["POST", "/ov-api/api/keys"],
      ["GET", "/ov-api/api/keys/abc/secret"],
      ["GET", "/ov-api/api/vault/status"],
      // A READY-02 console read: it attaches, and the header is still dropped.
      ["GET", "/ov-api/api/providers"],
    ];
    for (const [method, route] of routes) {
      const res = await call(`http://127.0.0.1:3010${route}`, method, signedIn(pageHeaders(method)));
      assert.equal(res.headers.get(`x-middleware-request-${SESSION_HEADER}`), null, route);
      const overridden = (res.headers.get("x-middleware-override-headers") ?? "").split(",");
      assert.ok(overridden.length > 1, route);
      assert.equal(overridden.includes(SESSION_HEADER), false, route);
      for (const [, header] of res.headers) {
        assert.equal(header.includes(value), false, route);
      }
    }

    const cards = attachLoopbackAdminForConsoleRoute(
      new NextRequest("http://127.0.0.1:3010/api/provider-cards", {
        method: "POST",
        headers: signedIn({ host: "127.0.0.1:3010", ...pageHeaders("POST") }),
      }),
    );
    assert.equal(upstreamAdmin(cards), TOKEN);
    assert.equal(cards.headers.get(`x-middleware-request-${SESSION_HEADER}`), null);
    const cardsOverridden = (cards.headers.get("x-middleware-override-headers") ?? "").split(",");
    assert.equal(cardsOverridden.includes(SESSION_HEADER), false);
  });
});

test("sign-in and console admin routes live on 127.0.0.1 only", () => {
  for (const ok of ["127.0.0.1", "127.0.0.1:3010", "127.0.0.1:1"]) {
    assert.equal(hostHeaderIsSignInHost(ok), true, ok);
  }
  for (const bad of [
    null,
    undefined,
    "",
    "localhost",
    "localhost:3010",
    "[::1]:3010",
    "::1",
    "127.0.0.2:3010",
    "127.0.0.1:",
    "127.0.0.1:abc",
    "127.0.0.1:123456",
    "127.0.0.1.evil.example",
    "127.0.0.1:3010, evil.example",
  ]) {
    assert.equal(hostHeaderIsSignInHost(bad), false, String(bad));
  }
});

test("vault bootstrap answers the console page and non-browser clients, not other pages", async () => {
  const host = "127.0.0.1:3010";
  // A CLI or script sends no browser headers; a typed URL says "none".
  assert.equal(bootstrapCallerAllowed(null, null, host), true);
  assert.equal(bootstrapCallerAllowed(null, "none", host), true);
  assert.equal(bootstrapCallerAllowed("http://127.0.0.1:3010", "same-origin", host), true);
  for (const [origin, site] of [
    [null, "same-site"],
    [null, "cross-site"],
    ["http://127.0.0.1:8080", null],
    ["http://127.0.0.1:8080", "same-site"],
    ["http://localhost:3010", "same-origin"],
    ["http://evil.example", "cross-site"],
    ["null", null],
  ] as Array<[string | null, string | null]>) {
    assert.equal(bootstrapCallerAllowed(origin, site, host), false, `${origin} ${site}`);
  }

  await withTokenFile("token", async () => {
    const status = "http://127.0.0.1:3010/ov-api/api/vault/status";
    assert.equal(upstreamAdmin(await call(status)), TOKEN);
    assert.equal(upstreamAdmin(await call(status, "GET", { "sec-fetch-site": "none" })), TOKEN);
    for (const headers of [
      { "sec-fetch-site": "same-site", origin: "http://127.0.0.1:8080" },
      { "sec-fetch-site": "cross-site", origin: "http://evil.example" },
      { "sec-fetch-site": "same-site" },
    ] as Array<Record<string, string>>) {
      const res = await call(status, "GET", headers);
      assert.equal(upstreamAdmin(res), null, JSON.stringify(headers));
      assertTokenNowhere(res, TOKEN);
    }
    // Another local port passes the loopback CSRF check, but is not the console page.
    const unseal = await call("http://127.0.0.1:3010/ov-api/api/vault/unseal", "POST", {
      origin: "http://127.0.0.1:8080",
      "sec-fetch-site": "same-site",
      "content-type": "application/json",
    });
    assert.notEqual(unseal.status, 403);
    assert.equal(upstreamAdmin(unseal), null);
  });
});

test("an answer made with the local admin token is never readable by another origin", async () => {
  await withTokenFile("token", async () => {
    const attached = await call(
      "http://127.0.0.1:3010/ov-api/api/keys/abc/secret",
      "GET",
      signedIn({ origin: "http://127.0.0.1:3010", "sec-fetch-site": "same-origin" }),
    );
    assert.equal(upstreamAdmin(attached), TOKEN);
    assert.equal(attached.headers.get("access-control-allow-origin"), null);

    const save = await call(
      "http://127.0.0.1:3010/ov-api/api/keys",
      "POST",
      signedIn(pageHeaders("POST")),
    );
    assert.equal(upstreamAdmin(save), TOKEN);
    assert.equal(save.headers.get("access-control-allow-origin"), null);

    // Without the attach, the existing loopback CORS answer is unchanged.
    const plain = await call("http://127.0.0.1:3010/ov-api/api/providers", "GET", {
      origin: "http://127.0.0.1:3010",
      "sec-fetch-site": "same-origin",
    });
    assert.equal(upstreamAdmin(plain), null);
    assert.equal(plain.headers.get("access-control-allow-origin"), "http://127.0.0.1:3010");
  });
});

/**
 * #204 opened these reads and writes to the localhost console without the
 * admin token. Under the console sign-in they sit behind the session like
 * every other console admin route: perfect browser headers alone get nothing.
 */
const MAIN_204_PATHS: Array<[string, string]> = [
  ["GET", "/ov-api/api/keys"],
  ["GET", "/ov-api/api/keys/packs"],
  ["GET", "/ov-api/api/keys/abc/health?window=24h"],
  ["GET", "/ov-api/api/secrets"],
  ["GET", "/ov-api/api/vault/env-scan"],
  ["POST", "/ov-api/api/keys/abc/precheck"],
  ["POST", "/ov-api/api/vault/seed-essentials"],
  ["POST", "/ov-api/api/vault/lock"],
];

for (const [method, route] of MAIN_204_PATHS) {
  test(`${method} ${route} gets no admin header without a console session`, async () => {
    await withTokenFile("token", async () => {
      const url = `${BOUND_URL}${route}`;
      const page = pageHeaders(method);
      const noSession = await call(url, method, page);
      assert.equal(upstreamAdmin(noSession), null);
      assertTokenNowhere(noSession, TOKEN);
      await assertTokenNotInBody(noSession, TOKEN);
      // No browser headers at all (curl, the CLI): still nothing.
      const bare = await call(url, method);
      assert.equal(upstreamAdmin(bare), null);
      assertTokenNowhere(bare, TOKEN);
      // The signed-in console page gets it.
      const signed = await call(url, method, signedIn(page));
      assert.equal(upstreamAdmin(signed), TOKEN);
      assertTokenOnlyOnRewrite(signed, TOKEN);
    });
  });
}

test("CORS is echoed only for the console origin, never for another local port", async () => {
  await withTokenFile("token", async () => {
    const url = `${BOUND_URL}/ov-api/api/providers`;
    for (const origin of ["http://127.0.0.1:8080", "http://localhost:5173", "http://[::1]:3010"]) {
      const res = await call(url, "GET", { origin });
      assert.equal(res.headers.get("access-control-allow-origin"), null, origin);
    }
    const preflight = await call(`${BOUND_URL}/ov-api/api/secrets`, "OPTIONS", {
      origin: "http://localhost:5173",
      "access-control-request-method": "GET",
    });
    assert.equal(preflight.headers.get("access-control-allow-origin"), null);
    const own = await call(url, "GET", { origin: BOUND_URL, "sec-fetch-site": "same-origin" });
    assert.equal(own.headers.get("access-control-allow-origin"), BOUND_URL);
  });
});

/**
 * READY-02 (#196): FastAPI needs a credential on every GET under /api/ outside
 * its public allowlist, loopback included. The console's other reads go
 * through the session path, never the file token on an anonymous loopback GET.
 */
const READY02_GATED_READS: readonly string[] = [
  "/ov-api/api/usage",
  "/ov-api/api/usage/asks",
  "/ov-api/api/system/bind",
  "/ov-api/api/providers/cards?x=1",
  "/ov-api/api/ship/engine/abc/stream",
  "/ov-api/api/local/grants",
  "/ov-api/api/secrets/totp",
];

const READY02_PUBLIC_READS: readonly string[] = [
  "/ov-api/api/healthz",
  "/ov-api/api/freeroute/status",
  "/ov-api/api/freeroute/onboard",
  "/ov-api/api/freeroute/ratelimit",
  "/ov-api/api/openfree/ratelimit",
  "/ov-api/api/tool/register",
];

const READY02_NEVER_ATTACH: readonly string[] = [
  "/ov-api/api/apikeys",
  "/ov-api/api/apikeys/abc",
  "/ov-api/api/accounts",
  "/ov-api/api/accounts/acct/keys",
  "/ov-api/api/cloud/devices",
  "/ov-api/keys/jwks",
  "/ov-api/keys/services",
];

test("READY-02: closed backend GETs are console reads, on the /ov-api prefix only", () => {
  for (const route of READY02_GATED_READS) {
    assert.equal(isLoopbackConsoleRead("GET", route), true, route);
    assert.equal(isLoopbackVaultBootstrap("GET", route), false, route);
    for (const method of ["POST", "HEAD", "OPTIONS"]) {
      assert.equal(isLoopbackConsoleRead(method, route), false, `${method} ${route}`);
    }
  }
  for (const route of [...READY02_PUBLIC_READS, ...READY02_NEVER_ATTACH]) {
    assert.equal(isLoopbackConsoleRead("GET", route), false, route);
  }
  // A bare /api/* path is a Next route, not the rewrite; traversal is refused.
  assert.equal(isLoopbackConsoleRead("GET", "/api/usage"), false);
  assert.equal(isLoopbackConsoleRead("GET", "/ov-api/api/../api/usage"), false);
  assert.equal(isLoopbackConsoleRead("GET", "/ov-api/api/usage/..%2f..%2fapikeys"), false);
  assert.equal(isLoopbackConsoleRead("GET", "/ov-api/api/apikeysx"), true);
});

for (const route of READY02_GATED_READS) {
  test(`READY-02: GET ${route} gets the admin header only with a console session`, async () => {
    await withTokenFile("token", async () => {
      const url = `${BOUND_URL}${route}`;
      // Anonymous loopback GET: curl, the CLI, another local process.
      const bare = await call(url, "GET");
      assert.equal(upstreamAdmin(bare), null);
      assertTokenNowhere(bare, TOKEN);
      // The console page's own browser headers, but not signed in.
      const page = await call(url, "GET", pageHeaders("GET"));
      assert.equal(upstreamAdmin(page), null);
      assertTokenNowhere(page, TOKEN);
      // Another local port with a stolen session value: no same-origin proof.
      const other = await call(
        url,
        "GET",
        signedIn({ "sec-fetch-site": "same-site", origin: "http://127.0.0.1:8080" }),
      );
      assert.equal(upstreamAdmin(other), null);
      // localhost is loopback but not the sign-in host.
      const localhost = await call(
        url,
        "GET",
        signedIn({ host: "localhost:3010", ...pageHeaders("GET") }),
      );
      assert.equal(upstreamAdmin(localhost), null);
      // The signed-in console page gets it, and no other origin can read it.
      const signed = await call(url, "GET", signedIn(pageHeaders("GET")));
      assert.equal(upstreamAdmin(signed), TOKEN);
      assertTokenOnlyOnRewrite(signed, TOKEN);
      assert.equal(signed.headers.get("access-control-allow-origin"), null);
      await assertTokenNotInBody(signed, TOKEN);
      // The session value never reaches the backend.
      assert.equal(signed.headers.get(`x-middleware-request-${SESSION_HEADER}`), null);
    });
  });
}

test("READY-02: public reads and never-attach roots get no admin header, signed in or not", async () => {
  await withTokenFile("token", async () => {
    for (const route of [...READY02_PUBLIC_READS, ...READY02_NEVER_ATTACH]) {
      const url = `${BOUND_URL}${route}`;
      for (const headers of [{}, pageHeaders("GET"), signedIn(pageHeaders("GET"))]) {
        const res = await call(url, "GET", headers);
        assert.equal(upstreamAdmin(res), null, `${route} ${JSON.stringify(Object.keys(headers))}`);
        assertTokenNowhere(res, TOKEN);
      }
    }
    // A public read from the console page keeps its CORS answer.
    const own = await call(`${BOUND_URL}/ov-api/api/healthz`, "GET", {
      origin: BOUND_URL,
      ...signedIn(pageHeaders("GET")),
    });
    assert.equal(own.headers.get("access-control-allow-origin"), BOUND_URL);
  });
});
