"use strict";

const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { forkSpecs, launchForks } = require("./launchForks");

test("fork specs point at FreeRoute and FreeBuild", () => {
  const specs = forkSpecs("E:\\OpenVault");
  assert.deepEqual(
    specs.map((spec) => spec.name),
    ["freeroute", "freebuild"],
  );
  assert.equal(specs[0].port, 20128);
  assert.equal(specs[1].port, 3001);
});

test("missing trees are not launched", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ov-forks-"));
  const started = launchForks(root, () => {
    throw new Error("spawn should not run");
  });
  assert.deepEqual(
    started.map((row) => row.status),
    ["missing", "missing"],
  );
});

test("a present package is launched with npm run dev", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ov-forks-"));
  const router = path.join(root, "apps", "router");
  fs.mkdirSync(router, { recursive: true });
  const marker = path.join(router, "started.txt");
  fs.writeFileSync(
    path.join(router, "start.js"),
    `require("fs").writeFileSync(${JSON.stringify(marker)}, "1");\n`,
  );
  fs.writeFileSync(
    path.join(router, "package.json"),
    JSON.stringify({ scripts: { dev: "node start.js" } }),
  );
  const started = launchForks(root);
  const route = started.find((row) => row.name === "freeroute");
  const ship = started.find((row) => row.name === "freebuild");
  assert.equal(route.status, "started");
  assert.equal(typeof route.pid, "number");
  assert.equal(ship.status, "missing");
  const deadline = Date.now() + 15000;
  while (!fs.existsSync(marker) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.equal(fs.readFileSync(marker, "utf8"), "1");
  if (route.child) route.child.kill();
});
