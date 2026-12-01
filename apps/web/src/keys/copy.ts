/**
 * Product-locked key UI copy.
 *
 * Subscribe names Cortex only. BYOK names the provider the user pasted.
 * Free is two short steps. Per-upstream status lives on the Vault page.
 */

export const CORTEX_KEY_LABEL = "Cortex API key";

export const POWERED_BY = "Powered by top-tier AI";

export const SAFETY_DISCLOSURE =
  "Safety: Cortex uses this key. OpenVault keeps it in one vault. " +
  "Do not share it. Shipping code or sending data off this computer still has to pass the Gate check.";

export const SUBSCRIBE = {
  title: "Your Cortex API key",
  lead: "Get a Cortex API key to use with Cortex. OpenVault keeps it safe in your vault.",
  button: "Get Cortex API key",
  newButton: "Get a new Cortex API key",
  busyButton: "Getting key…",
  issuedHeading: CORTEX_KEY_LABEL,
  issuedHint: "Copy this Cortex API key now. OpenVault will not show the full key again.",
  disclosure: `${SAFETY_DISCLOSURE} ${POWERED_BY}`,
  emptyHint: "You do not have a Cortex API key yet. Press Get Cortex API key to make one.",
  haveHint: "You already have a Cortex API key in your vault. Get a new one only if you lost it.",
} as const;

export const BYOK = {
  title: "Bring your own key",
  lead:
    "Paste an API key you already have. OpenVault saves it under the provider name you brought, " +
    "so the label is always yours.",
  pasteLabel: "Paste your key",
  pastePlaceholder: "Paste the API key here",
  nameLabel: "Provider name",
  namePlaceholder: "For example Anthropic",
  nameHint: "We fill this in when we recognise the key. You can change it.",
  previewPrefix: "Will be saved as",
  storeButton: "Save key to vault",
  busyButton: "Saving…",
  unknownProvider: "Unknown provider. Type the name of the site you got this key from.",
  needKey: "Paste a key first.",
  needName: "We could not tell which provider this key is for. Type the provider name, then save.",
  sealed: "The vault is locked. Unlock it at the top of the page, then save.",
  addressLabel: "Provider's API address",
  addressPlaceholder: "https://api.example.com/v1",
  addressHint:
    "OpenVault does not recognise this provider name. Check the spelling, or paste the API " +
    "address from the provider's docs so OpenVault can test and use the key.",
  needAddress:
    "OpenVault does not recognise this provider, so it could not use the key. " +
    "Check the provider name, or add its API address, then save.",
  badAddress:
    "The API address must start with https:// or http://, for example https://api.example.com/v1.",
  sitePassword: "This looks like a website password. Save it under Passwords on the Vault page instead.",
} as const;

/** The console address OpenVault trusts for admin steps and passkeys. */
export const LOCAL_CONSOLE_URL = "http://127.0.0.1:3010";

/**
 * Shown when OpenVault answers 401 and the page is NOT on this computer's
 * console address. Opening the local console fixes the save and the Cortex key.
 */
export const ADMIN_REQUIRED =
  "OpenVault only accepts this from the computer it runs on. Open the console on that computer " +
  `at ${LOCAL_CONSOLE_URL} and sign in there, or paste your admin token on the Providers page, ` +
  "then try again.";

/** Shown when OpenVault answers 401 and the page is already on this computer. */
export const ADMIN_REQUIRED_HERE =
  "This browser is not signed in yet. Sign in at the top of this page, then try again.";

/** The vault status call itself was refused, so lock state is unknown. */
export const VAULT_UNREACHABLE =
  "OpenVault only shares the vault with the console on the computer it runs on. " +
  "Open the console there, or paste your admin token on the Providers page.";

/** The vault status call failed for another reason (server down, timeout). */
export const VAULT_DOWN = "OpenVault did not answer. Make sure it is running, then try again.";

export const NOT_RESPONDING =
  "OpenVault is not responding. Check that it is running, then try again.";

export const VAULT_LOCKED_RETRY =
  "The vault is locked. Unlock it at the top of the page, then try again.";

export const LOOPBACK_ONLY =
  "OpenVault only allows this from the computer it runs on. Open the console on that computer and try again.";

export const SITE_PASSWORD_HINT =
  "That looks like a website password, not an API key. Save it on the Vault page under Passwords.";

export const WRONG_PASSPHRASE =
  "That passphrase did not unlock the vault. Check it and try again.";

export const FREE = {
  title: "Free keys",
  lead: "Two steps: create a free key on the provider's site, then paste it here.",
  steps: [
    {
      n: 1,
      title: "Register",
      body: "Open the provider's site and create a free key.",
    },
    {
      n: 2,
      title: "Install",
      body: "Paste it here. OpenVault encrypts it and runs a quick test.",
    },
  ],
  cortexHint: "Want the easy path? Get a Cortex API key on the Subscribe tab. No extra signup needed.",
} as const;

/** Terms that must never appear on the subscribe screen (product lock). */
export const FORBIDDEN_SUBSCRIBE_TERMS: readonly string[] = [
  "DeepSeek",
  "China",
  "Groq",
  "Gemini",
  "OpenRouter",
  "OpenAI",
];
