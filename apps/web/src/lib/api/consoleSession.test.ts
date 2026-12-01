/**
 * Browser side of console sign-in. Stubs window, storage and fetch; no network.
 *
 * Run: npx tsx --test src/lib/api/consoleSession.test.ts
 */

import assert from "node:assert/strict";
import { test } from "node:test";

import {
  CONSOLE_SESSION_EVENT,
  CONSOLE_SESSION_HEADER,
  CONSOLE_SESSION_KEY,
  CONSOLE_SESSION_URL,
  CONSOLE_SIGNIN_URL,
  consolePlace,
  consoleSessionHeaders,
  fetchConsoleSession,
  parseConsoleSession,
  readConsoleSession,
  safeNextPath,
  signInConsole,
  signInErrorText,
  signInHostUrl,
  signInWithCode,
  signOutConsole,
} from "./consoleSession.ts";

const TOKEN = "unit-browser-signin-not-a-live-token";
const SESSION = `1800000000.${"a".repeat(64)}`;
const CODE = `1800000000.${"b".repeat(64)}`;
const ORIGIN = "http://127.0.0.1:3010";

class MemoryStorage {
  private map = new Map<string, string>();
  getItem(key: string): string | null {
    return this.map.has(key) ? (this.map.get(key) as string) : null;
  }
  setItem(key: string, value: string): void {
    this.map.set(key, String(value));
  }
  removeItem(key: string): void {
    this.map.delete(key);
  }
  clear(): void {
    this.map.clear();
  }
}

type Call = { url: string; init: RequestInit | undefined };

interface Page {
  local: MemoryStorage;
  tab: MemoryStorage;
  events: string[];
}

/** A console page at `href`, with fresh storage. */
async function onPage(href: string, run: (page: Page) => Promise<void> | void): Promise<void> {
  const g = globalThis as Record<string, unknown>;
  const prevWindow = g.window;
  const prevSession = g.sessionStorage;
  const url = new URL(href);
  const page: Page = { local: new MemoryStorage(), tab: new MemoryStorage(), events: [] };
  g.window = {
    location: {
      href: url.href,
      origin: url.origin,
      protocol: url.protocol,
      hostname: url.hostname,
      port: url.port,
      pathname: url.pathname,
      search: url.search,
      hash: url.hash,
    },
    localStorage: page.local,
    dispatchEvent: (e: Event) => {
      page.events.push(e.type);
      return true;
    },
  };
  g.sessionStorage = page.tab;
  try {
    await run(page);
  } finally {
    g.window = prevWindow;
    g.sessionStorage = prevSession;
  }
}

async function withFetch(
  answer: (call: Call) => Response | Promise<Response>,
  run: (calls: Call[]) => Promise<void>,
): Promise<void> {
  const original = globalThis.fetch;
  const calls: Call[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const call = { url: String(input), init };
    calls.push(call);
    return answer(call);
  }) as typeof fetch;
  try {
    await run(calls);
  } finally {
    globalThis.fetch = original;
  }
}

function signedInAnswer(session = SESSION): Response {
  return new Response(JSON.stringify({ signed_in: true, session, expires_in: 2592000 }), {
    status: 200,
  });
}

test("where the page is open decides whether sign-in works here", async () => {
  await onPage(`${ORIGIN}/keys`, () => assert.equal(consolePlace(), "signin-host"));
  await onPage("http://localhost:3010/keys", () => assert.equal(consolePlace(), "other-local"));
  await onPage("http://[::1]:3010/keys", () => assert.equal(consolePlace(), "other-local"));
  await onPage("http://192.168.1.20:3010/keys", () => assert.equal(consolePlace(), "remote"));
  await onPage("http://localhost:3010/vault?x=1#top", () => {
    assert.equal(signInHostUrl(), "http://127.0.0.1:3010/vault?x=1#top");
    assert.equal(signInHostUrl("/signin#next=%2Fkeys"), "http://127.0.0.1:3010/signin#next=%2Fkeys");
  });
});

test("pasting the token posts it once in the body and keeps only the session value", async () => {
  await onPage(`${ORIGIN}/keys`, async (page) => {
    await withFetch(
      () => signedInAnswer(),
      async (calls) => {
        assert.deepEqual(await signInConsole(`  ${TOKEN}\n`), { ok: true });
        assert.equal(calls.length, 1);
        assert.equal(calls[0].url, CONSOLE_SIGNIN_URL);
        assert.equal(calls[0].url.includes(TOKEN), false);
        assert.equal(calls[0].init?.method, "POST");
        assert.deepEqual(JSON.parse(String(calls[0].init?.body)), { token: TOKEN });
        assert.equal(page.local.getItem(CONSOLE_SESSION_KEY), SESSION);
        assert.equal(readConsoleSession(), SESSION);
        assert.deepEqual(page.events, [CONSOLE_SESSION_EVENT]);
        for (const store of [page.local, page.tab]) {
          for (const key of ["openvault.console", "openvault.admin"]) {
            assert.equal((store.getItem(key) ?? "").includes(TOKEN), false);
          }
        }
      },
    );
  });
});

test("a sign-in link code is posted the same way", async () => {
  await onPage(`${ORIGIN}/signin`, async (page) => {
    await withFetch(
      () => signedInAnswer(),
      async (calls) => {
        assert.deepEqual(await signInWithCode(CODE), { ok: true });
        assert.deepEqual(JSON.parse(String(calls[0].init?.body)), { code: CODE });
        assert.equal(calls[0].url.includes(CODE), false);
        assert.equal(page.local.getItem(CONSOLE_SESSION_KEY), SESSION);
      },
    );
    await withFetch(
      () => new Response("{}", { status: 401 }),
      async () => {
        const result = await signInWithCode(CODE);
        assert.equal(result.ok, false);
        if (!result.ok) assert.equal(result.message, signInErrorText(401, true));
      },
    );
  });
});

test("an empty paste asks for the token without calling the console", async () => {
  await onPage(`${ORIGIN}/keys`, async () => {
    await withFetch(
      () => new Response(null, { status: 500 }),
      async (calls) => {
        const result = await signInConsole("   ");
        assert.equal(result.ok, false);
        assert.equal(calls.length, 0);
        assert.equal((await signInWithCode("")).ok, false);
        assert.equal(calls.length, 0);
      },
    );
  });
});

test("a refused sign-in says what to do, in plain words, and stores nothing", async () => {
  await onPage(`${ORIGIN}/keys`, async (page) => {
    for (const status of [401, 403, 503, 500]) {
      await withFetch(
        () => new Response(JSON.stringify({ error: "x" }), { status }),
        async () => {
          const result = await signInConsole(TOKEN);
          assert.equal(result.ok, false);
          if (!result.ok) {
            assert.equal(result.message, signInErrorText(status));
            assert.equal(result.message.includes(TOKEN), false);
          }
        },
      );
    }
    await withFetch(
      () => {
        throw new TypeError("network down");
      },
      async () => {
        assert.equal((await signInConsole(TOKEN)).ok, false);
      },
    );
    // A 200 without a well-formed session value is not a sign-in.
    for (const session of ["", "garbage", `${SESSION}x`, TOKEN]) {
      await withFetch(
        () => signedInAnswer(session),
        async () => {
          assert.equal((await signInConsole(TOKEN)).ok, false, session);
        },
      );
    }
    assert.equal(page.local.getItem(CONSOLE_SESSION_KEY), null);
  });
  assert.match(signInErrorText(401), /not right/);
  assert.match(signInErrorText(401, true), /10 minutes/);
  assert.match(signInErrorText(403), /127\.0\.0\.1/);
});

test("the session header only goes to this console's own paths", async () => {
  await onPage(`${ORIGIN}/vault`, (page) => {
    assert.deepEqual(consoleSessionHeaders("/ov-api/api/keys"), {});
    page.local.setItem(CONSOLE_SESSION_KEY, SESSION);
    assert.deepEqual(consoleSessionHeaders("/ov-api/api/keys"), {
      [CONSOLE_SESSION_HEADER]: SESSION,
    });
    assert.deepEqual(consoleSessionHeaders("/api/provider-cards"), {
      [CONSOLE_SESSION_HEADER]: SESSION,
    });
    for (const url of [
      "//evil.example/x",
      "http://127.0.0.1:3010/ov-api/api/keys",
      "https://evil.example/ov-api",
      "ov-api/api/keys",
      "",
    ]) {
      assert.deepEqual(consoleSessionHeaders(url), {}, url);
    }
    // A stored value of the wrong shape is never sent.
    page.local.setItem(CONSOLE_SESSION_KEY, `${SESSION}\r\nX-Evil: 1`);
    assert.deepEqual(consoleSessionHeaders("/ov-api/api/keys"), {});
    assert.equal(readConsoleSession(), "");
  });
});

test("the sign-in check sends the stored value and forgets one the console refuses", async () => {
  await onPage(`${ORIGIN}/settings`, async (page) => {
    page.local.setItem(CONSOLE_SESSION_KEY, SESSION);
    await withFetch(
      () => new Response(JSON.stringify({ signed_in: true, ready: true }), { status: 200 }),
      async (calls) => {
        assert.deepEqual(await fetchConsoleSession(), { signedIn: true, ready: true });
        assert.equal(calls[0].url, CONSOLE_SESSION_URL);
        const headers = calls[0].init?.headers as Record<string, string>;
        assert.equal(headers[CONSOLE_SESSION_HEADER], SESSION);
        assert.equal(page.local.getItem(CONSOLE_SESSION_KEY), SESSION);
      },
    );
    await withFetch(
      () => new Response(JSON.stringify({ signed_in: false, ready: true }), { status: 200 }),
      async () => {
        assert.deepEqual(await fetchConsoleSession(), { signedIn: false, ready: true });
        assert.equal(page.local.getItem(CONSOLE_SESSION_KEY), null);
      },
    );
    page.local.setItem(CONSOLE_SESSION_KEY, SESSION);
    await withFetch(
      () => new Response("down", { status: 502 }),
      async () => {
        assert.equal(await fetchConsoleSession(), null);
        // A console that did not answer is not a sign-out.
        assert.equal(page.local.getItem(CONSOLE_SESSION_KEY), SESSION);
      },
    );
  });
});

test("the session answer is read strictly", () => {
  assert.deepEqual(parseConsoleSession({ signed_in: true, ready: true }), {
    signedIn: true,
    ready: true,
  });
  assert.deepEqual(parseConsoleSession({ signed_in: "yes", ready: 1 }), {
    signedIn: false,
    ready: false,
  });
  assert.deepEqual(parseConsoleSession(null), { signedIn: false, ready: false });
});

test("sign-out forgets the session and any admin token pasted in this tab", async () => {
  await onPage(`${ORIGIN}/settings`, (page) => {
    page.local.setItem(CONSOLE_SESSION_KEY, SESSION);
    page.tab.setItem("openvault.admin", "pasted-in-this-tab");
    signOutConsole();
    assert.equal(page.local.getItem(CONSOLE_SESSION_KEY), null);
    assert.equal(page.tab.getItem("openvault.admin"), null);
    assert.deepEqual(page.events, [CONSOLE_SESSION_EVENT]);
  });
});

test("after a sign-in link, the browser only goes to a page on this console", () => {
  assert.equal(safeNextPath("/vault", ORIGIN), "/vault");
  assert.equal(safeNextPath("/keys#byok", ORIGIN), "/keys#byok");
  assert.equal(safeNextPath("/settings?x=1", ORIGIN), "/settings?x=1");
  assert.equal(safeNextPath("/grant/abc?code=1", ORIGIN), "/grant/abc?code=1");
  for (const bad of [
    null,
    undefined,
    "",
    "vault",
    "//evil.example",
    "/\\evil.example",
    "\\\\evil.example",
    "/.//evil.example",
    "https://evil.example",
    "javascript:alert(1)",
    "/signin",
    "/signin#code=x",
    "/signin/again",
  ]) {
    assert.equal(safeNextPath(bad, ORIGIN), "/", String(bad));
  }
});
