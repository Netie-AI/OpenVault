import assert from "node:assert/strict";
import { test } from "node:test";
import { ApiError } from "../../lib/api/client.ts";
import { ADMIN_RETRY, expiresIn, friendlyError } from "../system/consoleErrors.ts";
import { decideError, grantBadge, isWrongCode, normalizeCode } from "./grantShared.ts";

function httpError(status: number, message: string, body: unknown = { detail: message }): ApiError {
  return new ApiError({
    kind: "http",
    status,
    method: "POST",
    url: "/ov-api/api/local/grants/x/decide",
    message,
    detail: message,
    body,
  });
}

test("a wrong pairing code names the app and the try limit", () => {
  const msg = decideError(httpError(403, "pairing code does not match"), true, "ProbeApp");
  assert.match(msg, /does not match what ProbeApp shows/);
  assert.match(msg, /5 wrong tries/);
});

test("a loopback-only 403 is not reported as a wrong code", () => {
  const err = httpError(403, "decide app grant is loopback-only");
  assert.equal(isWrongCode(err), false);
  assert.doesNotMatch(decideError(err, true, "ProbeApp"), /does not match/);
  assert.match(decideError(err, true, "ProbeApp"), /vault machine/);
  assert.equal(isWrongCode(httpError(403, "pairing code does not match")), true);
});

test("decided or expired grants say what to do next", () => {
  assert.match(decideError(httpError(400, "grant expired"), true, "ProbeApp"), /Ask ProbeApp to start a new one/);
  assert.match(decideError(httpError(400, "grant is ready"), false, "ProbeApp"), /already approved or denied/);
  assert.match(decideError(httpError(404, "grant not found"), true, "ProbeApp"), /gone/);
});

test("a 401 never surfaces the raw unauthorized text", () => {
  const err = httpError(401, "unauthorized", { error: { message: "unauthorized" } });
  assert.equal(friendlyError(err, "Approving"), ADMIN_RETRY);
  assert.equal(decideError(err, true, "ProbeApp"), ADMIN_RETRY);
});

test("a dead backend behind the rewrite reads as not answering", () => {
  const err = httpError(500, "HTTP 500 Internal Server Error", "Internal Server Error");
  assert.match(friendlyError(err, "Listing app requests"), /not answering/);
  const net = new ApiError({ kind: "network", status: 0, method: "GET", url: "/ov-api/x", message: "failed" });
  assert.match(friendlyError(net, "Listing app requests"), /not answering/);
});

test("codes are trimmed and uppercased like the app prints them", () => {
  assert.equal(normalizeCode(" a1 b2 "), "A1B2");
  assert.equal(grantBadge("pending").label, "Waiting for code");
  assert.equal(grantBadge("ready").tone, "ok");
});

test("expiry reads in minutes", () => {
  const now = 1_000_000_000_000;
  assert.equal(expiresIn(now / 1000 + 12 * 60 + 5, now), "expires in 12 min");
  assert.equal(expiresIn(now / 1000 + 30, now), "expires in under a minute");
  assert.equal(expiresIn(now / 1000 - 1, now), "expired");
  assert.equal(expiresIn(undefined, now), "");
});
