/**
 * OpenVault Electron Desktop Shell
 *
 * Patterns from OmniRoute electron/main.js:
 * waitForServer, createTray, CSP, before-quit, single-instance, processTree.
 */

const {
  app,
  BrowserWindow,
  ipcMain,
  Tray,
  Menu,
  nativeImage,
  shell,
  session,
  dialog,
  clipboard,
} = require("electron");
const path = require("path");
const fs = require("fs");
const { spawn } = require("child_process");
const { killProcessTree } = require("./processTree");
const {
  waitForServer,
  htmlVerdict,
  missingServerShouldStart,
} = require("./lib/waitForServer");
const { signInUrl } = require("./lib/consoleSignIn");

const gotTheLock = app.requestSingleInstanceLock();
if (!gotTheLock) {
  app.quit();
  process.exit(0);
}

const isDev = process.env.NODE_ENV === "development" || !app.isPackaged;
const USE_SHELL = process.platform === "win32";

// apps/shell/electron → repo root (OpenVault)
const REPO_ROOT = path.resolve(__dirname, "..", "..", "..");
const OPENMW_DIR = path.join(REPO_ROOT, "OpenMW");
const WEB_DIR = path.join(REPO_ROOT, "apps", "web");
const ASSETS_PATH = path.join(__dirname, "..", "assets");
// One vault home for the API, the console and the sign-in link. The console
// reads the admin token from here, so it must match the API's.
const OPENVAULT_HOME = process.env.OPENVAULT_HOME || path.join(REPO_ROOT, ".openvault");
const SERVER_ENV = { ...process.env, OPENVAULT_HOME };

const API_HOST = "127.0.0.1";
const API_PORT = 5000;
const WEB_PORT = 3010;
const API_HEALTH_URL = `http://${API_HOST}:${API_PORT}/api/healthz`;
const WEB_URL = `http://${API_HOST}:${WEB_PORT}`;

let mainWindow = null;
let tray = null;
let apiServer = null;
let webServer = null;
let webWatchdog = null;
let lastWebRestartAt = 0;
const WEB_WATCHDOG_MS = 20000;
const WEB_RESTART_COOLDOWN_MS = 10000;
let serversStopped = false;
let clipboardTimer = null;
let lastClipboardText = "";

/** Cheap shape check — full provider inference stays in the Next renderer. */
function looksLikeApiSecretRough(text) {
  if (typeof text !== "string") return false;
  const value = text.trim();
  if (value.length < 16 || value.length > 512) return false;
  if (/\s/.test(value)) return false;
  return /^(sk-|sk-ant-|sk-or-v1-|gsk_|hf_|AIza|AQ\.|xai-|pplx-|r8_|csk-|nvapi-|fw_|tgp_v1_|ms-|ghp_|gho_|ghu_|ghs_|github_pat_)/i.test(
    value
  );
}

function startClipboardWatch() {
  if (clipboardTimer) return;
  clipboardTimer = setInterval(() => {
    try {
      const text = clipboard.readText();
      if (!text || text === lastClipboardText) return;
      lastClipboardText = text;
      if (!looksLikeApiSecretRough(text)) return;
      sendToRenderer("openvault:clipboard-secret", { secret: text.trim() });
    } catch {
      /* clipboard busy */
    }
  }, 800);
}

function stopClipboardWatch() {
  if (clipboardTimer) {
    clearInterval(clipboardTimer);
    clipboardTimer = null;
  }
}

/** Default OFF — CLIPDROP_CONTRACT §3: background poll needs a visible Settings toggle. */
let clipboardWatchEnabled = false;

function setClipboardWatchEnabled(enabled) {
  clipboardWatchEnabled = Boolean(enabled);
  if (clipboardWatchEnabled) startClipboardWatch();
  else stopClipboardWatch();
  return clipboardWatchEnabled;
}

//: label -> non-zero exit code, for the readiness dialog. sendToRenderer cannot
//: carry this: mainWindow is still null while the servers start, so a start-up
//: failure is dropped on the floor, and nothing in apps/web subscribes to
//: "server-status" anyway.
const lastProcessExit = {};
let pendingGrantPath = "";

function grantPathFromArgv(argv) {
  if (!Array.isArray(argv)) return "";
  const raw = argv.find((a) => typeof a === "string" && /^openvault:/i.test(a.trim()));
  if (!raw) return "";
  try {
    const u = new URL(raw.trim());
    const host = (u.hostname || "").toLowerCase();
    const parts = u.pathname.split("/").filter(Boolean);
    if (host === "grant") {
      const id = (u.pathname.replace(/^\//, "") || parts[0] || "").trim();
      return id ? `/grant/${id}` : "";
    }
    if (parts[0] === "grant" && parts[1]) return `/grant/${parts[1]}`;
  } catch {
    return "";
  }
  return "";
}

function registerOpenVaultProtocol() {
  if (process.defaultApp) {
    if (process.argv.length >= 2) {
      app.setAsDefaultProtocolClient("openvault", process.execPath, [
        path.resolve(process.argv[1]),
      ]);
    }
  } else {
    app.setAsDefaultProtocolClient("openvault");
  }
}

function showGrant(grantPath) {
  if (!grantPath) return;
  pendingGrantPath = grantPath;
  if (mainWindow && !mainWindow.isDestroyed()) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
    mainWindow.loadURL(WEB_URL + grantPath);
  }
}

function sendToRenderer(channel, data) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send(channel, data);
  }
}

/**
 * Wait for a local service, printing a visible waiting state as it goes.
 *
 * The probe itself lives in ./lib/waitForServer.js - see that file for why the
 * previous inline version could never time out. This wrapper only adds the
 * progress reporting, so a slow cold compile looks like progress rather than a
 * frozen app (R-0011: a degradation nobody can see is a lie).
 *
 * `options` is forwarded to the probe, which is how the web service asks for
 * `expectHtml` without this wrapper knowing what HTML is.
 */
async function awaitService(url, label, timeoutMs, options = {}) {
  console.log(`[OpenVault] Waiting for ${label} at ${url} ...`);
  let lastState = "";
  const result = await waitForServer(url, timeoutMs, {
    ...options,
    onProgress: ({ state, elapsedMs, detail }) => {
      if (state === lastState) return;
      lastState = state;
      const seconds = Math.round(elapsedMs / 1000);
      if (state === "stalled") {
        console.warn(
          `[OpenVault] ${label} accepted the connection but has not answered (${seconds}s). ` +
            "A stale dev server on this port would look exactly like this."
        );
      } else if (state === "compiling") {
        console.log(
          `[OpenVault] ${label} is answering but has not finished building (${seconds}s): ${detail}`
        );
      } else if (state === "unreachable") {
        console.log(`[OpenVault] ${label} not up yet (${seconds}s): ${detail}`);
      }
      sendToRenderer("server-status", {
        status: "starting",
        service: label,
        state,
        elapsedMs,
      });
    },
  });

  console.log(
    `[OpenVault] ${label} -> ${result.reason} after ${Math.round(result.elapsedMs / 1000)}s ` +
      `(${result.attempts} attempts)`
  );
  return result;
}

/**
 * One-shot "is it already up?" check, used before we start anything.
 *
 * Starting a second copy of a server that is already serving just fails to
 * bind, so the shell reuses what is there. The HTML variant shares its verdict
 * with the polling probe rather than reimplementing it - two copies of "does
 * this look like the app" is how they drift apart.
 */
async function probeOk(url, html) {
  try {
    const res = await fetch(url, { headers: html ? { Accept: "text/html" } : {} });
    if (!html) return res.ok;
    return (await htmlVerdict(res)) === null;
  } catch {
    return false;
  }
}

/**
 * Wait until `url` serves the app, not merely until something answers there.
 *
 * A bound port is not a served page: Next answers 200 with a "Compiling..."
 * shell for as long as the build takes, and on this exFAT volume that is long.
 * The window used to open onto that shell.
 */
async function waitForHtml(url, timeoutMs = 180000) {
  return awaitService(url, "web", timeoutMs, { expectHtml: true });
}

/**
 * The failures need opposite remedies, so say which one happened rather than
 * the old catch-all "never became ready".
 */
function readinessAdvice(result, url) {
  if (result.reason === "compiling") {
    return [
      `${url} is answering, but it is still building after ` +
        `${Math.round(result.elapsedMs / 1000)}s (${result.lastError || "no detail"}).`,
      "The server is alive - do not kill it and do not start a second copy.",
      "Either the build is genuinely slow on this volume, or it has failed;",
      "the build log in the console window has the real reason.",
    ];
  }
  if (result.reason === "stalled") {
    return [
      `Something is listening on ${url} but never answered ` +
        `(${result.attempts} attempts over ${Math.round(result.elapsedMs / 1000)}s).`,
      "That is a wedged or stale server holding the port, not a missing one -",
      "starting another copy will only fail to bind. Stop the process on that",
      "port and start it again.",
    ];
  }
  return [`Nothing is answering ${url}.`, `Last error: ${result.lastError || "no response"}.`];
}

async function waitForServerExit(proc, timeoutMs = 5000) {
  if (!proc) return;
  await Promise.race([
    new Promise((r) => proc.once("exit", r)),
    new Promise((r) =>
      setTimeout(() => {
        try {
          killProcessTree(proc, { signal: "SIGKILL" });
        } catch {
          /* already dead */
        }
        r();
      }, timeoutMs)
    ),
  ]);
}

function attachProcessLogging(proc, label) {
  proc.stdout?.on("data", (data) => {
    process.stdout.write(`[${label}] ${data}`);
  });
  proc.stderr?.on("data", (data) => {
    process.stderr.write(`[${label}:err] ${data}`);
  });
  proc.on("error", (err) => {
    console.error(`[OpenVault] Failed to start ${label}:`, err);
    sendToRenderer("server-status", { status: "error", service: label });
  });
  proc.on("exit", (code) => {
    console.log(`[OpenVault] ${label} exited with code:`, code);
    if (code) lastProcessExit[label] = code;
    sendToRenderer("server-status", { status: "stopped", service: label, code });
    if (label === "web" && proc === webServer) {
      webServer = null;
      void maybeRestartWeb();
    }
    if (label === "api" && proc === apiServer) {
      apiServer = null;
    }
  });
}

function startApiServer() {
  console.log("[OpenVault] Starting FastAPI on", API_HEALTH_URL);
  sendToRenderer("server-status", { status: "starting", service: "api", port: API_PORT });

  apiServer = spawn(
    "uv",
    [
      "run",
      "--directory",
      OPENMW_DIR,
      "openmw",
      // `console`, not `serve`: the Typer app registers console/demo-ui/doctor/
      // infer/route/train and nothing else, so `serve` exited 2 on every cold
      // start. Electron is the browser here, so keep the CLI from opening a
      // second one.
      "console",
      "--host",
      API_HOST,
      "--port",
      String(API_PORT),
      "--no-open-browser",
    ],
    {
      cwd: OPENMW_DIR,
      // Pin the vault home. Without it paths.py falls back to
      // ~/.openvault while every other launcher pins <repo>/.openvault, so
      // the desktop app silently talks to a *different* key store than the
      // PowerShell scripts - and which one you get depends on who won :5000
      // first. Start-NetieStack.ps1 has pinned this since it was written; the
      // pin was simply never copied here.
      env: SERVER_ENV,
      stdio: "pipe",
      windowsHide: true,
      shell: USE_SHELL,
    }
  );
  attachProcessLogging(apiServer, "api");
}

function npmScriptUsed() {
  if (process.env.OPENVAULT_DEV === "1") return "dev";
  if (process.env.OPENVAULT_PROD === "1") return "start";
  const buildId = path.join(WEB_DIR, ".next", "BUILD_ID");
  return fs.existsSync(buildId) ? "start" : "dev";
}

function startWebServer() {
  // `dev` is webpack (package.json). Turbopack panics on this exFAT volume.
  // Prefer `next start` when .next/BUILD_ID exists. OPENVAULT_DEV=1 forces webpack-dev.
  const npmScript = npmScriptUsed();
  console.log("[OpenVault] Starting Next.js on", WEB_URL, `(${npmScript})`);
  sendToRenderer("server-status", { status: "starting", service: "web", port: WEB_PORT });

  webServer = spawn("npm", ["--prefix", WEB_DIR, "run", npmScript], {
    cwd: REPO_ROOT,
    env: SERVER_ENV,
    stdio: "pipe",
    windowsHide: true,
    shell: USE_SHELL,
  });
  attachProcessLogging(webServer, "web");
}

async function maybeRestartWeb() {
  // Reused :3010 is not our child. If that process dies, the window stays open
  // on a dead port unless we spawn. Never spawn over compiling/stalled.
  if (serversStopped || app.isQuitting) return;
  if (webServer) return;
  const now = Date.now();
  if (now - lastWebRestartAt < WEB_RESTART_COOLDOWN_MS) return;
  const result = await waitForServer(WEB_URL, 3000, { expectHtml: true });
  if (!missingServerShouldStart(result.reason)) return;
  if (serversStopped || webServer) return;
  lastWebRestartAt = Date.now();
  console.log("[OpenVault] Web is gone; starting it again.");
  startWebServer();
}

function startWebWatchdog() {
  if (webWatchdog) return;
  webWatchdog = setInterval(() => {
    void maybeRestartWeb();
  }, WEB_WATCHDOG_MS);
}

function stopWebWatchdog() {
  if (webWatchdog) {
    clearInterval(webWatchdog);
    webWatchdog = null;
  }
}

function stopServers() {
  if (apiServer) {
    killProcessTree(apiServer, { signal: "SIGTERM" });
    apiServer = null;
  }
  if (webServer) {
    killProcessTree(webServer, { signal: "SIGTERM" });
    webServer = null;
  }
}

function setupContentSecurityPolicy() {
  session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
    const scriptSrc = isDev
      ? "script-src 'self' 'unsafe-inline' 'unsafe-eval' blob:"
      : "script-src 'self' 'unsafe-inline' blob:";

    const csp = [
      "default-src 'self'",
      "base-uri 'self'",
      "object-src 'none'",
      "frame-ancestors 'none'",
      "frame-src 'none'",
      "child-src 'none'",
      "form-action 'self'",
      "connect-src 'self' http://127.0.0.1:5000 http://127.0.0.1:3010",
      scriptSrc,
      "script-src-attr 'none'",
      "style-src 'self' 'unsafe-inline'",
      "font-src 'self' data:",
      "img-src 'self' data: blob:",
      "media-src 'self' data: blob:",
      "worker-src 'self' blob:",
      "manifest-src 'self'",
    ].join("; ");

    callback({
      responseHeaders: {
        ...details.responseHeaders,
        "Content-Security-Policy": [csp],
        "Permissions-Policy": [
          "publickey-credentials-get=(self), publickey-credentials-create=(self)",
        ],
      },
    });
  });
}

function setupWebAuthnPermissions() {
  session.defaultSession.setPermissionRequestHandler((_webContents, permission, callback) => {
    if (
      permission === "publickey-credentials-get" ||
      permission === "publickey-credentials-create"
    ) {
      callback(true);
      return;
    }
    callback(true);
  });
  session.defaultSession.setPermissionCheckHandler((_webContents, permission) => {
    if (
      permission === "publickey-credentials-get" ||
      permission === "publickey-credentials-create"
    ) {
      return true;
    }
    return true;
  });
}

function createWindow() {
  const platformWindowOptions =
    process.platform === "darwin"
      ? { titleBarStyle: "hiddenInset", trafficLightPosition: { x: 16, y: 16 } }
      : { titleBarStyle: "default" };

  mainWindow = new BrowserWindow({
    width: 1400,
    height: 900,
    minWidth: 1024,
    minHeight: 700,
    title: "OpenVault",
    icon: path.join(ASSETS_PATH, "icon.png"),
    webPreferences: {
      preload: path.join(__dirname, "preload-openvault.js"),
      contextIsolation: true,
      nodeIntegration: false,
      webSecurity: true,
      webviewTag: false,
    },
    show: false,
    backgroundColor: "#0a0a0a",
    autoHideMenuBar: true,
    ...platformWindowOptions,
  });

  const startPath = pendingGrantPath || "/";
  pendingGrantPath = "";
  // Sign the window in on first load; it then stays signed in for 30 days.
  mainWindow.loadURL(signInUrl(WEB_URL, startPath, SERVER_ENV));

  if (process.env.OPENVAULT_DEVTOOLS === "1") {
    mainWindow.webContents.openDevTools({ mode: "detach" });
  }

  mainWindow.once("ready-to-show", () => {
    mainWindow.show();
  });

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    try {
      const parsedUrl = new URL(url);
      if (["http:", "https:"].includes(parsedUrl.protocol)) {
        shell.openExternal(url);
      } else {
        console.warn("[OpenVault] Blocked unsafe protocol:", parsedUrl.protocol);
      }
    } catch {
      console.error("[OpenVault] Blocked invalid URL:", url);
    }
    return { action: "deny" };
  });

  mainWindow.on("close", (event) => {
    if (!app.isQuitting) {
      event.preventDefault();
      mainWindow.hide();
    }
    return false;
  });

  mainWindow.on("closed", () => {
    mainWindow = null;
  });
}

function createTray() {
  if (tray) {
    tray.destroy();
    tray = null;
  }

  const iconPath = path.join(ASSETS_PATH, "tray-icon.png");
  let icon;
  try {
    icon = nativeImage.createFromPath(iconPath);
    if (icon.isEmpty()) icon = nativeImage.createEmpty();
    if (process.platform === "darwin" && !icon.isEmpty()) {
      icon = icon.resize({ width: 20, height: 20 });
      icon.setTemplateImage(true);
    }
  } catch {
    icon = nativeImage.createEmpty();
  }

  tray = new Tray(icon);

  const contextMenu = Menu.buildFromTemplate([
    {
      label: "Open OpenVault",
      click: () => {
        if (mainWindow) {
          mainWindow.show();
          mainWindow.focus();
        }
      },
    },
    {
      label: "Get free keys",
      click: () => {
        if (mainWindow) {
          mainWindow.show();
          mainWindow.focus();
          mainWindow.loadURL(WEB_URL + "/keys#free");
        }
      },
    },
    {
      label: "Open in Browser",
      click: () => shell.openExternal(signInUrl(WEB_URL, "/", SERVER_ENV)),
    },
    { type: "separator" },
    {
      label: "Quit",
      click: () => {
        app.isQuitting = true;
        app.quit();
      },
    },
  ]);

  tray.setToolTip("OpenVault");
  tray.setContextMenu(contextMenu);

  tray.on("double-click", () => {
    if (mainWindow) {
      mainWindow.show();
      mainWindow.focus();
    }
  });
}

function setupIpcHandlers() {
  ipcMain.handle("openvault:getAppInfo", () => ({
    name: app.getName(),
    version: app.getVersion(),
    platform: process.platform,
    isDev,
    apiPort: API_PORT,
    webPort: WEB_PORT,
    repoRoot: REPO_ROOT,
  }));

  ipcMain.handle("openvault:pickFolder", async () => {
    const result = await dialog.showOpenDialog(mainWindow ?? undefined, {
      properties: ["openDirectory"],
    });
    if (result.canceled || !result.filePaths.length) {
      return { ok: false, path: "", error: "cancelled" };
    }
    return { ok: true, path: result.filePaths[0], error: null };
  });

  ipcMain.handle("openvault:openExternal", (_event, url) => {
    try {
      const parsedUrl = new URL(url);
      if (["http:", "https:"].includes(parsedUrl.protocol)) {
        shell.openExternal(url);
      }
    } catch {
      console.error("[OpenVault] Blocked invalid URL:", url);
    }
  });

  ipcMain.handle("openvault:getClipboardWatch", () => ({
    enabled: clipboardWatchEnabled,
  }));

  ipcMain.handle("openvault:setClipboardWatch", (_event, enabled) => ({
    enabled: setClipboardWatchEnabled(Boolean(enabled)),
  }));
}

app.on("second-instance", (_event, commandLine) => {
  showGrant(grantPathFromArgv(commandLine));
  if (mainWindow) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
  }
});

app.on("open-url", (event, url) => {
  event.preventDefault();
  showGrant(grantPathFromArgv([url]));
});

app.whenReady().then(async () => {
  registerOpenVaultProtocol();
  pendingGrantPath = grantPathFromArgv(process.argv) || pendingGrantPath;
  setupContentSecurityPolicy();
  setupWebAuthnPermissions();
  setupIpcHandlers();

  if (await probeOk(API_HEALTH_URL, false)) {
    console.log("[OpenVault] Custody API already answering - reusing it.");
  } else {
    startApiServer();
  }
  if (await probeOk(WEB_URL, true)) {
    console.log("[OpenVault] Web already serving HTML - reusing it.");
  } else {
    startWebServer();
  }

  const apiReady = await awaitService(API_HEALTH_URL, "api");
  if (apiReady.ok) {
    sendToRenderer("server-status", { status: "running", service: "api", port: API_PORT });
  } else {
    // Do not open a window that silently cannot work. Every panel proxies
    // /ov-api/* to the custody API, so without it the app paints fine and then
    // fails on every action - which reads as "the backend is flaky today"
    // rather than "the backend was never started" (R-0011).
    const code = lastProcessExit.api;
    dialog.showErrorBox(
      "OpenVault custody API did not start",
      [
        ...readinessAdvice(apiReady, API_HEALTH_URL),
        ...(code ? [`The API process exited with code ${code}.`] : []),
        "",
        "Every panel in this app talks to that API, so it would open unable to do anything.",
        "Start it by hand to see the real error:",
        `  cd ${OPENMW_DIR}`,
        `  uv run --no-sync openmw console --host ${API_HOST} --port ${API_PORT}`,
      ].join("\n")
    );
  }

  const webReady = await waitForHtml(WEB_URL, 180000);
  if (!webReady.ok) {
    // Same reasoning as the api branch above: the return value was previously
    // discarded and the window opened on a dead port, so a hard start-up
    // failure looked like a blank app rather than a failure (R-0011).
    const code = lastProcessExit.web;
    dialog.showErrorBox(
      "OpenVault console did not start",
      [
        ...readinessAdvice(webReady, WEB_URL),
        ...(code ? [`The web process exited with code ${code}.`] : []),
        "",
        "Start it by hand to see the real error:",
        `  npm --prefix ${WEB_DIR} run ${npmScriptUsed()}`,
      ].join("\n")
    );
    return;
  }
  sendToRenderer("server-status", { status: "running", service: "web", port: WEB_PORT });
  startWebWatchdog();

  createWindow();
  createTray();
  // Clipboard watch stays OFF until Settings enables it (CLIPDROP_CONTRACT §3 / §7).
});

app.on("will-quit", () => {
  stopClipboardWatch();
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") {
    app.quit();
  }
});

app.on("before-quit", async (event) => {
  if ((apiServer || webServer) && !serversStopped) {
    event.preventDefault();
    app.isQuitting = true;
    serversStopped = true;
    stopWebWatchdog();

    const apiToStop = apiServer;
    const webToStop = webServer;
    stopServers();

    await Promise.all([waitForServerExit(apiToStop), waitForServerExit(webToStop)]);

    app.quit();
  } else {
    app.isQuitting = true;
    serversStopped = true;
    stopWebWatchdog();
  }
});

app.on("activate", () => {
  if (BrowserWindow.getAllWindows().length === 0) {
    createWindow();
  } else if (mainWindow) {
    mainWindow.show();
  }
});

process.on("uncaughtException", (error) => {
  console.error("[OpenVault] Uncaught Exception:", error);
});

process.on("unhandledRejection", (reason) => {
  console.error("[OpenVault] Unhandled Rejection:", reason);
});
