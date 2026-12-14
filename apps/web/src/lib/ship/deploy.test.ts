/**
 * Console deploy start (ov#191). No network: the poster is a stub.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  SHIP_START_PATH,
  START_TIMEOUT_MS,
  bindingChoices,
  bindingError,
  deliveredEnvNames,
  deployBody,
  deploymentIdOf,
  startDeploy,
  type Poster,
} from "./deploy.ts";

const REQ = {
  target: "cloudflare_pages",
  project_path: " C:\\Users\\you\\site ",
  hostname: "",
  vps_host: "",
};

function recorder(answer: Record<string, unknown>) {
  const calls: Array<{ path: string; body: unknown; timeoutMs: number }> = [];
  const post: Poster = async (path, body, options) => {
    calls.push({ path, body, timeoutMs: options.timeoutMs });
    return answer;
  };
  return { calls, post };
}

test("Deploy starts the run and gets its id at once; no long-held request", async () => {
  const { calls, post } = recorder({
    ok: true,
    deployment_id: "a1b2c3d4e5f6",
    status: "running",
    stream: "/api/ship/engine/a1b2c3d4e5f6/stream",
  });
  const out = await startDeploy(post, REQ);
  assert.deepEqual(out.kind, "started");
  assert.equal(out.kind === "started" && out.deploymentId, "a1b2c3d4e5f6");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].path, SHIP_START_PATH);
  assert.equal(SHIP_START_PATH, "/api/ship/engine/start");
  // Shorter than the rewrite proxy's 30 s cut, and far shorter than a build.
  assert.ok(calls[0].timeoutMs <= 30_000, String(calls[0].timeoutMs));
  assert.equal((calls[0].body as { project_path: string }).project_path, "C:\\Users\\you\\site");
});

test("a refused start (bill cap) carries the reason, not an id", async () => {
  const { post } = recorder({ ok: false, error: "monthly bill cap exceeded" });
  const out = await startDeploy(post, REQ);
  assert.equal(out.kind, "refused");
  assert.equal(out.kind === "refused" && out.reason, "monthly bill cap exceeded");
});

test("the id is read from a start answer or a finished run", () => {
  assert.equal(deploymentIdOf({ deployment_id: "x1" }), "x1");
  assert.equal(deploymentIdOf({ deployment: { deployment_id: "y2" } }), "y2");
  assert.equal(deploymentIdOf({ ok: false }), "");
});

test("the Ship page deploys through startDeploy, not the blocking route", () => {
  const page = readFileSync(new URL("../../app/ship/page.tsx", import.meta.url), "utf8");
  assert.match(page, /startDeploy\(/);
  assert.doesNotMatch(page, /"\/api\/ship\/engine"/);
  assert.doesNotMatch(page, /LONG_TIMEOUT_MS/);
  assert.ok(START_TIMEOUT_MS <= 30_000);
});

test("the deploy page keeps a running deploy up to date", () => {
  const page = readFileSync(
    new URL("../../app/ship/deploy/[id]/page.tsx", import.meta.url),
    "utf8",
  );
  assert.match(page, /isRunning\(/);
  assert.match(page, /case "running"/);
  assert.match(page, /case "interrupted"/);
});

// --- item 5: vault env bindings from /ship, through #240's rules ---

const KEY_BINDING = { envName: "DATABASE_URL", source: "key" as const, id: "k1" };
const PW_BINDING = { envName: "ADMIN_PASSWORD", source: "secret" as const, id: "s1" };

test("bindings go out as secrets [{env_name, key_id|secret_id}] for a host that carries env", async () => {
  const { calls, post } = recorder({ deployment_id: "d1" });
  await startDeploy(post, {
    ...REQ,
    target: "vps_ssh",
    bindings: [KEY_BINDING, PW_BINDING],
    carriesAppEnv: true,
  });
  assert.equal(calls.length, 1);
  assert.deepEqual((calls[0].body as { secrets: unknown }).secrets, [
    { env_name: "DATABASE_URL", key_id: "k1" },
    { env_name: "ADMIN_PASSWORD", secret_id: "s1" },
  ]);
});

test("bindings for a host that cannot carry env are refused before anything is sent", async () => {
  const { calls, post } = recorder({ deployment_id: "d1" });
  const out = await startDeploy(post, {
    ...REQ,
    target: "cloudflare_pages",
    bindings: [KEY_BINDING],
    carriesAppEnv: false,
  });
  assert.equal(out.kind, "refused");
  assert.equal(calls.length, 0, "nothing may reach the backend, so nothing is decrypted");
  assert.equal(
    deployBody({ ...REQ, bindings: [KEY_BINDING], carriesAppEnv: false }).secrets,
    undefined,
  );
});

test("no bindings, no secrets field", () => {
  assert.equal(deployBody({ ...REQ, carriesAppEnv: true }).secrets, undefined);
});

test("binding names follow the backend rule and are unique", () => {
  assert.equal(bindingError([KEY_BINDING, PW_BINDING]), "");
  assert.match(bindingError([{ ...KEY_BINDING, envName: "9LIVES" }]), /not a valid setting name/);
  assert.match(bindingError([{ ...KEY_BINDING, envName: "MY-VAR" }]), /not a valid setting name/);
  assert.match(bindingError([KEY_BINDING, { ...PW_BINDING, envName: "DATABASE_URL" }]), /twice/);
  assert.match(bindingError([{ ...KEY_BINDING, id: "" }]), /Choose a vault value/);
});

test("the picker offers keys and active passwords, never cards", () => {
  const choices = bindingChoices(
    [{ id: "k1", label: "Neon DB", provider: "custom" }],
    [
      { id: "s1", label: "admin", kind: "password", lifecycle: "active" },
      { id: "s2", label: "old", kind: "password", lifecycle: "revoked" },
      { id: "c1", label: "visa", kind: "payment_card", lifecycle: "active" },
    ],
  );
  assert.deepEqual(
    choices.map((c) => c.value),
    ["key:k1", "secret:s1"],
  );
});

test("delivered names come from the host step's env_delivered", () => {
  assert.deepEqual(
    deliveredEnvNames({
      steps: [
        { id: "build", env_delivered: ["NOPE"] },
        { id: "host", env_delivered: ["DATABASE_URL"] },
      ],
    }),
    ["DATABASE_URL"],
  );
});

test("the Ship page offers env bindings only where the target carries env", () => {
  const page = readFileSync(new URL("../../app/ship/page.tsx", import.meta.url), "utf8");
  assert.match(page, /carries_app_env/);
  assert.match(page, /bindingChoices\(/);
  assert.match(page, /bindings,/);
  // The engine returns public_url under `deployment`; a top-level read never renders.
  assert.doesNotMatch(page, /deployOut[^\n]*\.public_url/);
});

test("the deploy page shows the env the host received and reads deployment.public_url", () => {
  const page = readFileSync(
    new URL("../../app/ship/deploy/[id]/page.tsx", import.meta.url),
    "utf8",
  );
  assert.match(page, /deliveredEnvNames\(/);
  assert.match(page, /dep\.public_url/);
});
