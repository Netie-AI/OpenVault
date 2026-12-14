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
  /** Vault values to put in the app's environment on the host. */
  bindings?: EnvBinding[];
  /**
   * From `/api/ship/targets` (`carries_app_env`, adapter-declared). Bindings for
   * a target that cannot carry env are never sent: the backend would refuse
   * them before decrypting, and the page should not offer them at all.
   */
  carriesAppEnv?: boolean;
};

/** One app env name bound to a vault key or a saved password, by id. */
export type EnvBinding = { envName: string; source: "key" | "secret"; id: string };

/** Same rule as the backend's `ShipEnvRef` (`inject._ENV_NAME_RE`). */
export const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** What is wrong with these bindings, in plain words; "" when they can be sent. */
export function bindingError(bindings: EnvBinding[]): string {
  const seen = new Set<string>();
  for (const b of bindings) {
    const name = b.envName.trim();
    if (!name) return "Give every app setting a name.";
    if (!ENV_NAME_RE.test(name)) {
      return `${name} is not a valid setting name. Use letters, digits and _, not starting with a digit.`;
    }
    if (seen.has(name)) return `${name} is listed twice.`;
    seen.add(name);
    if (!b.id) return `Choose a vault value for ${name}.`;
  }
  return "";
}

/** The `secrets` list `POST /api/ship/engine[/start]` takes. */
export function secretsPayload(
  bindings: EnvBinding[],
): Array<{ env_name: string; key_id?: string; secret_id?: string }> {
  return bindings.map((b) =>
    b.source === "key"
      ? { env_name: b.envName.trim(), key_id: b.id }
      : { env_name: b.envName.trim(), secret_id: b.id },
  );
}

export type VaultKeyRow = { id?: string; label?: string; provider?: string; enabled?: boolean };
export type VaultSecretRow = { id?: string; label?: string; kind?: string; lifecycle?: string };
export type BindingChoice = { value: string; label: string; source: "key" | "secret"; id: string };

/**
 * What the picker offers: vault keys, and saved passwords that are active.
 * Labels only; nothing here is decrypted. Cards and other structured secrets
 * never ship (the backend refuses payment cards).
 */
export function bindingChoices(keys: VaultKeyRow[], secrets: VaultSecretRow[]): BindingChoice[] {
  const out: BindingChoice[] = [];
  for (const k of keys) {
    if (!k.id) continue;
    const name = k.label || k.id;
    out.push({
      value: `key:${k.id}`,
      label: k.provider ? `${name} (key, ${k.provider})` : `${name} (key)`,
      source: "key",
      id: k.id,
    });
  }
  for (const s of secrets) {
    if (!s.id || s.kind !== "password" || (s.lifecycle && s.lifecycle !== "active")) continue;
    out.push({ value: `secret:${s.id}`, label: `${s.label || s.id} (password)`, source: "secret", id: s.id });
  }
  return out;
}

/** App env names the host step says it placed on the host. */
export function deliveredEnvNames(dep: { steps?: Array<Record<string, unknown>> }): string[] {
  const names: string[] = [];
  for (const step of dep.steps ?? []) {
    if (step.id !== "host" || !Array.isArray(step.env_delivered)) continue;
    for (const n of step.env_delivered) if (typeof n === "string") names.push(n);
  }
  return names;
}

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
  const body: Record<string, unknown> = {
    target: req.target,
    project_path: req.project_path.trim(),
    hostname: req.hostname.trim(),
    vps_host: req.vps_host.trim(),
    // The engine asks the adapter whether this machine has to build.
    run_build: false,
  };
  const bindings = req.bindings ?? [];
  if (bindings.length && req.carriesAppEnv) body.secrets = secretsPayload(bindings);
  return body;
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
  const bindings = req.bindings ?? [];
  if (bindings.length) {
    // Refuse here, before anything is sent: the backend would refuse too,
    // before decrypting, but the user should hear it from the page.
    const reason = !req.carriesAppEnv
      ? "This host can't receive app settings from your vault. Remove them, or pick your own server or Spaceship."
      : bindingError(bindings);
    if (reason) return { kind: "refused", reason, out: {} };
  }
  const out = await post(SHIP_START_PATH, deployBody(req), { timeoutMs: START_TIMEOUT_MS });
  const deploymentId = deploymentIdOf(out);
  if (deploymentId) return { kind: "started", deploymentId, out };
  return { kind: "refused", reason: typeof out.error === "string" ? out.error : "", out };
}

/** A deployment the engine is still working on. */
export function isRunning(status: string | undefined): boolean {
  return status === "running";
}
