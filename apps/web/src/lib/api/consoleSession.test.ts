/**
 * Browser side of console sign-in. Stubs fetch; no network.
 *
 * Run: npx tsx --test src/lib/api/consoleSession.test.ts
 */

import assert from "node:assert/strict";
import { test } from "node:test";

import {
  CONSOLE_SIGNIN_URL,
  parseConsoleSession,
  signInConsole,
  signInErrorText,
  signOutConsole,
} from "./consoleSession.ts";

const TOKEN = "unit-browser-signin-not-a-live-token";

type Call = { url: string; init: RequestInit | undefined };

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

test("sign-in posts the pasted token in the body, never in the URL", async () => {
  await withFetch(
    () => new Response(JSON.stringify({ signed_in: true }), { status: 200 }),
    async (calls) => {
      assert.deepEqual(await signInConsole(`  ${TOKEN}\n`), { ok: true });
      assert.equal(calls.length, 1);
      assert.equal(calls[0].url, CONSOLE_SIGNIN_URL);
      assert.equal(calls[0].url.includes(TOKEN), false);
      assert.equal(calls[0].init?.method, "POST");
      assert.deepEqual(JSON.parse(String(calls[0].init?.body)), { token: TOKEN });
    },
  );
});

test("an empty paste asks for the token without calling the console", async () => {
  await withFetch(
    () => new Response(null, { status: 500 }),
    async (calls) => {
      const result = await signInConsole("   ");
      assert.equal(result.ok, false);
      assert.equal(calls.length, 0);
    },
  );
});

test("a refused sign-in says what to do, in plain words", async () => {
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
      const result = await signInConsole(TOKEN);
      assert.equal(result.ok, false);
    },
  );
  assert.match(signInErrorText(401), /not right/);
  assert.match(signInErrorText(403), /computer that runs OpenVault/);
});

test("the session answer is read strictly", async () => {
  assert.deepEqual(parseConsoleSession({ signed_in: true, ready: true }), {
    signedIn: true,
    ready: true,
  });
  assert.deepEqual(parseConsoleSession({ signed_in: "yes", ready: 1 }), {
    signedIn: false,
    ready: false,
  });
  assert.deepEqual(parseConsoleSession(null), { signedIn: false, ready: false });
  await withFetch(
    () => new Response(JSON.stringify({ signed_in: false }), { status: 200 }),
    async (calls) => {
      assert.equal(await signOutConsole(), true);
      assert.equal(calls[0].init?.method, "POST");
    },
  );
});
