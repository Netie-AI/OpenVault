/**
 * Loopback console attaches the admin file token for vault bootstrap and for
 * key saves whose Origin is the console itself.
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

import { attachLoopbackAdminForConsoleRoute, runAuthzPipeline } from "./pipeline.ts";
import {
  applyLoopbackAdminHeader,
  consoleOriginMatches,
  consoleReadIsSameOrigin,
  hostHeaderIsLoopback,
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
  assert.equal(isLoopbackVaultBootstrap("GET", "/ov-api/api/keys"), true);
  assert.equal(isLoopbackVaultBootstrap("GET", "/ov-api/api/keys?x=1"), true);
  assert.equal(isLoopbackVaultBootstrap("POST", "/ov-api/api/keys"), false);
  assert.equal(isLoopbackVaultBootstrap("GET", "/ov-api/api/keys/abc/secret"), false);
  assert.equal(isLoopbackVaultBootstrap("POST", "/ov-api/api/vault/lock"), false);
  assert.equal(
    isLoopbackVaultBootstrap("POST", "/ov-api/api/vault/webauthn/register/begin"),
    false,
  );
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
  assert.equal(
    applyLoopbackAdminHeader(headers, {
      method: "GET",
      pathname: "/ov-api/api/keys",
      urlHost: "127.0.0.1",
      hostHeader: "127.0.0.1:3010",
      token: TOKEN,
    }),
    true,
  );
  assert.equal(headers.get("x-openvault-admin"), TOKEN);
});

test("loopback bootstrap and console admin routes attach with a same-origin proof", async () => {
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
      { origin: "http://localhost:3010" },
    );
    assert.equal(upstreamAdmin(helloBegin), TOKEN);
    const helloFinish = await call(
      "http://127.0.0.1:3010/ov-api/api/vault/webauthn/unseal/finish",
      "POST",
      { origin: "http://127.0.0.1:3010" },
    );
    assert.equal(upstreamAdmin(helloFinish), TOKEN);

    const listed = await call("http://localhost:3010/ov-api/api/keys");
    assert.equal(upstreamAdmin(listed), TOKEN);

    const v6 = await call("http://[::1]:3010/ov-api/api/vault/status");
    assert.equal(upstreamAdmin(v6), TOKEN);

    // A read with no Sec-Fetch-Site (curl, an old client) has no proof.
    const secret = await call("http://127.0.0.1:3010/ov-api/api/keys/abc/secret");
    assert.equal(upstreamAdmin(secret), null);
    // The console page's own fetch says same-origin, so reveal attaches
    // (founder decision 2026-11-30: reveal included).
    const reveal = await call("http://127.0.0.1:3010/ov-api/api/keys/abc/secret", "GET", {
      "sec-fetch-site": "same-origin",
    });
    assert.equal(upstreamAdmin(reveal), TOKEN);
    assertTokenOnlyOnRewrite(reveal, TOKEN);
    await assertTokenNotInBody(reveal, TOKEN);
    // Saving a key from the console page itself attaches (same-origin Origin).
    const create = await call("http://127.0.0.1:3010/ov-api/api/keys", "POST", {
      origin: "http://127.0.0.1:3010",
      "content-type": "application/json",
    });
    assert.equal(upstreamAdmin(create), TOKEN);
    assertTokenOnlyOnRewrite(create, TOKEN);
    await assertTokenNotInBody(create, TOKEN);
    // Every other console admin write from the console page attaches too
    // (founder decision 2026-11-30; before it these stayed without a header).
    const rotate = await call("http://127.0.0.1:3010/ov-api/api/keys/abc/rotate", "POST", {
      origin: "http://127.0.0.1:3010",
      "content-type": "application/json",
    });
    assert.equal(upstreamAdmin(rotate), TOKEN);
    const lock = await call("http://127.0.0.1:3010/ov-api/api/vault/lock", "POST", {
      origin: "http://127.0.0.1:3010",
    });
    assert.equal(upstreamAdmin(lock), TOKEN);
    const register = await call(
      "http://127.0.0.1:3010/ov-api/api/vault/webauthn/register/begin",
      "POST",
      { origin: "http://127.0.0.1:3010" },
    );
    assert.equal(upstreamAdmin(register), TOKEN);
    const removed = await call("http://127.0.0.1:3010/ov-api/api/keys/abc", "DELETE", {
      origin: "http://127.0.0.1:3010",
      "sec-fetch-site": "same-origin",
    });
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
    const saveOver = await call("http://127.0.0.1:3010/ov-api/api/keys", "POST", {
      origin: "http://127.0.0.1:3010",
      "x-openvault-admin": CALLER,
    });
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
      const res = await call(url, "GET", headers);
      assert.equal(upstreamAdmin(res), null, JSON.stringify(headers));
      assertTokenNowhere(res, TOKEN);
      await assertTokenNotInBody(res, TOKEN);
    }
    const ok = await call(url, "GET", { "sec-fetch-site": "same-origin" });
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
    const ok = send("POST", { origin: "http://127.0.0.1:3010", "sec-fetch-site": "same-origin" });
    assert.equal(upstreamAdmin(ok), TOKEN);
    assertTokenOnlyOnRewrite(ok, TOKEN);
    // The page's pasted token is replaced by the file token, as on /ov-api.
    const pasted = send("POST", { origin: "http://127.0.0.1:3010", "x-openvault-admin": CALLER });
    assert.equal(upstreamAdmin(pasted), TOKEN);
    for (const headers of [
      {},
      { origin: "http://127.0.0.1:8080" },
      { origin: "http://127.0.0.1:3010", "sec-fetch-site": "same-site" },
      { origin: "http://evil.example" },
      { referer: "http://127.0.0.1:3010/providers" },
    ] as Array<Record<string, string>>) {
      const res = send("POST", headers);
      assert.equal(upstreamAdmin(res), null, JSON.stringify(headers));
      assertTokenNowhere(res, TOKEN);
    }
    const get = send("GET", { "sec-fetch-site": "same-origin" });
    assert.equal(upstreamAdmin(get), null);
    const rebind = attachLoopbackAdminForConsoleRoute(
      new NextRequest(url, {
        method: "POST",
        headers: { host: "evil.example:3010", origin: "http://evil.example:3010" },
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

test("apply attaches a console key save only with the console Origin", () => {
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
      applyLoopbackAdminHeader(headers, { ...save, hostHeader: host, origin, token: TOKEN }),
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
    const otherPort = await call(url, "POST", {
      origin: "http://127.0.0.1:8080",
      "content-type": "application/json",
    });
    assert.notEqual(otherPort.status, 403);
    assert.equal(upstreamAdmin(otherPort), null);
    assertTokenNowhere(otherPort, TOKEN);

    // A Referer satisfies CSRF but is not an Origin.
    const refererOnly = await call(url, "POST", {
      referer: "http://127.0.0.1:3010/keys",
      "content-type": "application/json",
    });
    assert.equal(upstreamAdmin(refererOnly), null);

    const crossSite = await call(url, "POST", {
      origin: "http://127.0.0.1:3010",
      "sec-fetch-site": "cross-site",
    });
    assert.equal(upstreamAdmin(crossSite), null);

    const evil = await call(url, "POST", { origin: "http://evil.example" });
    assert.equal(evil.status, 403);
    assert.equal(upstreamAdmin(evil), null);

    const remote = await call("http://192.168.1.20:3010/ov-api/api/keys", "POST", {
      origin: "http://192.168.1.20:3010",
    });
    assert.equal(remote.status, 403);
    assert.equal(upstreamAdmin(remote), null);

    const cortex = await call("http://localhost:3010/ov-api/api/keys/cortex", "POST", {
      origin: "http://localhost:3010",
      "sec-fetch-site": "same-origin",
    });
    assert.equal(upstreamAdmin(cortex), TOKEN);
    assertTokenOnlyOnRewrite(cortex, TOKEN);
    await assertTokenNotInBody(cortex, TOKEN);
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
  const route = { method: "GET", pathname: "/ov-api/api/keys", urlHost: "127.0.0.1" };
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
          method === "GET" ? { host, "sec-fetch-site": "same-origin" } : { ...forged, host },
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

test("a loopback Host on the bound URL attaches for bootstrap and console admin routes", async () => {
  await withTokenFile("token", async () => {
    for (const host of ["127.0.0.1:3010", "localhost:3010", "[::1]:3010", "LOCALHOST:3010"]) {
      const post = { host, origin: BOUND_URL, "content-type": "application/json" };
      const cases: Array<[string, string, Record<string, string>]> = [
        ["GET", "/ov-api/api/vault/status", { host }],
        ["POST", "/ov-api/api/vault/unseal", post],
        ["POST", "/ov-api/api/vault/webauthn/unseal/begin", post],
        ["POST", "/ov-api/api/vault/webauthn/unseal/finish", post],
        ["GET", "/ov-api/api/keys", { host }],
        // Writes need Origin to be the page the browser loaded from this Host.
        ["POST", "/ov-api/api/keys", { ...post, origin: `http://${host}` }],
        ["POST", "/ov-api/api/keys/cortex", { ...post, origin: `http://${host}` }],
        ["POST", "/ov-api/api/vault/lock", { ...post, origin: `http://${host}` }],
        ["PATCH", "/ov-api/api/keys/abc", { ...post, origin: `http://${host}` }],
        // Reads need the browser's same-origin fetch proof.
        ["GET", "/ov-api/api/keys/abc/secret", { host, "sec-fetch-site": "same-origin" }],
        ["GET", "/ov-api/api/vault/env-scan", { host, "sec-fetch-site": "same-origin" }],
      ];
      for (const [method, route, headers] of cases) {
        const res = await call(`${BOUND_URL}${route}`, method, headers);
        assert.equal(upstreamAdmin(res), TOKEN, `${method} ${route} host=${host}`);
        assertTokenOnlyOnRewrite(res, TOKEN);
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
