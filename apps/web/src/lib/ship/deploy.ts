/**
 * Starting a Ship deploy from the console (ov#191).
 *
 * The page used to await `POST /api/ship/engine` for the whole deploy. Through
 * the :3010 rewrite proxy that request was cut at 30 s while the build kept
 * running unseen. Now the page calls `POST /api/ship/engine/start`, which
 * answers 202 with the deployment id at once, and the detail page follows the
 * stream. No request is held for the length of a build.
 */

/** Starts a deploy and answers with its id; the engine runs in the background. */
export const SHIP_START_PATH = "/api/ship/engine/start";

/** The start call only resolves bindings and saves a record, so it is quick. */
export const START_TIMEOUT_MS = 30_000;

export type DeployRequest = {
  target: string;
  project_path: string;
  hostname: string;
  vps_host: string;
};

export type StartOutcome =
  | { kind: "started"; deploymentId: string; out: Record<string, unknown> }
  | { kind: "refused"; reason: string; out: Record<string, unknown> };

export type Poster = (
  path: string,
  body: unknown,
  options: { timeoutMs: number },
) => Promise<Record<string, unknown>>;

/** The request body for a deploy. */
export function deployBody(req: DeployRequest): Record<string, unknown> {
  return {
    target: req.target,
    project_path: req.project_path.trim(),
    hostname: req.hostname.trim(),
    vps_host: req.vps_host.trim(),
    // The engine asks the adapter whether this machine has to build.
    run_build: false,
  };
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/** The deployment id from a start (top level) or a finished run (`deployment`). */
export function deploymentIdOf(out: Record<string, unknown>): string {
  if (typeof out.deployment_id === "string" && out.deployment_id) return out.deployment_id;
  const dep = asRecord(out.deployment);
  return typeof dep?.deployment_id === "string" ? dep.deployment_id : "";
}

/** Start a deploy. Resolves as soon as the backend has a deployment id. */
export async function startDeploy(post: Poster, req: DeployRequest): Promise<StartOutcome> {
  const out = await post(SHIP_START_PATH, deployBody(req), { timeoutMs: START_TIMEOUT_MS });
  const deploymentId = deploymentIdOf(out);
  if (deploymentId) return { kind: "started", deploymentId, out };
  return { kind: "refused", reason: typeof out.error === "string" ? out.error : "", out };
}

/** A deployment the engine is still working on. */
export function isRunning(status: string | undefined): boolean {
  return status === "running";
}
