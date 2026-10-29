"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { spawn } = require("node:child_process");

const USE_SHELL = process.platform === "win32";

/** FreeRoute and FreeBuild, the two engines OpenVault launches. */
function forkSpecs(repoRoot) {
  return [
    {
      name: "freeroute",
      cwd: path.join(repoRoot, "apps", "router"),
      port: 20128,
    },
    {
      name: "freebuild",
      cwd: path.join(repoRoot, "apps", "ship"),
      port: 3001,
    },
  ];
}

/**
 * Start each fork whose package.json is on disk. Missing trees are reported,
 * not invented. The caller owns the child processes.
 */
function launchForks(repoRoot, spawnImpl = spawn) {
  const started = [];
  for (const spec of forkSpecs(repoRoot)) {
    const pkg = path.join(spec.cwd, "package.json");
    if (!fs.existsSync(pkg)) {
      started.push({ name: spec.name, status: "missing", port: spec.port, pid: null });
      continue;
    }
    const child = spawnImpl("npm", ["run", "dev"], {
      cwd: spec.cwd,
      env: { ...process.env, PORT: String(spec.port) },
      stdio: "ignore",
      windowsHide: true,
      shell: USE_SHELL,
    });
    started.push({
      name: spec.name,
      status: "started",
      port: spec.port,
      pid: child.pid ?? null,
      child,
    });
  }
  return started;
}

module.exports = { forkSpecs, launchForks };
