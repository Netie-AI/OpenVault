import assert from "node:assert/strict";
import { test } from "node:test";

import { ApiError } from "../lib/api/client.ts";
import { ADMIN_REQUIRED } from "./copy.ts";
import { keyActionError } from "./errors.ts";

function apiError(status: number, message: string): ApiError {
  return new ApiError({ kind: "http", status, method: "POST", url: "/api/keys", message });
}

test("a 401 on a key save says how to get in, not a bare unauthorized", () => {
  assert.equal(keyActionError(apiError(401, "unauthorized"), "fallback"), ADMIN_REQUIRED);
  assert.equal(ADMIN_REQUIRED.toLowerCase().includes("unauthorized"), false);
});

test("other failures keep the server message or the fallback", () => {
  assert.equal(keyActionError(apiError(409, "duplicate key"), "fallback"), "duplicate key");
  assert.equal(keyActionError(apiError(500, ""), "fallback"), "fallback");
  assert.equal(keyActionError(new Error("boom"), "fallback"), "fallback");
});
