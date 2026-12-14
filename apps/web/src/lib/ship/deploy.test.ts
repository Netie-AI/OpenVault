/**
 * Console deploy start (ov#191). No network: the poster is a stub.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  SHIP_START_PATH,
  START_TIMEOUT_MS,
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
