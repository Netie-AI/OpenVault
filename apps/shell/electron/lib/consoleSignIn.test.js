/**
 * Tests for the desktop sign-in link.
 *
 * Run:  npm --prefix apps/shell test
 */

const test = require("node:test");
const assert = require("node:assert");
const crypto = require("node:crypto");
const path = require("node:path");

const {
  adminTokenPath,
  mintLoginCode,
  readAdminToken,
  sanitizeAdminToken,
  signInUrl,
} = require("./consoleSignIn");

const TOKEN = "t".repeat(43);
const NOW = 1_800_000_000;
const BASE = "http://127.0.0.1:3010";

test("the code is the console's HMAC of the login purpose and time", () => {
  const expected = crypto
    .createHmac("sha256", TOKEN)
    .update(`openvault-console-login:v1:${NOW}`)
    .digest("hex");
  assert.strictEqual(mintLoginCode(TOKEN, NOW), `${NOW}.${expected}`);
  assert.match(mintLoginCode(TOKEN, NOW + 0.9), new RegExp(`^${NOW}\\.[0-9a-f]{64}$`));
});

test("the token path follows the console's order", () => {
  const home = path.join("C:", "Users", "someone");
  assert.strictEqual(
    adminTokenPath({ OPENVAULT_ADMIN_TOKEN_PATH: " ~/x/tok ", OPENVAULT_HOME: "D:/ov" }, home),
    path.join(home, "x/tok"),
  );
  assert.strictEqual(adminTokenPath({ OPENVAULT_HOME: "D:/ov" }, home), path.join("D:/ov", "admin_token"));
  assert.strictEqual(adminTokenPath({}, home), path.join(home, ".openvault", "admin_token"));
});

test("unusable tokens read as empty", () => {
  assert.strictEqual(sanitizeAdminToken(`  ${TOKEN}\n`), TOKEN);
  assert.strictEqual(sanitizeAdminToken("   "), "");
  assert.strictEqual(sanitizeAdminToken("a,b"), "");
  assert.strictEqual(sanitizeAdminToken("a\nb"), "");
  assert.strictEqual(sanitizeAdminToken("x".repeat(513)), "");
  assert.strictEqual(
    readAdminToken({}, () => {
      throw new Error("missing");
    }),
    "",
  );
});

test("the link signs in through the fragment and keeps the page to open", () => {
  const url = signInUrl(BASE, "/grant/abc?x=1", { OPENVAULT_HOME: "D:/ov" }, NOW, () => TOKEN);
  assert.strictEqual(
    url,
    `${BASE}/signin#code=${mintLoginCode(TOKEN, NOW)}&next=${encodeURIComponent("/grant/abc?x=1")}`,
  );
  assert.ok(!url.split("#")[0].includes(mintLoginCode(TOKEN, NOW)));
});

test("odd start paths land on the home page", () => {
  for (const bad of ["", "//evil.example", "https://evil.example", "/\\evil", undefined]) {
    const url = signInUrl(BASE, bad, {}, NOW, () => TOKEN);
    assert.ok(url.endsWith(`&next=${encodeURIComponent("/")}`), String(bad));
  }
});

test("without a token the link is the plain page", () => {
  const read = () => {
    throw new Error("missing");
  };
  assert.strictEqual(signInUrl(BASE, "/keys", {}, NOW, read), `${BASE}/keys`);
});
