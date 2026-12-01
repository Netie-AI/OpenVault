/**
 * Loopback WebAuthn for vault unseal (Windows Hello / Touch ID / optional iPhone).
 *
 * Not autofill. Not a login agent. The authenticator PRF wraps the live master
 * key; passphrase on disk stays the backup.
 */

import { LOCAL_CONSOLE_URL } from "@/keys/copy";
import { apiPost } from "./client";
import type { VaultStatus } from "./secrets";

/** A passkey step failed on this device. The message is already plain words for the user. */
export class PasskeyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PasskeyError";
  }
}

export function webauthnAvailable(): boolean {
  return typeof window !== "undefined" && typeof window.PublicKeyCredential === "function";
}

/**
 * True when this device has its own fingerprint, face or PIN unlock that a
 * passkey can use. A browser can support passkeys without one (a PC with no
 * Windows Hello), so the "set up" button checks this, not webauthnAvailable().
 */
export async function platformPasskeyAvailable(): Promise<boolean> {
  if (!webauthnAvailable()) return false;
  try {
    return await window.PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable();
  } catch {
    return false;
  }
}

/** What this device calls its built-in unlock, for button labels. */
export function platformUnlockName(): string {
  if (typeof navigator === "undefined") return "Windows Hello";
  const ua = navigator.userAgent || "";
  if (/Windows/i.test(ua)) return "Windows Hello";
  if (/iPhone|iPad/i.test(ua)) return "Face ID or Touch ID";
  if (/Macintosh|Mac OS X/i.test(ua)) return "Touch ID";
  return "this device's fingerprint or face unlock";
}

function b64urlToBuf(text: string): ArrayBuffer {
  const pad = "=".repeat((4 - (text.length % 4)) % 4);
  const bin = atob(text.replace(/-/g, "+").replace(/_/g, "/") + pad);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out.buffer;
}

function bufToB64url(buf: BufferSource): string {
  const bytes =
    buf instanceof ArrayBuffer
      ? new Uint8Array(buf)
      : new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  let s = "";
  for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function prfFirst(results: unknown): ArrayBuffer | null {
  if (!results || typeof results !== "object") return null;
  const prf = (results as { prf?: { results?: { first?: BufferSource } } }).prf;
  const first = prf?.results?.first;
  if (!first) return null;
  return first instanceof ArrayBuffer
    ? first
    : new Uint8Array(first.buffer, first.byteOffset, first.byteLength).slice().buffer;
}

type CreatePublicKey = {
  challenge: string;
  user: { id: string; name: string; displayName: string };
  extensions?: { prf?: { eval?: { first: string } } };
} & Record<string, unknown>;

type RequestPublicKey = {
  challenge: string;
  allowCredentials?: Array<{ type: string; id: string; transports?: string[] }>;
  extensions?: { prf?: { eval?: { first: string } } };
} & Record<string, unknown>;

function decodeCreateOptions(publicKey: CreatePublicKey): PublicKeyCredentialCreationOptions {
  const extFirst = publicKey.extensions?.prf?.eval?.first;
  return {
    ...(publicKey as unknown as PublicKeyCredentialCreationOptions),
    challenge: b64urlToBuf(publicKey.challenge),
    user: {
      ...publicKey.user,
      id: b64urlToBuf(publicKey.user.id),
    },
    extensions: extFirst
      ? { prf: { eval: { first: b64urlToBuf(extFirst) } } }
      : publicKey.extensions,
  } as PublicKeyCredentialCreationOptions;
}

function decodeRequestOptions(publicKey: RequestPublicKey): PublicKeyCredentialRequestOptions {
  const extFirst = publicKey.extensions?.prf?.eval?.first;
  return {
    ...(publicKey as unknown as PublicKeyCredentialRequestOptions),
    challenge: b64urlToBuf(publicKey.challenge),
    allowCredentials: (publicKey.allowCredentials ?? []).map((cred) => ({
      type: "public-key" as const,
      id: b64urlToBuf(cred.id),
      transports: cred.transports as AuthenticatorTransport[] | undefined,
    })),
    extensions: extFirst
      ? { prf: { eval: { first: b64urlToBuf(extFirst) } } }
      : publicKey.extensions,
  } as PublicKeyCredentialRequestOptions;
}

function ceremonyError(err: unknown): PasskeyError {
  const name = err instanceof Error ? err.name : "";
  if (name === "NotAllowedError" || name === "AbortError") {
    return new PasskeyError(
      "The passkey step was cancelled or timed out, or this device does not have it set up. Try again, or use your passphrase.",
    );
  }
  if (name === "InvalidStateError") {
    return new PasskeyError("This device is already set up to unlock the vault.");
  }
  if (name === "SecurityError") {
    return new PasskeyError(
      `Passkeys only work on the console's own address. Open the console at ${LOCAL_CONSOLE_URL} on this computer and try again.`,
    );
  }
  if (name === "NotSupportedError") {
    return new PasskeyError("This browser or device cannot use a passkey for the vault.");
  }
  return new PasskeyError("Something went wrong with the passkey. Try again.");
}

export async function registerVaultPasskey(hybrid: boolean): Promise<VaultStatus> {
  const begin = await apiPost<{ session_id: string; publicKey: CreatePublicKey }>(
    "/api/vault/webauthn/register/begin",
    { hybrid },
  );
  let cred: Credential | null;
  try {
    cred = await navigator.credentials.create({
      publicKey: decodeCreateOptions(begin.publicKey),
    });
  } catch (err) {
    throw ceremonyError(err);
  }
  if (!(cred instanceof PublicKeyCredential)) {
    throw new PasskeyError("No passkey was created. Try again.");
  }
  const att = cred.response as AuthenticatorAttestationResponse;
  const spki = att.getPublicKey?.();
  if (!spki) {
    throw new PasskeyError("Your device did not finish setting up the passkey. Try again.");
  }
  const first = prfFirst(cred.getClientExtensionResults());
  if (!first) {
    throw new PasskeyError(
      "This device cannot be used to unlock the vault. Use Windows Hello, your iPhone, or your passphrase.",
    );
  }
  return apiPost<VaultStatus>("/api/vault/webauthn/register/finish", {
    session_id: begin.session_id,
    credential_id: bufToB64url(cred.rawId),
    public_key_spki: bufToB64url(spki),
    client_data_b64: bufToB64url(att.clientDataJSON),
    extensions: { prf: { results: { first: bufToB64url(first) } } },
  });
}

export async function unsealVaultWithPasskey(): Promise<VaultStatus> {
  const begin = await apiPost<{ session_id: string; publicKey: RequestPublicKey }>(
    "/api/vault/webauthn/unseal/begin",
  );
  let cred: Credential | null;
  try {
    cred = await navigator.credentials.get({
      publicKey: decodeRequestOptions(begin.publicKey),
    });
  } catch (err) {
    throw ceremonyError(err);
  }
  if (!(cred instanceof PublicKeyCredential)) {
    throw new PasskeyError("Your device did not answer. Try again, or use your passphrase.");
  }
  const assertion = cred.response as AuthenticatorAssertionResponse;
  const first = prfFirst(cred.getClientExtensionResults());
  if (!first) {
    throw new PasskeyError("This device could not unlock the vault. Use your passphrase this time.");
  }
  return apiPost<VaultStatus>("/api/vault/webauthn/unseal/finish", {
    session_id: begin.session_id,
    credential_id: bufToB64url(cred.rawId),
    client_data_b64: bufToB64url(assertion.clientDataJSON),
    authenticator_data_b64: bufToB64url(assertion.authenticatorData),
    signature_b64: bufToB64url(assertion.signature),
    extensions: { prf: { results: { first: bufToB64url(first) } } },
  });
}

export function clearVaultPasskey(): Promise<VaultStatus> {
  return apiPost<VaultStatus>("/api/vault/webauthn/clear");
}
