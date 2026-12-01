/**
 * Sign-in link for the console, so the desktop window and "Open in Browser"
 * start signed in.
 *
 * Must match apps/web/src/server/authz/consoleSession.ts: the code is
 * `<unix seconds>.<hex HMAC-SHA256(admin token, "openvault-console-login:v1:" + seconds)>`,
 * good for ten minutes. It goes in the URL fragment of /signin, so it never
 * reaches a server log; the page posts it to /console/login once.
 *
 * The token path matches localAdminTokenPath() in loopbackVaultAdmin.ts:
 * OPENVAULT_ADMIN_TOKEN_PATH, else $OPENVAULT_HOME/admin_token, else
 * ~/.openvault/admin_token.
 */

const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const LOGIN_PURPOSE = "openvault-console-login:v1:";
const SIGNIN_PAGE = "/signin";

function expandHome(value, homedir) {
  const trimmed = value.trim();
  if (trimmed === "~") return homedir;
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return path.join(homedir, trimmed.slice(2));
  }
  return trimmed;
}

function adminTokenPath(env = process.env, homedir = os.homedir()) {
  const override = (env.OPENVAULT_ADMIN_TOKEN_PATH || "").trim();
  if (override) return expandHome(override, homedir);
  const home = (env.OPENVAULT_HOME || "").trim();
  const root = home ? expandHome(home, homedir) : path.join(homedir, ".openvault");
  return path.join(root, "admin_token");
}

/** Same checks as sanitizeAdminToken() on the console side. "" when unusable. */
function sanitizeAdminToken(raw) {
  const token = String(raw).trim();
  if (!token || token.length > 512) return "";
  if (/[\r\n\0,]/.test(token)) return "";
  return token;
}

function readAdminToken(env = process.env, read = (file) => fs.readFileSync(file, "utf8")) {
  try {
    return sanitizeAdminToken(read(adminTokenPath(env)));
  } catch {
    return "";
  }
}

function mintLoginCode(token, nowS = Math.floor(Date.now() / 1000)) {
  const ts = Math.floor(nowS);
  const mac = crypto.createHmac("sha256", token).update(`${LOGIN_PURPOSE}${ts}`).digest("hex");
  return `${ts}.${mac}`;
}

/** A console path to land on; anything else becomes "/". */
function safeNext(nextPath) {
  if (typeof nextPath !== "string" || !nextPath.startsWith("/")) return "/";
  if (nextPath.startsWith("//") || nextPath.includes("\\")) return "/";
  return nextPath;
}

/**
 * URL that signs a browser in and then opens `nextPath`. Without a readable
 * admin token it is the plain page, which offers the paste-once sign-in.
 */
function signInUrl(base, nextPath = "/", env = process.env, nowS, read) {
  const next = safeNext(nextPath);
  const token = readAdminToken(env, read);
  if (!token) return `${base}${next}`;
  const code = mintLoginCode(token, nowS === undefined ? Math.floor(Date.now() / 1000) : nowS);
  return `${base}${SIGNIN_PAGE}#code=${code}&next=${encodeURIComponent(next)}`;
}

module.exports = {
  adminTokenPath,
  mintLoginCode,
  readAdminToken,
  sanitizeAdminToken,
  signInUrl,
};
