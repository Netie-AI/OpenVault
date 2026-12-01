/**
 * Sealed-vault gate copy. The bar reads GET /api/vault/status; the gate
 * posts the passphrase to POST /api/vault/unseal.
 */

export const VAULT_STATUS_PATH = "/api/vault/status";

export const VAULT_UNSEAL_PATH = "/api/vault/unseal";

export const SEALED_GATE_TITLE = "Your vault is locked";

export const SEALED_GATE_BODY =
  "Enter your passphrase once to unlock the vault. It stays unlocked until you press Lock vault or OpenVault restarts.";

export const SEALED_GATE_HELLO_BODY =
  "Unlock with Windows Hello. It stays unlocked until you press Lock vault. Passphrase still works too.";

/** A locked vault with no passphrase: this computer's own sign-in protects the key. */
export const SEALED_GATE_DEVICE_BODY =
  "Press Unlock to open it. This computer can unlock it without a passphrase.";

export type SealChrome = "sealed" | "open" | "unknown";

/** What a page knows about the vault: still loading, locked, unlocked, or could not tell. */
export type VaultState = "checking" | SealChrome;

/** Saves and other writes wait while the vault is locked or still being checked. */
export function vaultBlocksWrites(state: VaultState): boolean {
  return state === "checking" || state === "sealed";
}

export function sealChrome(sealed: boolean | undefined): SealChrome {
  if (sealed === true) return "sealed";
  if (sealed === false) return "open";
  return "unknown";
}

/** One plain sentence for the vault's wrap method, or "" when it is not known. */
export function protectionText(wrapMethod: string | null | undefined): string {
  switch (wrapMethod) {
    case "passphrase-scrypt":
      return "Your passphrase protects the vault.";
    case "dpapi-user":
      return "Your Windows sign-in protects the vault. It opens by itself when OpenVault starts.";
    case "plain":
      return "The vault is not protected yet. Add a passphrase to protect it.";
    default:
      return "";
  }
}

/**
 * The gate blocks key add while the vault is sealed, or while status itself
 * is 401 (no admin session), until the user dismisses it.
 * A session already unsealed (passphrase cache or Windows Hello) keeps the gate closed.
 * A 401 still opens it so the user learns why the page cannot reach the vault.
 * The gate does not collect an admin token; the loopback console attaches that header.
 */
export function sealedGateOpen(
  sealed: boolean | undefined,
  dismissed: boolean,
  unauthorized = false,
  sessionOpen = false,
): boolean {
  if (unauthorized) return !dismissed;
  if (sessionOpen) return false;
  return sealed === true && !dismissed;
}
